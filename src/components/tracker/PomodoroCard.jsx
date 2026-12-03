import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LineIcon } from "../LineIcon";
import { cancelFocusSession, completeFocusSession, getOpenFocusSession, startFocusSession } from "../../services/tracker";

const STORAGE_KEY = "tracker-pomodoro-settings";
const DEFAULTS = { focus: 25, short: 5, long: 15, every: 4, autoBreaks: false, autoFocus: false, chime: true };
const MODES = ["focus", "short", "long"];
const COLORS = { focus: "var(--accent)", short: "#5fb3a1", long: "#6f8fd8" };
function loadSettings() {
  try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(STORAGE_KEY) || "{}") }; } catch { return DEFAULTS; }
}
function formatTime(seconds) { return `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`; }
function playEndChime() {
  try {
    const context = new window.AudioContext();
    [660, 880].forEach((frequency, index) => {
      const oscillator = context.createOscillator(); const gain = context.createGain();
      oscillator.frequency.value = frequency; gain.gain.setValueAtTime(0.0001, context.currentTime + index * 0.18);
      gain.gain.exponentialRampToValueAtTime(0.12, context.currentTime + index * 0.18 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, context.currentTime + index * 0.18 + 0.28);
      oscillator.connect(gain); gain.connect(context.destination); oscillator.start(context.currentTime + index * 0.18); oscillator.stop(context.currentTime + index * 0.18 + 0.3);
    });
    window.setTimeout(() => context.close(), 900);
  } catch { /* Audio may be unavailable or blocked. */ }
}

export function PomodoroCard({ userId, dailies, onCompleted }) {
  const [settings, setSettings] = useState(loadSettings);
  const [mode, setMode] = useState("focus");
  const [session, setSession] = useState(null);
  const [seconds, setSeconds] = useState(25 * 60);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [dailyId, setDailyId] = useState("");
  const [result, setResult] = useState(null);
  const [message, setMessage] = useState("");
  const [isLoadingSession, setIsLoadingSession] = useState(Boolean(userId));
  const [isStarting, setIsStarting] = useState(false);
  const [isCancelling, setIsCancelling] = useState(false);
  const [focusCount, setFocusCount] = useState(() => {
    try { const count = Number(localStorage.getItem("tracker-focus-count") || 0); return Number.isFinite(count) ? count % loadSettings().every : 0; } catch { return 0; }
  });
  const startAudio = useRef(null);
  const completing = useRef(false);
  const color = COLORS[mode];
  const duration = settings[mode] * 60;

  useEffect(() => {
    const audio = new Audio("/sounds/bubble-start.wav"); audio.volume = 0.6; startAudio.current = audio;
    return () => { startAudio.current = null; };
  }, []);

  useEffect(() => { localStorage.setItem(STORAGE_KEY, JSON.stringify(settings)); }, [settings]);

  useEffect(() => {
    if (!userId) { setIsLoadingSession(false); return undefined; }
    let mounted = true;
    setIsLoadingSession(true);
    getOpenFocusSession(userId).then((open) => {
      if (!mounted || !open) return;
      setSession(open); setMode("focus");
    }).catch(() => {
      if (mounted) setMessage("Could not check for an active focus session. Refresh before starting another.");
    }).finally(() => { if (mounted) setIsLoadingSession(false); });
    return () => { mounted = false; };
  }, [userId]);

  const updateClock = useCallback(() => {
    if (!session) { setSeconds(duration); return; }
    const remaining = Math.max(0, Math.ceil((new Date(session.started_at).getTime() + session.minutes * 60000 - Date.now()) / 1000));
    setSeconds(remaining);
  }, [duration, session]);
  useEffect(() => {
    if (!session && mode !== "focus") return undefined;
    updateClock(); const timer = window.setInterval(updateClock, 250); return () => window.clearInterval(timer);
  }, [mode, session, updateClock]);

  const onFinish = useCallback(async () => {
    if (!session || completing.current) return;
    completing.current = true;
    const completed = await completeFocusSession(session.id);
    if (completed?.ok) {
      setResult({ xp: completed.xp_gain, gold: completed.gold_gain }); setSession(null); setSeconds(duration);
      const nextCount = (Number(localStorage.getItem("tracker-focus-count") || 0) + 1) % settings.every;
      localStorage.setItem("tracker-focus-count", String(nextCount)); setFocusCount(nextCount);
      if (settings.chime) playEndChime();
      onCompleted?.();
      const nextMode = nextCount === 0 ? "long" : "short";
      setMode(nextMode);
      if (settings.autoBreaks) {
        setSeconds(settings[nextMode] * 60);
        setBreakStartedAt(Date.now());
        setMessage(`Focus complete · +${completed.xp_gain} XP · +${completed.gold_gain} gold. ${nextMode === "long" ? "Long" : "Short"} break started.`);
      }
      else setMessage(`Focus complete · +${completed.xp_gain} XP · +${completed.gold_gain} gold.`);
    } else if (completed?.reason === "too_early") {
      setMessage("The server is still confirming your focus time. Checking again shortly.");
      window.setTimeout(() => onFinish(), 1200);
    } else if (completed?.reason === "unavailable") {
      setSession(null); setMessage("This focus session is no longer active.");
    } else setMessage("Could not complete the session. Check your connection and try again.");
    completing.current = false;
  }, [duration, onCompleted, session, settings.autoBreaks, settings.chime, settings.every]);

  useEffect(() => { if (session && seconds === 0) onFinish(); }, [onFinish, seconds, session]);

  const start = async () => {
    if (isStarting || isLoadingSession) return;
    setIsStarting(true);
    setResult(null); setMessage("");
    const audio = startAudio.current;
    let muted = false; try { muted = localStorage.getItem("typing-sound-muted") === "true"; } catch { /* ignore */ }
    if (audio && !muted) { audio.currentTime = 0; audio.play().catch(() => {}); }
    try {
      if (mode === "focus") {
        const started = await startFocusSession(dailyId || null, settings.focus);
        if (started?.ok) { setSession({ id: started.id, started_at: started.started_at, minutes: settings.focus }); setSeconds(settings.focus * 60); }
        else setMessage("Could not start focus. Confirm the tracker migration is installed and try again.");
      } else {
        setSeconds(settings[mode] * 60);
        setBreakStartedAt(Date.now());
      }
    } catch {
      setMessage("Could not start the timer. Check your connection and try again.");
    } finally { setIsStarting(false); }
  };

  const [breakStartedAt, setBreakStartedAt] = useState(null);
  useEffect(() => {
    if (mode === "focus" || !breakStartedAt) return undefined;
    const tick = () => setSeconds(Math.max(0, Math.ceil((breakStartedAt + duration * 1000 - Date.now()) / 1000)));
    tick(); const timer = window.setInterval(tick, 250); return () => window.clearInterval(timer);
  }, [breakStartedAt, duration, mode]);
  useEffect(() => {
    if (mode === "focus" || !breakStartedAt || seconds !== 0) return;
    setBreakStartedAt(null); setMessage("Break complete.");
    if (settings.chime) playEndChime();
    if (settings.autoFocus) {
      setResult(null); setMode("focus"); setSeconds(settings.focus * 60);
      startFocusSession(dailyId || null, settings.focus).then((started) => {
        if (started?.ok) setSession({ id: started.id, started_at: started.started_at, minutes: settings.focus });
        else setMessage("Break complete, but focus could not auto-start. Press START to try again.");
      });
    }
  }, [breakStartedAt, dailyId, mode, seconds, settings.autoFocus, settings.chime, settings.focus]);

  const toggleBreak = () => {
    if (breakStartedAt) {
      const remaining = Math.max(0, Math.ceil((breakStartedAt + duration * 1000 - Date.now()) / 1000));
      setSeconds(remaining); setBreakStartedAt(null);
    } else {
      setBreakStartedAt(Date.now() - (duration - seconds) * 1000);
    }
  };

  const cancel = async () => {
    if (!session || isCancelling) return;
    setIsCancelling(true);
    try {
      const cancelled = await cancelFocusSession(session.id);
      if (cancelled?.ok) { setSession(null); setSeconds(settings.focus * 60); setMessage("Focus cancelled."); }
      else if (cancelled?.reason === "migration_missing") setMessage("Install scripts/tracker-v3-pomodoro-cancel.sql in Supabase, then refresh.");
      else setMessage("Could not cancel this focus session. It may have ended already, or the database request failed. Refresh and try again.");
    } catch {
      setMessage("Could not cancel the focus session. Check your connection and try again.");
    } finally { setIsCancelling(false); }
  };

  const elapsed = Math.max(0, duration - seconds);
  const progress = session ? Math.min(1, Math.max(0, (Date.now() - new Date(session.started_at).getTime()) / (session.minutes * 60000))) : duration ? elapsed / duration : 0;
  const stroke = 2 * Math.PI * 94;
  const labels = useMemo(() => ({ focus: "Focus", short: "Short Break", long: "Long Break" }), []);

  return (
    <section
      className="tracker-panel pomodoro-card"
      style={{ "--pomodoro-color": color }}
      aria-label="Pomodoro timer"
      aria-busy={isLoadingSession || isStarting || isCancelling}
    >
      <div className="pomodoro-head">
        <div className="pomodoro-title">
          <LineIcon name="clock" size={18} />
          <div>
            <span className="eyebrow">Focus sessions</span>
            <h2>Pomodoro</h2>
          </div>
        </div>
        <div className="pomodoro-settings-wrap">
          <button
            type="button"
            className="tracker-icon-btn"
            aria-label="Pomodoro settings"
            aria-expanded={settingsOpen}
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <LineIcon name="settings" size={17} />
          </button>
          {settingsOpen && (
            <div className="pomodoro-popover" role="group" aria-label="Pomodoro settings">
              {[
                ["focus", "Focus minutes", 5, 120],
                ["short", "Short break", 1, 60],
                ["long", "Long break", 1, 60],
                ["every", "Long break every N", 2, 12],
              ].map(([key, label, min, max]) => (
                <label key={key}>
                  {label}
                  <input
                    type="number"
                    min={min}
                    max={max}
                    value={settings[key]}
                    onChange={(event) => setSettings((old) => ({
                      ...old,
                      [key]: Math.min(max, Math.max(min, Number(event.target.value) || min)),
                    }))}
                  />
                </label>
              ))}
              {[
                ["autoBreaks", "Auto-start breaks"],
                ["autoFocus", "Auto-start focus"],
                ["chime", "Chime on end"],
              ].map(([key, label]) => (
                <label className="pomodoro-check" key={key}>
                  <input
                    type="checkbox"
                    checked={settings[key]}
                    onChange={(event) => setSettings((old) => ({ ...old, [key]: event.target.checked }))}
                  />
                  {label}
                </label>
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="pomodoro-tabs" role="tablist" aria-label="Timer mode">
        {MODES.map((item) => (
          <button
            type="button"
            role="tab"
            aria-selected={mode === item}
            className={mode === item ? "is-active" : ""}
            key={item}
            disabled={Boolean(session) || isLoadingSession}
            onClick={() => {
              if (session) return;
              setMode(item);
              setBreakStartedAt(null);
              setSeconds(settings[item] * 60);
              setMessage("");
            }}
          >
            {labels[item]}
          </button>
        ))}
      </div>

      <div className="pomodoro-clock" role="timer" aria-live="off" aria-label={`${labels[mode]} ${formatTime(seconds)}`}>
        <svg viewBox="0 0 220 220" aria-hidden="true">
          <circle className="pomodoro-track" cx="110" cy="110" r="94" />
          <circle
            className="pomodoro-progress"
            cx="110"
            cy="110"
            r="94"
            style={{ strokeDasharray: stroke, strokeDashoffset: stroke * (1 - progress) }}
          />
        </svg>
        <div className="pomodoro-time">
          <strong>{formatTime(seconds)}</strong>
          <span>{labels[mode]}</span>
        </div>
      </div>

      {mode === "focus" && !session && (
        <label className="pomodoro-task">
          Focus on
          <select value={dailyId} onChange={(event) => setDailyId(event.target.value)}>
            <option value="">Choose a daily (optional)</option>
            {dailies.filter((daily) => !daily.completed).map((daily) => (
              <option value={daily.id} key={daily.id}>{daily.title}</option>
            ))}
          </select>
        </label>
      )}

      <div className="pomodoro-session-progress">
        <span>#{focusCount + 1}</span>
        <div role="img" aria-label={`${focusCount} of ${settings.every} focus sessions completed`}>
          {Array.from({ length: settings.every }, (_, index) => (
            <i className={index < focusCount ? "is-done" : ""} key={index} />
          ))}
        </div>
        <small>until long break</small>
      </div>

      {session ? (
        <button type="button" className="pomodoro-start" onClick={cancel} disabled={isCancelling}>
          {isCancelling ? "CANCELLING…" : "Cancel Focus"}
        </button>
      ) : mode === "focus" ? (
        <button type="button" className="pomodoro-start" onClick={start} disabled={isLoadingSession || isStarting}>
          {isStarting ? "STARTING…" : "START"}
        </button>
      ) : (
        <button type="button" className="pomodoro-start" onClick={breakStartedAt ? toggleBreak : start} disabled={isStarting}>
          {breakStartedAt ? "PAUSE" : seconds < duration ? "RESUME" : "START"}
        </button>
      )}

      {(message || result) && (
        <p className="pomodoro-message" role="status">
          {result ? `Session rewards: +${result.xp} XP · +${result.gold} gold` : message}
        </p>
      )}
    </section>
  );
}
