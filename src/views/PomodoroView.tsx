import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  countFocusSessionsTotalSince,
  DEFAULT_POMODORO_SETTINGS,
  isTaskDeleted,
  listFocusCountsSince,
  PomodoroSettings,
  listTasks,
  recordPomodoroSession,
  SessionKind,
  startOfLocalDayMs,
  Task,
  updateTask,
} from "../lib/api";
import { FullscreenIcon } from "../components/FullscreenIcon";
import { ChevronDownIcon, StopIcon } from "../components/Icons";
import { useI18n } from "../components/LocaleProvider";
import { playPomodoroEndChime } from "../lib/pomodoroChime";
import { vibratePomodoroEnd } from "../lib/pomodoroVibrate";
import { dayKey } from "../lib/calendar";
import { useLocalToday } from "../lib/useLocalToday";
import { formatTaskLineage, inTaskListOrder, taskById, taskListRank } from "../lib/taskTree";
import {
  dropFromLedger,
  emptyLedger,
  joinLedger,
  leaveLedger,
  settleLedger,
  type FocusLedger,
  type LedgerCredit,
} from "../lib/pomodoroLedger";
import {
  formatPomodoroAmount,
  formatPomodoroClock,
  pomodoroPhaseLabel,
  type PomodoroPhase,
  type PomodoroStatus,
  type PomodoroTick,
} from "../lib/pomodoroTimer";

/** ▶ on a task, or several tasks picked together: focus on them now. Each request bumps the token. */
export interface PomodoroPlayRequest {
  token: number;
  taskIds: string[];
}

interface PomodoroViewProps {
  tasks: Task[];
  /** Tasks in the pomodoro, in the order they joined. */
  focusTaskIds: string[];
  /** The pomodoro changed its tasks (joined, stopped, completed or deleted). */
  onFocusTaskIdsChange: (ids: string[]) => void;
  /**
   * The selected task. While the timer is idle with no tasks, Start offers to
   * focus on it; it joins only when Start is pressed.
   */
  candidateTaskId?: string | null;
  settings: PomodoroSettings;
  playRequest?: PomodoroPlayRequest | null;
  onSessionsChanged?: () => void;
  fullscreen?: boolean;
  onToggleFullscreen?: () => void;
  /** Whether a session is running or paused (not idle). */
  onTimingChange?: (timing: boolean) => void;
  onTick?: (tick: PomodoroTick) => void;
  onTaskChange?: (task: Task) => void;
  onTasksChange?: (tasks: Task[]) => void;
  dataEpoch?: number;
}

type TimerPhase = PomodoroPhase;
type TimerStatus = PomodoroStatus;

function plannedFor(phase: TimerPhase, settings: PomodoroSettings): number {
  if (phase === "focus") return Math.max(1, settings.focusMinutes) * 60;
  if (phase === "long_break") {
    return Math.max(1, settings.longBreakMinutes) * 60;
  }
  return Math.max(1, settings.shortBreakMinutes) * 60;
}

function isBreakPhase(phase: TimerPhase): boolean {
  return phase === "break" || phase === "long_break";
}

function secondsUntil(endsAt: number, now = Date.now()): number {
  return Math.max(0, Math.ceil((endsAt - now) / 1000));
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

export function PomodoroView({
  tasks,
  focusTaskIds,
  onFocusTaskIdsChange,
  candidateTaskId = null,
  settings,
  playRequest = null,
  onSessionsChanged,
  fullscreen = false,
  onToggleFullscreen,
  onTimingChange,
  onTick,
  onTaskChange,
  onTasksChange,
  dataEpoch = 0,
}: PomodoroViewProps) {
  const { locale, t } = useI18n();
  const today = useLocalToday();
  const todayKey = dayKey(today);
  const [phase, setPhase] = useState<TimerPhase>("focus");
  const [status, setStatus] = useState<TimerStatus>("idle");
  const [remaining, setRemaining] = useState(
    () => plannedFor("focus", DEFAULT_POMODORO_SETTINGS),
  );
  const [todayByTask, setTodayByTask] = useState<ReadonlyMap<string, number>>(new Map());
  const [todayTotal, setTodayTotal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  /**
   * Whether several tasks show as a full list. They start folded into one line
   * so a long list does not push the timer down; the choice lasts while the app
   * stays open.
   */
  const [taskListOpen, setTaskListOpen] = useState(false);
  const taskListId = useId();

  const phaseRef = useRef(phase);
  const statusRef = useRef(status);
  const remainingRef = useRef(remaining);
  /** Start of the focus or break that is under way; null between segments. */
  const segmentStartedAtRef = useRef<number | null>(null);
  const endsAtRef = useRef<number | null>(null);
  const plannedRef = useRef(plannedFor("focus", DEFAULT_POMODORO_SETTINGS));
  const finishingRef = useRef(false);
  const lastPlayTokenRef = useRef(playRequest?.token ?? 0);
  const settingsRef = useRef(settings);
  /** Who is focusing in the current focus pomodoro and what each has earned. */
  const ledgerRef = useRef<FocusLedger>(emptyLedger());
  /** Task a running break is recorded against. */
  const breakTaskIdRef = useRef<string | null>(null);
  const focusIdsRef = useRef(focusTaskIds);
  /** Last seen status of each task in the pomodoro, to notice completions. */
  const knownStatusRef = useRef(new Map<string, Task["status"]>());
  const taskByIdMap = useMemo(() => taskById(tasks), [tasks]);
  const taskByIdRef = useRef(taskByIdMap);

  phaseRef.current = phase;
  statusRef.current = status;
  remainingRef.current = remaining;
  settingsRef.current = settings;
  focusIdsRef.current = focusTaskIds;
  taskByIdRef.current = taskByIdMap;

  const tasksRank = useMemo(() => taskListRank(tasks), [tasks]);
  /** Shown in the same order as the task list, whatever order they joined in. */
  const focusTasks = useMemo(
    () =>
      inTaskListOrder(
        focusTaskIds
          .map((id) => taskByIdMap.get(id))
          .filter((task): task is Task => task != null && !isTaskDeleted(task)),
        tasksRank,
      ),
    [focusTaskIds, taskByIdMap, tasksRank],
  );
  const focusKey = focusTasks.map((task) => task.id).join("|");
  /** The selected task, offered while the timer is idle and has no tasks. */
  const candidate = useMemo(() => {
    if (status !== "idle" || focusTasks.length > 0 || !candidateTaskId) return null;
    const task = taskByIdMap.get(candidateTaskId);
    return task && !isTaskDeleted(task) && task.status !== "done" ? task : null;
  }, [status, focusTasks.length, candidateTaskId, taskByIdMap]);
  const candidateRef = useRef(candidate);
  candidateRef.current = candidate;

  function setFocusIds(next: string[]) {
    if (sameIds(next, focusIdsRef.current)) return;
    focusIdsRef.current = next;
    onFocusTaskIdsChange(next);
  }

  function liveTaskIds(): string[] {
    return focusIdsRef.current.filter((id) => {
      const task = taskByIdRef.current.get(id);
      return task != null && !isTaskDeleted(task);
    });
  }

  function isFocusLive(): boolean {
    return (
      phaseRef.current === "focus" &&
      segmentStartedAtRef.current != null &&
      (statusRef.current === "running" || statusRef.current === "paused")
    );
  }

  /** How far the current segment has run, from 0 to 1. */
  function currentProgress(): number {
    const planned = plannedRef.current;
    if (planned <= 0) return 0;
    let left = remainingRef.current;
    if (statusRef.current === "running" && endsAtRef.current != null) {
      left = Math.max(0, (endsAtRef.current - Date.now()) / 1000);
    }
    return Math.min(1, Math.max(0, (planned - left) / planned));
  }

  function beginSegment(segmentPhase: TimerPhase, ids: string[]) {
    const now = Date.now();
    segmentStartedAtRef.current = now;
    if (segmentPhase === "focus") {
      let ledger = emptyLedger();
      for (const id of ids) ledger = joinLedger(ledger, id, 0, now);
      ledgerRef.current = ledger;
      breakTaskIdRef.current = null;
    } else {
      ledgerRef.current = emptyLedger();
      breakTaskIdRef.current = ids[0] ?? null;
    }
  }

  function clearSegment() {
    segmentStartedAtRef.current = null;
    ledgerRef.current = emptyLedger();
    breakTaskIdRef.current = null;
  }

  function sessionStartMs(taskId: string, since: number): number {
    const task = taskByIdRef.current.get(taskId);
    return task && since < task.created_at ? task.created_at : since;
  }

  function sessionEndMs(startedAt: number): number {
    const cap = startedAt + plannedRef.current * 1000;
    return Math.max(startedAt + 1, Math.min(Date.now(), cap));
  }

  useEffect(() => {
    onTimingChange?.(status === "running" || status === "paused");
    onTick?.({ status, remaining, phase });
  }, [status, remaining, phase, onTimingChange, onTick]);

  // Apply duration changes while idle so the next session uses new settings.
  useEffect(() => {
    if (statusRef.current !== "idle" || segmentStartedAtRef.current != null) return;
    if (!settings.breaksEnabled && isBreakPhase(phaseRef.current)) {
      setPhase("focus");
      const next = plannedFor("focus", settings);
      plannedRef.current = next;
      setRemaining(next);
      return;
    }
    const next = plannedFor(phaseRef.current, settings);
    plannedRef.current = next;
    setRemaining(next);
  }, [settings]);

  async function refreshTodayFocus() {
    const since = startOfLocalDayMs();
    const [rows, total] = await Promise.all([
      listFocusCountsSince(since),
      countFocusSessionsTotalSince(since),
    ]);
    setTodayByTask(new Map(rows.map((row) => [row.task_id, row.count])));
    setTodayTotal(total);
  }

  useEffect(() => {
    let cancelled = false;
    const since = startOfLocalDayMs();
    Promise.all([listFocusCountsSince(since), countFocusSessionsTotalSince(since)])
      .then(([rows, total]) => {
        if (cancelled) return;
        setTodayByTask(new Map(rows.map((row) => [row.task_id, row.count])));
        setTodayTotal(total);
      })
      .catch((err) => {
        if (!cancelled) setError(String(err));
      });
    return () => {
      cancelled = true;
    };
  }, [focusKey, dataEpoch, todayKey]);

  async function writeSessions(
    rows: { taskId: string; since: number; credit: number; share: number; completed: boolean }[],
    kind: SessionKind,
  ) {
    if (rows.length === 0) return;
    const planned = plannedRef.current;
    const results = await Promise.allSettled(
      rows.map((row) => {
        const startedAt = sessionStartMs(row.taskId, row.since);
        return recordPomodoroSession({
          task_id: row.taskId,
          kind,
          planned_seconds: planned,
          started_at: startedAt,
          ended_at: sessionEndMs(startedAt),
          completed: row.completed,
          credit: row.credit,
          share: row.share,
        });
      }),
    );
    for (const result of results) {
      if (result.status === "rejected") {
        const message = String(result.reason);
        if (!message.includes("Task not found")) setError(message);
      }
    }
    onSessionsChanged?.();
    try {
      await refreshTodayFocus();
    } catch (err) {
      setError(String(err));
    }
  }

  async function writeCredits(credits: LedgerCredit[]) {
    await writeSessions(
      credits.map((credit) => ({ ...credit, completed: true })),
      "focus",
    );
  }

  /** Close the segment under way: credit a finished focus, or log what was cut short. */
  async function closeSegment(completed: boolean) {
    if (segmentStartedAtRef.current == null) return;
    const started = segmentStartedAtRef.current;
    if (phaseRef.current === "focus") {
      const ledger = ledgerRef.current;
      ledgerRef.current = emptyLedger();
      if (completed) {
        await writeCredits(settleLedger(ledger, 1).credits);
      } else {
        await writeSessions(
          ledger.active.map((entry) => ({
            taskId: entry.taskId,
            since: entry.since,
            credit: 0,
            share: 0,
            completed: false,
          })),
          "focus",
        );
      }
      return;
    }
    const taskId = breakTaskIdRef.current;
    breakTaskIdRef.current = null;
    if (taskId && taskByIdRef.current.has(taskId)) {
      await writeSessions(
        [{ taskId, since: started, credit: 0, share: 0, completed }],
        "break",
      );
    }
  }

  async function resolveNextPhaseAfterFocus(
    completedFocus: boolean,
  ): Promise<TimerPhase> {
    const cfg = settingsRef.current;
    if (!cfg.breaksEnabled) return "focus";
    if (!completedFocus) return "break";

    try {
      const total = await countFocusSessionsTotalSince(startOfLocalDayMs());
      const tenths = Math.round(total * 10);
      if (
        cfg.longBreakEnabled &&
        cfg.longBreakInterval > 0 &&
        tenths > 0 &&
        tenths % (cfg.longBreakInterval * 10) === 0
      ) {
        return "long_break";
      }
    } catch (err) {
      setError(String(err));
    }
    return "break";
  }

  async function nextPhaseFrom(
    current: TimerPhase,
    completed: boolean,
  ): Promise<TimerPhase> {
    if (current === "focus") {
      return resolveNextPhaseAfterFocus(completed);
    }
    return "focus";
  }

  function maybeAutoStart(nextPhase: TimerPhase) {
    const cfg = settingsRef.current;
    const shouldAuto =
      (nextPhase === "focus" && cfg.autoStartFocus) ||
      (isBreakPhase(nextPhase) && cfg.autoStartBreak && cfg.breaksEnabled);
    if (!shouldAuto || liveTaskIds().length === 0) return;
    window.setTimeout(() => {
      if (statusRef.current !== "idle" || finishingRef.current) return;
      const ids = liveTaskIds();
      if (ids.length === 0) return;
      phaseRef.current = nextPhase;
      plannedRef.current = plannedFor(nextPhase, settingsRef.current);
      beginSegment(nextPhase, ids);
      setRemaining(plannedRef.current);
      setStatus("running");
    }, 0);
  }

  async function finishSegment(completed: boolean) {
    if (finishingRef.current) return;
    finishingRef.current = true;
    setStatus("idle");
    const current = phaseRef.current;
    if (completed) {
      const endedBreak = isBreakPhase(current);
      void playPomodoroEndChime(
        endedBreak ? "break" : "focus",
        endedBreak
          ? settingsRef.current.breakEndSound
          : settingsRef.current.focusEndSound,
      );
      const vibrate = endedBreak
        ? settingsRef.current.breakEndVibrate
        : settingsRef.current.focusEndVibrate;
      if (vibrate) vibratePomodoroEnd();
    }
    await closeSegment(completed);
    clearSegment();

    const nextPhase = await nextPhaseFrom(current, completed);
    const nextPlanned = plannedFor(nextPhase, settingsRef.current);
    phaseRef.current = nextPhase;
    setPhase(nextPhase);
    plannedRef.current = nextPlanned;
    setRemaining(nextPlanned);
    finishingRef.current = false;
    maybeAutoStart(nextPhase);
  }

  function pauseIfNobodyFocusing() {
    if (!isFocusLive() || ledgerRef.current.active.length > 0) return;
    if (statusRef.current !== "running") return;
    if (endsAtRef.current != null) {
      const left = secondsUntil(endsAtRef.current);
      remainingRef.current = left;
      setRemaining(left);
    }
    setStatus("paused");
  }

  // Follow the tasks in the pomodoro: credit and drop the ones that were
  // completed or deleted, and let tasks added while paused join the ledger.
  useEffect(() => {
    if (finishingRef.current) return;
    const credits: LedgerCredit[] = [];
    const kept: string[] = [];
    const live = isFocusLive();
    const progress = live ? currentProgress() : 0;
    const known = knownStatusRef.current;
    const seen = new Map<string, Task["status"]>();
    for (const id of focusIdsRef.current) {
      const task = taskByIdMap.get(id);
      if (!task || isTaskDeleted(task)) {
        ledgerRef.current = dropFromLedger(ledgerRef.current, id);
        continue;
      }
      if (task.status === "done" && known.get(id) === "todo") {
        if (live) {
          const result = leaveLedger(ledgerRef.current, id, progress);
          ledgerRef.current = result.ledger;
          if (result.credit) credits.push(result.credit);
        }
        continue;
      }
      seen.set(id, task.status);
      kept.push(id);
      if (live) {
        ledgerRef.current = joinLedger(ledgerRef.current, id, progress, Date.now());
      }
    }
    knownStatusRef.current = seen;
    setFocusIds(kept);
    if (credits.length > 0) void writeCredits(credits);
    pauseIfNobodyFocusing();
  }, [taskByIdMap, focusTaskIds]);

  useEffect(() => {
    if (status !== "running") return;

    endsAtRef.current = Date.now() + remainingRef.current * 1000;

    const sync = () => {
      if (finishingRef.current || statusRef.current !== "running") return;
      const endsAt = endsAtRef.current;
      if (endsAt == null) return;
      const next = secondsUntil(endsAt);
      if (next !== remainingRef.current) {
        remainingRef.current = next;
        setRemaining(next);
      }
      if (next <= 0) void finishSegment(true);
    };

    const onWake = () => sync();

    sync();
    const id = window.setInterval(sync, 1000);
    const onVis = () => {
      sync();
    };
    document.addEventListener("visibilitychange", onVis);
    window.addEventListener("focus", onWake);
    window.addEventListener("abyss-foreground", onWake);
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    void getCurrentWindow()
      .onFocusChanged(({ payload: focused }) => {
        if (focused) sync();
      })
      .then((stop) => {
        if (cancelled) stop();
        else unlisten = stop;
      })
      .catch(() => {
        /* Browser preview has no Tauri window. */
      });

    return () => {
      cancelled = true;
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVis);
      window.removeEventListener("focus", onWake);
      window.removeEventListener("abyss-foreground", onWake);
      unlisten?.();
      if (endsAtRef.current != null && statusRef.current === "paused") {
        const next = secondsUntil(endsAtRef.current);
        remainingRef.current = next;
        setRemaining(next);
      }
      endsAtRef.current = null;
    };
  }, [status]);

  function start() {
    let ids = liveTaskIds();
    if (ids.length === 0) {
      // An idle, empty pomodoro starts with the selected task it offers.
      const offered = candidateRef.current;
      if (!offered || statusRef.current !== "idle") return;
      ids = [offered.id];
      knownStatusRef.current.set(offered.id, offered.status);
      setFocusIds(ids);
    }
    setError(null);
    if (statusRef.current === "idle") {
      if (
        isBreakPhase(phaseRef.current) &&
        !settingsRef.current.breaksEnabled
      ) {
        setPhase("focus");
        phaseRef.current = "focus";
        const next = plannedFor("focus", settingsRef.current);
        plannedRef.current = next;
        setRemaining(next);
      }
      plannedRef.current = plannedFor(phaseRef.current, settingsRef.current);
      beginSegment(phaseRef.current, ids);
      if (remainingRef.current <= 0) {
        setRemaining(plannedRef.current);
      }
    } else if (isFocusLive()) {
      const progress = currentProgress();
      const now = Date.now();
      for (const id of ids) {
        ledgerRef.current = joinLedger(ledgerRef.current, id, progress, now);
      }
    }
    setStatus("running");
  }

  function pause() {
    if (statusRef.current === "running" && endsAtRef.current != null) {
      const next = secondsUntil(endsAtRef.current);
      remainingRef.current = next;
      setRemaining(next);
    }
    setStatus("paused");
  }

  async function skip() {
    if (
      liveTaskIds().length === 0 &&
      segmentStartedAtRef.current == null &&
      !candidateRef.current
    ) {
      return;
    }
    if (statusRef.current === "idle" && segmentStartedAtRef.current == null) {
      const nextPhase = await nextPhaseFrom(phaseRef.current, false);
      const nextPlanned = plannedFor(nextPhase, settingsRef.current);
      phaseRef.current = nextPhase;
      setPhase(nextPhase);
      plannedRef.current = nextPlanned;
      setRemaining(nextPlanned);
      return;
    }
    await finishSegment(false);
  }

  async function reset() {
    if (segmentStartedAtRef.current != null) {
      await closeSegment(false);
    }
    clearSegment();
    finishingRef.current = false;
    setStatus("idle");
    phaseRef.current = "focus";
    setPhase("focus");
    const next = plannedFor("focus", settingsRef.current);
    plannedRef.current = next;
    setRemaining(next);
  }

  /** Stop focusing on one task; the pomodoro carries on while others remain. */
  function stopTask(taskId: string) {
    setError(null);
    if (isFocusLive()) {
      const result = leaveLedger(ledgerRef.current, taskId, currentProgress());
      ledgerRef.current = result.ledger;
      if (result.credit) void writeCredits([result.credit]);
    } else {
      ledgerRef.current = dropFromLedger(ledgerRef.current, taskId);
    }
    if (breakTaskIdRef.current === taskId) {
      breakTaskIdRef.current = liveTaskIds().find((id) => id !== taskId) ?? null;
    }
    setFocusIds(focusIdsRef.current.filter((id) => id !== taskId));
    pauseIfNobodyFocusing();
  }

  useEffect(() => {
    if (!playRequest || playRequest.token === lastPlayTokenRef.current) return;
    lastPlayTokenRef.current = playRequest.token;
    void handlePlay(playRequest.token, playRequest.taskIds);
  }, [playRequest]);

  async function handlePlay(token: number, taskIds: readonly string[]) {
    // A pomodoro that is ringing right now finishes writing its sessions first.
    for (let tries = 0; finishingRef.current && tries < 100; tries += 1) {
      await new Promise((resolve) => window.setTimeout(resolve, 20));
    }
    if (lastPlayTokenRef.current !== token) return;
    const wanted = [...new Set(taskIds)].filter((id) => {
      const task = taskByIdRef.current.get(id);
      return task != null && !isTaskDeleted(task);
    });
    if (wanted.length === 0) return;

    if (isFocusLive()) {
      // Join the focus that is already under way.
      const joining = wanted.filter((id) => !focusIdsRef.current.includes(id));
      if (joining.length > 0) setFocusIds([...focusIdsRef.current, ...joining]);
      const progress = currentProgress();
      const now = Date.now();
      for (const id of wanted) {
        const task = taskByIdRef.current.get(id);
        if (task) knownStatusRef.current.set(id, task.status);
        ledgerRef.current = joinLedger(ledgerRef.current, id, progress, now);
      }
      setError(null);
      if (statusRef.current !== "running") setStatus("running");
      return;
    }

    // No focus under way: a break (running, paused or waiting) ends and a new
    // focus pomodoro starts. ▶ on a task already in the pomodoro keeps all of
    // them; ▶ on another task focuses on that task alone, and tasks picked
    // together focus on exactly those tasks.
    const [single] = wanted;
    const ids =
      wanted.length === 1 && focusIdsRef.current.includes(single)
        ? liveTaskIds()
        : wanted;
    setError(null);
    finishingRef.current = true;
    if (statusRef.current === "running" && endsAtRef.current != null) {
      const left = secondsUntil(endsAtRef.current);
      remainingRef.current = left;
      setRemaining(left);
    }
    endsAtRef.current = null;
    const hadSegment = segmentStartedAtRef.current != null;
    setStatus("idle");
    if (hadSegment) await closeSegment(false);
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    if (lastPlayTokenRef.current !== token) {
      finishingRef.current = false;
      return;
    }
    clearSegment();
    const startIds = ids.filter((id) => {
      const row = taskByIdRef.current.get(id);
      return row != null && !isTaskDeleted(row);
    });
    if (startIds.length === 0) {
      finishingRef.current = false;
      return;
    }
    setFocusIds(startIds);
    for (const id of startIds) {
      const row = taskByIdRef.current.get(id);
      if (row) knownStatusRef.current.set(id, row.status);
    }
    const next = plannedFor("focus", settingsRef.current);
    phaseRef.current = "focus";
    plannedRef.current = next;
    remainingRef.current = next;
    beginSegment("focus", startIds);
    setPhase("focus");
    setRemaining(next);
    finishingRef.current = false;
    setStatus("running");
  }

  async function toggleTask(task: Task) {
    if (togglingId) return;
    setTogglingId(task.id);
    setError(null);
    try {
      const markingDone = task.status === "todo";
      const next = await updateTask({
        id: task.id,
        status: markingDone ? "done" : "todo",
      });
      if (markingDone && onTasksChange) {
        onTasksChange(await listTasks());
      } else {
        onTaskChange?.(next);
      }
    } catch (err) {
      setError(String(err));
    } finally {
      setTogglingId(null);
    }
  }

  const progress =
    plannedRef.current > 0 ? 1 - remaining / plannedRef.current : 0;
  const ringPhase = phase === "focus" ? "focus" : "break";
  const hasTasks = focusTasks.length > 0;
  const timing = status !== "idle";
  const many = focusTasks.length > 1;
  const listFolded = many && !taskListOpen;
  const candidateTitle = candidate ? formatTaskLineage(candidate, taskByIdMap) : "";

  return (
    <div className={`view pomodoro-view${fullscreen ? " is-fullscreen" : ""}`}>
      <header className="view-header pomodoro-header">
        <div className="pomodoro-header-text">
          <h1>{t("pomodoro.title")}</h1>
          <p>{t("pomodoro.hint")}</p>
        </div>
        {onToggleFullscreen && (
          <button
            type="button"
            className="secondary-btn pomodoro-fullscreen-btn"
            onClick={onToggleFullscreen}
            title={fullscreen ? t("pomodoro.exitFullscreen") : t("pomodoro.enterFullscreen")}
            aria-label={fullscreen ? t("pomodoro.exitFullscreen") : t("pomodoro.enterFullscreen")}
          >
            <FullscreenIcon exit={fullscreen} />
          </button>
        )}
      </header>

      {!hasTasks && !timing && !candidate ? (
        <div className="pomodoro-locked">
          <p>{t("pomodoro.pickTask")}</p>
        </div>
      ) : (
        <div className="pomodoro-panel">
          <div className="pomodoro-task">
            {many ? (
              <button
                type="button"
                className={`pomodoro-task-toggle${listFolded ? " is-collapsed" : ""}`}
                aria-expanded={!listFolded}
                aria-controls={taskListId}
                title={listFolded ? t("pomodoro.expandTasks") : t("pomodoro.collapseTasks")}
                onClick={() => setTaskListOpen((open) => !open)}
              >
                <span className="chip-label">
                  {t("pomodoro.focusingOnMany", { count: focusTasks.length })}
                </span>
                <ChevronDownIcon />
              </button>
            ) : (
              <span className="chip-label">
                {candidate ? t("pomodoro.candidateLabel") : t("pomodoro.focusingOn")}
              </span>
            )}
            {candidate ? (
              <>
                <ul className="pomodoro-task-list">
                  <li className="pomodoro-task-item is-candidate">
                    <strong className="pomodoro-task-title" title={candidateTitle}>
                      {candidateTitle}
                    </strong>
                    <span
                      className="pomodoro-task-today"
                      title={t("pomodoro.taskTodayTitle", {
                        count: formatPomodoroAmount(todayByTask.get(candidate.id) ?? 0),
                      })}
                    >
                      {t("pomodoro.taskToday", {
                        count: formatPomodoroAmount(todayByTask.get(candidate.id) ?? 0),
                      })}
                    </span>
                  </li>
                </ul>
                <p className="pomodoro-task-candidate-hint">{t("pomodoro.candidateHint")}</p>
              </>
            ) : hasTasks ? (
              <>
                {listFolded && (
                  <p
                    className="pomodoro-task-summary"
                    title={focusTasks
                      .map((task) => formatTaskLineage(task, taskByIdMap))
                      .join("\n")}
                  >
                    {focusTasks.map((task) => task.title).join(t("pomodoro.tasksSeparator"))}
                  </p>
                )}
                <ul
                  id={taskListId}
                  className={`pomodoro-task-list${many ? " is-multi" : ""}`}
                  hidden={listFolded}
                >
                  {focusTasks.map((task) => {
                    const title = formatTaskLineage(task, taskByIdMap);
                    const done = task.status === "done";
                    const todayCount = todayByTask.get(task.id) ?? 0;
                    return (
                      <li key={task.id} className="pomodoro-task-item">
                        <button
                          type="button"
                          className={`task-check${done ? " is-done" : ""}`}
                          aria-label={done ? t("common.markTodo") : t("common.markDone")}
                          title={done ? t("common.markTodo") : t("common.markDone")}
                          disabled={togglingId != null}
                          onClick={() => void toggleTask(task)}
                        />
                        <strong className="pomodoro-task-title" title={title}>
                          {title}
                        </strong>
                        <span
                          className="pomodoro-task-today"
                          title={t("pomodoro.taskTodayTitle", {
                            count: formatPomodoroAmount(todayCount),
                          })}
                        >
                          {t("pomodoro.taskToday", { count: formatPomodoroAmount(todayCount) })}
                        </span>
                        <button
                          type="button"
                          className="pomodoro-task-stop"
                          title={timing ? t("pomodoro.stopTask") : t("pomodoro.removeTask")}
                          aria-label={
                            timing
                              ? t("pomodoro.stopTaskNamed", { title: task.title })
                              : t("pomodoro.removeTaskNamed", { title: task.title })
                          }
                          onClick={() => stopTask(task.id)}
                        >
                          <StopIcon />
                        </button>
                      </li>
                    );
                  })}
                </ul>
              </>
            ) : (
              <p className="pomodoro-task-empty">
                {status === "paused" && phase === "focus"
                  ? t("pomodoro.noTasksPaused")
                  : t("pomodoro.noTasks")}
              </p>
            )}
            <span className="focus-count">
              {t("pomodoro.todayTotal", { total: formatPomodoroAmount(todayTotal) })}
            </span>
          </div>

          <div
            className={`timer-ring phase-${ringPhase}${status === "paused" ? " is-paused" : ""}`}
            style={{ ["--progress" as string]: String(progress) }}
          >
            <div className="timer-face">
              <span className="timer-phase">{pomodoroPhaseLabel(phase, locale)}</span>
              <span className="timer-digits">{formatPomodoroClock(remaining)}</span>
              <span className="timer-status">
                {status === "running"
                  ? t("pomodoro.running")
                  : status === "paused"
                    ? t("pomodoro.paused")
                    : t("pomodoro.idle")}
              </span>
            </div>
          </div>

          <div className="timer-controls">
            {status !== "running" ? (
              <button
                type="button"
                className={`primary-btn${status === "paused" ? " is-resume" : ""}`}
                onClick={start}
                disabled={!hasTasks && !candidate}
              >
                {status === "paused" ? t("pomodoro.resume") : t("pomodoro.start")}
              </button>
            ) : (
              <button type="button" className="primary-btn is-pause" onClick={pause}>
                {t("pomodoro.pause")}
              </button>
            )}
            <button type="button" className="secondary-btn" onClick={skip}>
              {t("pomodoro.skip")}
            </button>
            <button type="button" className="secondary-btn" onClick={reset}>
              {t("pomodoro.reset")}
            </button>
          </div>
        </div>
      )}

      {error && <p className="error-banner">{error}</p>}
    </div>
  );
}
