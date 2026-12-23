/**
 * Repeating tasks. Pure and DOM-free.
 *
 * A repeating task is an ordinary task with a `repeat` rule. Only **one**
 * occurrence exists at a time: completing it creates the next. Projecting every
 * future occurrence into `data.json` would bloat the file and turn "stop
 * repeating" into a mass delete.
 *
 * Every occurrence carries a **slot**: the date it belongs to in the series.
 * The rhythm is the slot lattice (slot, slot + step, slot + 2·step, …) and is
 * independent of the occurrence's `due`. That separation is the whole point:
 *
 *  - Moving one occurrence (the meeting is on Thursday this week) changes its
 *    `due` but not its `slot`, so the next one is back on Tuesday. Before slots,
 *    the next occurrence was stepped from `due`, so a single move silently turned
 *    a Tuesday series into a Thursday series for good.
 *  - Moving the whole series is an explicit act: set the slot to the new day.
 *  - Skipping an occurrence advances to the next slot without recording anything
 *    as done.
 *
 * A weekly Monday task ticked off on Wednesday comes back on Monday. Occurrences
 * missed entirely are skipped rather than stacked up as overdue.
 *
 * Older data has no slot; it falls back to `due`, which is the old behaviour, and
 * every occurrence created from then on carries one.
 *
 * @module repeat
 */

import { addDays, daysBetween, weekdayOf } from './parse.js';

/** @typedef {{every: number, unit: 'day'|'week', slot?: string}} Repeat */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar date in ISO form. Local copy: store.js imports this module. */
function isIsoDay(value) {
  if (typeof value !== 'string' || !ISO_DATE.test(value)) return false;
  const [y, m, d] = value.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** @type {readonly ['day','week']} */
export const REPEAT_UNITS = /** @type {const} */ (['day', 'week']);

/** The choices the editor offers, in order. `null` means no repeat. */
export const REPEAT_CHOICES = /** @type {const} */ ([
  { label: 'Does not repeat', value: null },
  { label: 'Every day', value: { every: 1, unit: 'day' } },
  { label: 'Every week', value: { every: 1, unit: 'week' } },
  { label: 'Every 2 weeks', value: { every: 2, unit: 'week' } },
  { label: 'Every 3 weeks', value: { every: 3, unit: 'week' } },
  { label: 'Every 4 weeks', value: { every: 4, unit: 'week' } },
]);

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isRepeat(value) {
  if (!value || typeof value !== 'object') return false;
  const r = /** @type {any} */ (value);
  return (
    Number.isInteger(r.every) &&
    r.every >= 1 &&
    r.every <= 52 &&
    REPEAT_UNITS.includes(r.unit) &&
    (r.slot === undefined || r.slot === null || isIsoDay(r.slot))
  );
}

/**
 * Same *rule* — every and unit. Deliberately ignores `slot`, which identifies an
 * occurrence, not the rule; comparing it would make every occurrence look like a
 * rule change.
 * @param {Repeat|null|undefined} a @param {Repeat|null|undefined} b
 */
export function sameRepeat(a, b) {
  if (!a || !b) return !a && !b;
  return a.every === b.every && a.unit === b.unit;
}

/** @param {Repeat} repeat */
function stepDays(repeat) {
  return repeat.unit === 'week' ? repeat.every * 7 : repeat.every;
}

/**
 * The day a series is anchored to: its slot, or for older data its due date.
 * @param {{due?: string|null, repeat?: Repeat|null}} task
 * @returns {string|null}
 */
export function slotOf(task) {
  return task.repeat?.slot ?? task.due ?? null;
}

/**
 * "weekly on Tue", "every 2 weeks on Tue", "daily".
 *
 * Naming the weekday makes the series' anchor visible, so a drift is noticeable
 * at a glance instead of discovered three weeks later.
 *
 * @param {Repeat|null|undefined} repeat
 * @param {string|null} [anchor] Falls back to `repeat.slot`.
 * @returns {string}
 */
export function repeatLabel(repeat, anchor = null) {
  if (!isRepeat(repeat)) return '';
  const { every, unit, slot } = /** @type {Repeat} */ (repeat);
  const base = every === 1 ? (unit === 'week' ? 'weekly' : 'daily') : `every ${every} ${unit}s`;
  const day = anchor ?? slot ?? null;
  return unit === 'week' && day && isIsoDay(day) ? `${base} on ${WEEKDAY_NAMES[weekdayOf(day)]}` : base;
}

/**
 * Is `date` one of the series' own days? Used to decide whether moving an
 * occurrence is worth offering "move the whole series" for.
 * @param {{due?: string|null, repeat?: Repeat|null}} task
 * @param {string} date
 */
export function onLattice(task, date) {
  if (!isRepeat(task.repeat)) return false;
  const anchor = slotOf(task);
  if (!anchor) return false;
  const step = stepDays(/** @type {Repeat} */ (task.repeat));
  return ((daysBetween(anchor, date) % step) + step) % step === 0;
}

/**
 * The slot of the next occurrence.
 *
 * The first day on the series' lattice that is after both this occurrence's own
 * slot and `doneOn`. Stepping from the slot rather than from `due` is what stops
 * a one-off move from dragging the rest of the series along with it.
 *
 * With neither a slot nor a due date, counts from the day it was finished.
 *
 * @param {{due?: string|null, repeat?: Repeat|null}} task
 * @param {string} doneOn ISO date the occurrence was finished or skipped (local).
 * @returns {string|null}
 */
export function nextDue(task, doneOn) {
  if (!isRepeat(task.repeat)) return null;
  const step = stepDays(/** @type {Repeat} */ (task.repeat));
  const from = slotOf(task) ?? doneOn;
  // Always at least one step past this occurrence's own slot, and past doneOn.
  // Missed occurrences are jumped in one go rather than looped over.
  const k = Math.max(1, Math.floor(daysBetween(from, doneOn) / step) + 1);
  return addDays(from, k * step);
}

/**
 * A stable id for an occurrence, so completing (or replaying the completion of)
 * the same occurrence twice cannot create two copies of the next one.
 *
 * @param {string} id Id of any occurrence in the series.
 * @param {string} due Due date of the occurrence wanted.
 */
export function occurrenceId(id, due) {
  return `${id.replace(/~\d{4}-\d{2}-\d{2}$/, '')}~${due}`;
}

/**
 * The task that follows `task` once it is finished on `doneOn`, or null.
 *
 * @param {object} task
 * @param {string} doneOn
 * @param {string} now ISO timestamp for createdAt.
 * @returns {object|null}
 */
export function nextOccurrence(task, doneOn, now) {
  const due = nextDue(task, doneOn);
  if (!due) return null;
  return {
    ...task,
    id: occurrenceId(task.id, due),
    due,
    // The new occurrence starts on its own slot. Its `due` may be moved later;
    // its slot never is, except by an explicit "move the whole series".
    repeat: { ...task.repeat, slot: due },
    done: false,
    completedAt: null,
    createdAt: now,
    source: task.source,
  };
}
