import type { PomodoroSession } from "./api";

/** Pomodoros a session earned for its own task. */
export function sessionCredit(session: PomodoroSession): number {
  return session.credit ?? (session.completed ? 1 : 0);
}

/**
 * A session's part of the real pomodoro count. A pomodoro shared by several
 * tasks credits each of them, but only counts once in daily totals.
 */
export function sessionShare(session: PomodoroSession): number {
  return session.share ?? sessionCredit(session);
}
