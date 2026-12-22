/**
 * Bookkeeping for one focus pomodoro that several tasks can share.
 *
 * Progress is credited in tenths of a pomodoro ("slots"). Every task earns the
 * slots it stayed for (`credit`), so two tasks that ran a whole pomodoro
 * together each gain one pomodoro. The real pomodoro is counted once: each slot
 * is worth 0.1 and is split evenly between the tasks that shared it (`share`),
 * so the shares of one pomodoro always add up to the time the timer ran.
 */

export const LEDGER_SLOTS = 10;

export interface LedgerEntry {
  taskId: string;
  /** First slot not yet credited to this task. */
  from: number;
  /** Wall-clock start of the uncredited stretch, used for the session row. */
  since: number;
}

interface LedgerRange {
  taskId: string;
  from: number;
  to: number;
}

export interface FocusLedger {
  /** Tasks focusing right now, in the order they joined. */
  active: LedgerEntry[];
  /** Stretches already written for this pomodoro. */
  credited: LedgerRange[];
}

export interface LedgerCredit {
  taskId: string;
  /** Wall-clock start of the credited stretch. */
  since: number;
  /** Pomodoros this task earned, in 0.1 steps. */
  credit: number;
  /** This task's part of the real pomodoro count. */
  share: number;
}

export function emptyLedger(): FocusLedger {
  return { active: [], credited: [] };
}

/** Progress (0–1) to the nearest slot, the same rounding the timer always used. */
export function progressSlot(progress: number): number {
  if (!Number.isFinite(progress)) return 0;
  return Math.round(Math.min(1, Math.max(0, progress)) * LEDGER_SLOTS);
}

export function ledgerTaskIds(ledger: FocusLedger): string[] {
  return ledger.active.map((entry) => entry.taskId);
}

export function joinLedger(
  ledger: FocusLedger,
  taskId: string,
  progress: number,
  now: number,
): FocusLedger {
  if (ledger.active.some((entry) => entry.taskId === taskId)) return ledger;
  return {
    ...ledger,
    active: [...ledger.active, { taskId, from: progressSlot(progress), since: now }],
  };
}

/**
 * Tasks that cover a slot: stretches already written, plus active tasks that
 * joined at or before it. A slot is only split once it is behind the timer, and
 * a task joining later always starts at a later slot, so the count is final.
 */
function sharersOf(ledger: FocusLedger, slot: number): number {
  let count = 0;
  for (const range of ledger.credited) {
    if (range.from <= slot && slot < range.to) count += 1;
  }
  for (const entry of ledger.active) {
    if (entry.from <= slot) count += 1;
  }
  return count;
}

/** Credit an active task up to `progress` and take it out of the pomodoro. */
export function leaveLedger(
  ledger: FocusLedger,
  taskId: string,
  progress: number,
): { ledger: FocusLedger; credit: LedgerCredit | null } {
  const entry = ledger.active.find((row) => row.taskId === taskId);
  if (!entry) return { ledger, credit: null };
  const to = Math.max(entry.from, progressSlot(progress));
  let credit: LedgerCredit | null = null;
  if (to > entry.from) {
    let share = 0;
    for (let slot = entry.from; slot < to; slot += 1) {
      share += 1 / LEDGER_SLOTS / Math.max(1, sharersOf(ledger, slot));
    }
    credit = {
      taskId,
      since: entry.since,
      credit: (to - entry.from) / LEDGER_SLOTS,
      share,
    };
  }
  return {
    ledger: {
      active: ledger.active.filter((row) => row !== entry),
      credited:
        to > entry.from
          ? [...ledger.credited, { taskId, from: entry.from, to }]
          : ledger.credited,
    },
    credit,
  };
}

/** Remove a task without crediting it (for example, after it was deleted). */
export function dropFromLedger(ledger: FocusLedger, taskId: string): FocusLedger {
  if (!ledger.active.some((entry) => entry.taskId === taskId)) return ledger;
  return { ...ledger, active: ledger.active.filter((entry) => entry.taskId !== taskId) };
}

/** Credit every active task up to `progress`, as when the pomodoro rings. */
export function settleLedger(
  ledger: FocusLedger,
  progress: number,
): { ledger: FocusLedger; credits: LedgerCredit[] } {
  let next = ledger;
  const credits: LedgerCredit[] = [];
  for (const entry of ledger.active) {
    const result = leaveLedger(next, entry.taskId, progress);
    next = result.ledger;
    if (result.credit) credits.push(result.credit);
  }
  return { ledger: next, credits };
}
