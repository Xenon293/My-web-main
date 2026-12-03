import { supabase } from "../lib/supabase";
import { getLateXp, normalizeAssignment, phtDateKey, phtWeekday } from "./trackerLogic";

const newSubtaskId = () => globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

// ─────────────────────────────────────────────────────────────────────────────
// Helpers
// ─────────────────────────────────────────────────────────────────────────────

/** Today's date string in Asia/Manila time — "YYYY-MM-DD" */
function todayPHT() {
  return phtDateKey();
}

// ─────────────────────────────────────────────────────────────────────────────
// Stats
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch the owner's public stats.
 * ownerUserId comes from VITE_OWNER_USER_ID — works for anon visitors too.
 */
export async function getStats(ownerUserId, { throwOnError = false } = {}) {
  if (!supabase || !ownerUserId) return null;
  const { data, error } = await supabase
    .from("user_stats")
    .select("*")
    .eq("id", ownerUserId)
    .maybeSingle();
  if (error) {
    console.error("getStats:", error.message);
    if (throwOnError) throw error;
    return null;
  }
  return data;
}

/** Upsert a default stats row for a newly logged-in owner. */
export async function ensureStats(userId) {
  if (!supabase || !userId) return;
  await supabase
    .from("user_stats")
    .upsert({ id: userId }, { onConflict: "id", ignoreDuplicates: true });
}

// ─────────────────────────────────────────────────────────────────────────────
// Activity log (drives the heatmap)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Fetch the last 52 weeks of activity for the public heatmap.
 * Returns an array of { date: "YYYY-MM-DD", count: number }.
 */
export async function getActivityLog(ownerUserId, { throwOnError = false } = {}) {
  if (!supabase || !ownerUserId) return [];
  const since = new Date(`${todayPHT()}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - 364);
  const sinceStr = since.toISOString().slice(0, 10);

  const { data, error } = await supabase
    .from("activity_log")
    .select("date, count")
    .eq("user_id", ownerUserId)
    .gte("date", sinceStr)
    .order("date", { ascending: true });

  if (error) {
    console.error("getActivityLog:", error.message);
    if (throwOnError) throw error;
    return [];
  }
  return data ?? [];
}

// ─────────────────────────────────────────────────────────────────────────────
// Habits
// ─────────────────────────────────────────────────────────────────────────────

export async function getHabits(userId) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("habits")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: true });
  if (error) { console.error("getHabits:", error.message); return []; }
  return data ?? [];
}

export async function createHabit(userId, { title, direction = "both", xp_reward = 10, hp_cost = 5, gold_drop = 2 }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("habits")
    .insert({ user_id: userId, title, direction, xp_reward, hp_cost, gold_drop })
    .select()
    .single();
  if (error) { console.error("createHabit:", error.message); return null; }
  return data;
}

export async function deleteHabit(id) {
  if (!supabase) return;
  await supabase.from("habits").delete().eq("id", id);
}

/**
 * Log a habit click.
 * direction: "positive" → award XP + Gold; "negative" → deduct HP.
 */
export async function logHabit(userId, habit, direction) {
  if (!supabase || !userId || !habit) return { ok: false, reason: "unavailable" };
  const { data, error } = await supabase.rpc("tap_tracker_habit", { p_habit: habit.id, p_dir: direction });
  if (error) { console.error("logHabit:", error.message); return { ok: false, reason: "update_failed" }; }
  return data ?? { ok: false, reason: "unavailable" };
}

export async function buyTrackerPotion() {
  if (!supabase) return { ok: false, reason: "unavailable" };
  const { data, error } = await supabase.rpc("buy_tracker_potion");
  if (error) { console.error("buyTrackerPotion:", error.message); return { ok: false, reason: "update_failed" }; }
  return data ?? { ok: false, reason: "unavailable" };
}

// ─────────────────────────────────────────────────────────────────────────────
// Dailies
// ─────────────────────────────────────────────────────────────────────────────

export async function getDailies(userId) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("dailies")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: true });
  if (error) { console.error("getDailies:", error.message); return []; }
  return data ?? [];
}

export async function createDaily(userId, { title, days_of_week = [1, 2, 3, 4, 5], xp_reward = 20, hp_penalty = 10, focus_target_min = null }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("dailies")
    .insert({ user_id: userId, title, days_of_week, xp_reward, hp_penalty, focus_target_min: focus_target_min || null, schema_version: 2 })
    .select()
    .single();
  if (error) { console.error("createDaily:", error.message); return null; }
  return data;
}

export async function getOpenFocusSession(userId) {
  if (!supabase || !userId) return null;
  const { data, error } = await supabase.from("focus_sessions").select("*").eq("user_id", userId).is("completed_at", null).order("started_at", { ascending: false }).limit(1).maybeSingle();
  if (error) { console.error("getOpenFocusSession:", error.message); return null; }
  return data;
}

export async function startFocusSession(dailyId, minutes) {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc("start_focus_session", { p_daily: dailyId || null, p_minutes: minutes });
  if (error) { console.error("startFocusSession:", error.message); return null; }
  return data;
}

export async function completeFocusSession(id) {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc("complete_focus_session", { p_id: id });
  if (error) { console.error("completeFocusSession:", error.message); return null; }
  return data;
}

export async function cancelFocusSession(id) {
  if (!supabase) return null;
  const { data, error } = await supabase.rpc("cancel_focus_session", { p_id: id });
  if (error) {
    console.error("cancelFocusSession:", error.message);
    const missingFunction = error.code === "PGRST202" || /cancel_focus_session.*(not found|schema cache|does not exist)/i.test(error.message || "");
    return { ok: false, reason: missingFunction ? "migration_missing" : "update_failed" };
  }
  return data;
}

export async function completeDaily(userId, daily) {
  if (!supabase || daily.completed || !(daily.days_of_week ?? []).includes(phtWeekday())) return false;
  const { data, error } = await supabase.rpc("complete_tracker_daily", { daily_id: daily.id });
  if (error) { console.error("completeDaily:", error); return { error }; }
  if (!data?.ok) return { rejected: true };
  return { ok: true, ...data };
}

export async function deleteDaily(id) {
  if (!supabase) return;
  await supabase.from("dailies").delete().eq("id", id);
}

// ─────────────────────────────────────────────────────────────────────────────
// Assignments
// ─────────────────────────────────────────────────────────────────────────────

export async function getAssignments(userId) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("assignments")
    .select("*")
    .eq("user_id", userId)
    .order("due_date", { ascending: true, nullsFirst: false });
  if (error) { console.error("getAssignments:", error.message); return []; }
  return (data ?? []).map(normalizeAssignment);
}

export async function createAssignment(userId, { title, subject = "", priority = "medium", due_date = null, xp_reward = 50, bonus_xp = 25, hp_penalty = 20, subtasks = [], start_time = "", end_time = "" }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("assignments")
    .insert({ user_id: userId, title, subject: subject || null, priority, due_date: due_date || null, xp_reward, bonus_xp, hp_penalty, subtasks: subtasks.map((item) => ({ ...item, id: item.id || newSubtaskId(), completed: false, start_time: item.start_time || "", end_time: item.end_time || "" })), start_time: start_time || null, end_time: end_time || null, schema_version: 2 })
    .select()
    .single();
  if (error) { console.error("createAssignment:", error.message); return null; }
  return normalizeAssignment(data);
}

export async function updateAssignmentSubtasks(assignment, subtasks) {
  if (!supabase) return null;
  const { data, error } = await supabase.from("assignments").update({ subtasks, schema_version: 2 }).eq("id", assignment.id).select().single();
  if (error) { console.error("updateAssignmentSubtasks:", error.message); return null; }
  return normalizeAssignment(data);
}

export async function updateSubtaskTime(assignment, subtaskId, field, value) {
  if (!["start_time", "end_time"].includes(field)) return null;
  const subtasks = assignment.subtasks.map((item) => item.id === subtaskId ? { ...item, [field]: value } : item);
  return updateAssignmentSubtasks(assignment, subtasks);
}

export async function applyOverduePenalties(userId) {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase.rpc("apply_overdue_assignment_penalties", { owner_id: userId });
  if (error) { console.error("applyOverduePenalties:", error.message); return []; }
  return data ?? [];
}

export async function completeAssignment(userId, assignment) {
  if (!supabase || assignment.completed) return;
  const { data, error } = await supabase.rpc("complete_tracker_assignment", { assignment_id: assignment.id });
  if (error) { console.error("completeAssignment:", error); return { error }; }
  if (!data?.ok) return { rejected: true };
  const { xpGain, late } = getLateXp(assignment);
  return { ok: true, xpGain: data.xp_gain ?? xpGain, bonus: Boolean(assignment.due_date && todayPHT() < assignment.due_date), late };
}

export async function deleteAssignment(id) {
  if (!supabase) return;
  await supabase.from("assignments").delete().eq("id", id);
}

// ─────────────────────────────────────────────────────────────────────────────
// Rewards
// ─────────────────────────────────────────────────────────────────────────────

export async function getRewards(userId) {
  if (!supabase) return [];
  const { data, error } = await supabase
    .from("rewards")
    .select("*")
    .eq("user_id", userId)
    .order("created_at", { ascending: true });
  if (error) { console.error("getRewards:", error.message); return []; }
  return data ?? [];
}

export async function createReward(userId, { title, cost = 25 }) {
  if (!supabase) return null;
  const { data, error } = await supabase
    .from("rewards")
    .insert({ user_id: userId, title, cost })
    .select()
    .single();
  if (error) { console.error("createReward:", error.message); return null; }
  return data;
}

export async function deleteReward(rewardId) {
  if (!supabase) return;
  await supabase.from("rewards").delete().eq("id", rewardId);
}

export async function redeemReward(userId, reward) {
  if (!supabase || !userId || !reward) return { ok: false, reason: "unavailable" };
  const { data, error } = await supabase.rpc("redeem_tracker_reward", { reward_id: reward.id });
  if (error) { console.error("redeemReward:", error.message); return { ok: false, reason: "update_failed" }; }
  return data?.ok ? { ok: true, redeemed_count: data.redeemed_count } : { ok: false, reason: data?.reason || "insufficient_gold" };
}

export async function getWeeklyEvents(userId, startDate, endDate) {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase.from("tracker_events").select("date,type,xp_delta,hp_delta,streak").eq("user_id", userId).gte("date", startDate).lte("date", endDate);
  if (error) { console.error("getWeeklyEvents:", error.message); return null; }
  return data ?? [];
}

export async function dismissWeeklyReview(userId, weekStart) {
  if (!supabase || !userId) return false;
  const { error } = await supabase.from("tracker_review_dismissals").upsert({ user_id: userId, week_start: weekStart }, { onConflict: "user_id,week_start" });
  if (error) { console.error("dismissWeeklyReview:", error.message); return false; }
  return true;
}

export async function getDismissedReviews(userId) {
  if (!supabase || !userId) return [];
  const { data, error } = await supabase.from("tracker_review_dismissals").select("week_start").eq("user_id", userId);
  if (error) { console.error("getDismissedReviews:", error.message); return null; }
  return (data ?? []).map((row) => row.week_start);
}
