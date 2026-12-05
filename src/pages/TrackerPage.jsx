import { useCallback, useEffect, useState } from "react";
import { AuthGate } from "../components/AuthGate";
import { LineIcon } from "../components/LineIcon";
import { AssignmentsPanel } from "../components/tracker/AssignmentsPanel";
import { DailiesPanel } from "../components/tracker/DailiesPanel";
import { HabitPanel } from "../components/tracker/HabitPanel";
import { RewardsPanel } from "../components/tracker/RewardsPanel";
import { RpgStats } from "../components/tracker/RpgStats";
import { TrackerHeatmap } from "../components/tracker/TrackerHeatmap";
import { TrackerModal } from "../components/tracker/TrackerModal";
import { TodayPlan } from "../components/tracker/TodayPlan";
import { WeeklyReview } from "../components/tracker/WeeklyReview";
import { PomodoroCard } from "../components/tracker/PomodoroCard";
import { usePhtClock } from "../hooks/usePhtClock";
import { useAuth } from "../hooks/useAuth";
import { supabase } from "../lib/supabase";
import {
  completeAssignment,
  completeDaily,
  createAssignment,
  createDaily,
  createHabit,
  createReward,
  deleteAssignment,
  deleteDaily,
  deleteHabit,
  deleteReward,
  ensureStats,
  getActivityLog,
  getAssignments,
  getDailies,
  getHabits,
  getRewards,
  getStats,
  logHabit,
  redeemReward,
  applyOverduePenalties,
  updateAssignmentSubtasks,
  updateSubtaskTime,
  getWeeklyEvents,
  getDismissedReviews,
  dismissWeeklyReview,
  buyTrackerPotion,
} from "../services/tracker";
import { getBestStreak, getWeeklyReview, previousWeekRange } from "../services/trackerLogic";

const OWNER_USER_ID = import.meta.env.VITE_OWNER_USER_ID;

export default function TrackerPage() {
  const session = useAuth();
  const phtNow = usePhtClock();
  const userId = session?.user?.id;
  const isOwner = Boolean(userId && (!OWNER_USER_ID || userId === OWNER_USER_ID));
  const publicUserId = OWNER_USER_ID || userId;

  const [showAuth, setShowAuth] = useState(false);
  const [stats, setStats] = useState(null);
  const [activity, setActivity] = useState([]);
  const [loadingPublic, setLoadingPublic] = useState(true);
  const [publicError, setPublicError] = useState("");

  const [habits, setHabits] = useState([]);
  const [dailies, setDailies] = useState([]);
  const [assignments, setAssignments] = useState([]);
  const [rewards, setRewards] = useState([]);
  const [loadingPrivate, setLoadingPrivate] = useState(false);

  const [modal, setModal] = useState(null);
  const [busyId, setBusyId] = useState(null);
  const [toast, setToast] = useState("");
  const [weeklyReview, setWeeklyReview] = useState(null);
  const reviewRange = previousWeekRange(phtNow);

  const notify = useCallback((message) => {
    setToast(message);
  }, []);

  const closeTrackerModal = useCallback(() => setModal(null), []);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = window.setTimeout(() => setToast(""), 3200);
    return () => window.clearTimeout(timer);
  }, [toast]);

  const refreshPublic = useCallback(async () => {
    if (!OWNER_USER_ID && session === undefined) return;
    if (!publicUserId) {
      setStats(null);
      setActivity([]);
      setPublicError("Public tracker data is not configured. Add VITE_OWNER_USER_ID to the site environment and rebuild.");
      setLoadingPublic(false);
      return;
    }
    if (!supabase) {
      setStats(null);
      setActivity([]);
      setPublicError("Tracker data is unavailable. Check VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY.");
      setLoadingPublic(false);
      return;
    }
    setLoadingPublic(true);
    setPublicError("");
    try {
      const [nextStats, nextActivity] = await Promise.all([
        getStats(publicUserId, { throwOnError: true }),
        getActivityLog(publicUserId, { throwOnError: true }),
      ]);
      setStats(nextStats);
      setActivity(nextActivity);
    } catch {
      setStats(null);
      setActivity([]);
      setPublicError("Could not load public tracker data. Check the Supabase settings and try again.");
    } finally {
      setLoadingPublic(false);
    }
  }, [publicUserId, session]);

  const refreshPrivate = useCallback(async () => {
    if (!isOwner || !userId) return;
    setLoadingPrivate(true);
    try {
      await ensureStats(userId);
      await applyOverduePenalties(userId);
      const [h, d, a, r] = await Promise.all([
        getHabits(userId),
        getDailies(userId),
        getAssignments(userId),
        getRewards(userId),
      ]);
      setHabits(h);
      setDailies(d);
      setAssignments(a);
      setRewards(r);
    } catch {
      notify("Could not load your private tracker. Check your connection and retry.");
    } finally {
      setLoadingPrivate(false);
    }
  }, [isOwner, notify, userId]);

  useEffect(() => {
    refreshPublic();
  }, [refreshPublic]);

  useEffect(() => {
    if (isOwner) {
      setShowAuth(false);
      refreshPrivate().then(refreshPublic);
    } else {
      setHabits([]);
      setDailies([]);
      setAssignments([]);
      setRewards([]);
    }
  }, [isOwner, refreshPrivate, refreshPublic]);

  useEffect(() => {
    let cancelled = false;
    const loadReview = async () => {
      const range = reviewRange;
      if (!isOwner || !userId || !range.visible) { setWeeklyReview(null); return; }
      const [events, dismissed] = await Promise.all([
        getWeeklyEvents(userId, range.startDate, range.endDate),
        getDismissedReviews(userId),
      ]);
      if (cancelled || !events || !dismissed || dismissed.includes(range.startDate)) return;
      setWeeklyReview({ ...getWeeklyReview(events, range.startDate, range.endDate), bestStreak: getBestStreak(activity, range.startDate, range.endDate), weekStart: range.startDate });
    };
    loadReview();
    return () => { cancelled = true; };
  }, [activity, isOwner, userId, reviewRange.visible, reviewRange.startDate, reviewRange.endDate]);

  const handleDismissReview = async () => {
    if (!weeklyReview || !userId) return;
    setWeeklyReview(null);
    await dismissWeeklyReview(userId, weeklyReview.weekStart);
  };

  const handleSignOut = async () => {
    if (!supabase) return;
    await supabase.auth.signOut();
    notify("Signed out.");
  };

  const handleLogHabit = async (habit, direction) => {
    if (!userId || busyId) return;
    setBusyId(habit.id);
    const result = await logHabit(userId, habit, direction);
    await refreshPublic();
    setBusyId(null);
    if (!result?.ok) { notify("Couldn't log that habit. Please retry."); return; }
    notify(
      direction === "positive"
        ? `Nice! +${habit.xp_reward} XP · +${habit.gold_drop}g`
        : `Ouch, -${habit.hp_cost} HP`,
    );
  };

  const handleDeleteHabit = async (id) => {
    setBusyId(id);
    await deleteHabit(id);
    setHabits((prev) => prev.filter((item) => item.id !== id));
    setBusyId(null);
  };

  const handleCreateHabit = async (payload) => {
    if (!userId) return false;
    const created = await createHabit(userId, payload);
    if (!created) return false;
    setHabits((prev) => [...prev, created]);
    return true;
  };

  const handleCompleteDaily = async (daily) => {
    if (!userId || daily.completed || busyId) return;
    setBusyId(daily.id);
    const completed = await completeDaily(userId, daily);
    if (!completed || completed.error || completed.rejected) {
      setBusyId(null);
      const message = completed?.error?.message;
      console.error("Daily completion failed:", completed?.error || "The database did not complete the daily.");
      notify(message?.includes("complete_tracker_daily")
        ? "Tracker database setup is out of date. Run scripts/tracker-v3-migration.sql in Supabase."
        : "Couldn't complete that daily. Check the browser console for the database error, then retry.");
      return;
    }
    setDailies((prev) => prev.map((d) => (d.id === daily.id ? { ...d, completed: true } : d)));
    await refreshPublic();
    setBusyId(null);
    notify(`Checked off! +${completed.xp_gain} XP`);
  };

  const handleDeleteDaily = async (id) => {
    setBusyId(id);
    await deleteDaily(id);
    setDailies((prev) => prev.filter((item) => item.id !== id));
    setBusyId(null);
  };

  const handleCreateDaily = async (payload) => {
    if (!userId) return false;
    const created = await createDaily(userId, payload);
    if (!created) return false;
    setDailies((prev) => [...prev, created]);
    return true;
  };

  const handleCompleteAssignment = async (assignment) => {
    if (!userId || assignment.completed || busyId) return;
    setBusyId(assignment.id);
    const result = await completeAssignment(userId, assignment);
    if (!result || result.error || result.rejected) {
      setBusyId(null);
      const message = result?.error?.message;
      console.error("Assignment completion failed:", result?.error || "The database did not complete the assignment.");
      notify(message?.includes("complete_tracker_assignment")
        ? "Tracker database setup is out of date. Run scripts/tracker-v3-migration.sql in Supabase."
        : "Couldn't complete that assignment. Check the browser console for the database error, then retry.");
      return;
    }
    setAssignments((prev) => prev.map((a) => (a.id === assignment.id ? { ...a, completed: true } : a)));
    await refreshPublic();
    setBusyId(null);
    if (result) {
      notify(result.late ? `Completed late · +${result.xpGain} XP` : result.bonus ? `Turned in early! +${result.xpGain} XP` : `Done! +${result.xpGain} XP`);
    }
  };

  const handleDeleteAssignment = async (id) => {
    setBusyId(id);
    await deleteAssignment(id);
    setAssignments((prev) => prev.filter((item) => item.id !== id));
    setBusyId(null);
  };

  const handleCreateAssignment = async (payload) => {
    if (!userId) return false;
    const created = await createAssignment(userId, payload);
    if (!created) return false;
    setAssignments((prev) => [...prev, created]);
    return true;
  };

  const saveAssignment = async (assignment, transform) => {
    if (!userId || busyId) return false;
    setBusyId(assignment.id);
    try {
      const saved = await transform(assignment);
      if (saved) {
        setAssignments((items) => items.map((item) => item.id === assignment.id ? saved : item));
        return true;
      }
      notify("Couldn't save that change. Please retry.");
      return false;
    } catch {
      notify("Couldn't save that change. Check your connection and retry.");
      return false;
    } finally {
      setBusyId(null);
    }
  };

  const handleToggleSubtask = (assignment, subtask) => saveAssignment(assignment, (item) => updateAssignmentSubtasks(item, item.subtasks.map((entry) => entry.id === subtask.id ? { ...entry, completed: !entry.completed } : entry)));
  const handleDeleteSubtask = (assignment, subtask) => saveAssignment(assignment, (item) => updateAssignmentSubtasks(item, item.subtasks.filter((entry) => entry.id !== subtask.id)));
  const handleSubtaskTime = (assignment, subtask, field, value) => saveAssignment(assignment, (item) => updateSubtaskTime(item, subtask.id, field, value));

  const handleTodayComplete = (item, isDaily) => isDaily ? handleCompleteDaily(item) : handleCompleteAssignment(item);

  const handleCreateReward = async (payload) => {
    if (!userId) return false;
    const created = await createReward(userId, payload);
    if (!created) return false;
    setRewards((prev) => [...prev, created]);
    return true;
  };

  const handleDeleteReward = async (id) => {
    setBusyId(id);
    await deleteReward(id);
    setRewards((prev) => prev.filter((item) => item.id !== id));
    setBusyId(null);
  };

  const handleRedeemReward = async (reward) => {
    if (!userId || busyId) return;
    if ((stats?.gold ?? 0) < reward.cost) {
      notify(`Need ${reward.cost - (stats?.gold ?? 0)} more Gold`);
      return;
    }

    setBusyId(reward.id);
    setStats((prev) => (prev ? { ...prev, gold: Math.max(0, prev.gold - reward.cost) } : prev));
    setRewards((prev) =>
      prev.map((item) =>
        item.id === reward.id
          ? { ...item, redeemed_count: (item.redeemed_count ?? 0) + 1 }
          : item,
      ),
    );

    const result = await redeemReward(userId, reward);
    await refreshPublic();
    setBusyId(null);

    if (result?.ok) {
      setRewards((items) => items.map((item) => item.id === reward.id ? { ...item, redeemed_count: result.redeemed_count } : item));
      notify(`Treated yourself to "${reward.title}" (-${reward.cost}g)`);
    } else if (result?.reason === "low_hp") {
      await refreshPrivate();
      notify("Your HP is too low for this reward. Restore some HP and try again.");
    } else {
      await refreshPrivate();
      notify("Couldn't redeem that right now");
    }
  };

  const handleBuyPotion = async () => {
    if (!userId || busyId) return;
    setBusyId("potion");
    const result = await buyTrackerPotion();
    await refreshPublic();
    setBusyId(null);
    if (result?.ok) notify(`Potion used: +${result.healed} HP`);
    else if (result?.reason === "insufficient_gold") notify("You need 10 Gold to buy a potion.");
    else if (result?.reason === "full_hp") notify("Your HP is already full.");
    else notify("Couldn't buy a potion right now.");
  };

  return (
    <main className="tracker-page" id="top">
      <header className="tracker-header">
        <div>
          <span className="eyebrow">Daily grind · PHT</span>
          <h1>Habit &amp; Study Tracker</h1>
          <p>
            How I keep myself accountable with studying, daily routines, and deadlines. My stats
            and heatmap are public—my actual to-do list stays private.
          </p>
        </div>
        <div className="tracker-header__actions">
          {isOwner ? (
            <button type="button" className="tracker-btn" onClick={handleSignOut}>
              <LineIcon name="signOut" size={15} />
              <span>Sign out</span>
            </button>
          ) : (
            session !== undefined &&
            !session && (
              <button
                type="button"
                className="tracker-btn"
                onClick={() => setShowAuth((prev) => !prev)}
                aria-expanded={showAuth}
              >
                <LineIcon name="lock" size={15} />
                <span>{showAuth ? "Close" : "Admin"}</span>
              </button>
            )
          )}
        </div>
      </header>

      {showAuth && !session && (
        <section className="tracker-auth-wrap" aria-label="Owner sign in">
          <AuthGate>{() => null}</AuthGate>
        </section>
      )}

      {toast && (
        <div className="tracker-toast" role="status" aria-live="polite">
          {toast}
        </div>
      )}

      {publicError && (
        <div className="tracker-error-banner" role="alert">
          <span>{publicError}</span>
          <button type="button" className="tracker-btn tracker-btn--sm" onClick={refreshPublic}>
            Retry
          </button>
        </div>
      )}

      <RpgStats stats={stats} loading={loadingPublic} error={publicError} isOwner={isOwner} onBuyPotion={handleBuyPotion} potionBusy={busyId === "potion"} />
      <TrackerHeatmap activity={activity} loading={loadingPublic} error={publicError} />
      {isOwner && <WeeklyReview review={weeklyReview} onDismiss={handleDismissReview} />}

      {isOwner ? (
        <section className="tracker-workspace" aria-label="Task workspace">
          <PomodoroCard userId={userId} dailies={dailies} onCompleted={refreshPublic} />
          {loadingPrivate ? (
            <div className="tracker-grid" aria-busy="true" aria-label="Loading workspace">
              <div className="tracker-panel tracker-panel--skeleton">
                <span className="tracker-skeleton tracker-skeleton--title" />
                <span className="tracker-skeleton tracker-skeleton--row" />
                <span className="tracker-skeleton tracker-skeleton--row" />
              </div>
              <div className="tracker-panel tracker-panel--skeleton">
                <span className="tracker-skeleton tracker-skeleton--title" />
                <span className="tracker-skeleton tracker-skeleton--row" />
                <span className="tracker-skeleton tracker-skeleton--row" />
              </div>
            </div>
          ) : (
            <>
            <TodayPlan assignments={assignments} dailies={dailies} onCompleteAssignment={(item) => handleTodayComplete(item, false)} onCompleteDaily={(item) => handleTodayComplete(item, true)} />
            <div className="tracker-grid">
              <HabitPanel
                habits={habits}
                onLog={handleLogHabit}
                onAdd={() => setModal("habit")}
                onDelete={handleDeleteHabit}
                busyId={busyId}
              />
              <DailiesPanel
                dailies={dailies}
                onComplete={handleCompleteDaily}
                onAdd={() => setModal("daily")}
                onDelete={handleDeleteDaily}
                busyId={busyId}
              />
              <AssignmentsPanel
                assignments={assignments}
                onComplete={handleCompleteAssignment}
                onAdd={() => setModal("assignment")}
                onDelete={handleDeleteAssignment}
                onToggleSubtask={handleToggleSubtask}
                onDeleteSubtask={handleDeleteSubtask}
                onUpdateSubtaskTime={handleSubtaskTime}
                onAddSubtask={(assignment, title) => saveAssignment(assignment, (item) => updateAssignmentSubtasks(item, [...item.subtasks, { id: globalThis.crypto?.randomUUID?.() || `${Date.now()}`, title, completed: false, start_time: "", end_time: "" }]))}
                busyId={busyId}
              />
              <RewardsPanel
                rewards={rewards}
                gold={stats?.gold ?? 0}
                onRedeem={handleRedeemReward}
                onAdd={() => setModal("reward")}
                onDelete={handleDeleteReward}
                busyId={busyId}
              />
            </div>
            </>
          )}
        </section>
      ) : (
        <section className="tracker-public-note" aria-label="Private workspace notice">
          <LineIcon name="lock" size={16} />
          <p>
            My actual habits, dailies, and deadlines are hidden here, but you can still see my
            live stats and consistency above.
          </p>
        </section>
      )}

      <TrackerModal
        type={modal}
        onClose={closeTrackerModal}
        onCreateHabit={handleCreateHabit}
        onCreateDaily={handleCreateDaily}
        onCreateAssignment={handleCreateAssignment}
        onCreateReward={handleCreateReward}
      />
    </main>
  );
}
