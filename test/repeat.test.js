import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyMutation,
  describeMutations,
  emptyState,
  mutation,
  normaliseTask,
  ValidationError,
} from '../js/store.js';
import { isRepeat, nextDue, onLattice, repeatLabel, slotOf } from '../js/repeat.js';
import { parseCapture, toTask, weekdayOf } from '../js/parse.js';
import { localAt, seedTask } from './helpers.js';

// Tuesdays in December 2026: 1, 8, 15, 22, 29, then 5 Jan.
const TUE = '2026-12-01';
const DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayName = (iso) => DOW[weekdayOf(iso)];

/** A weekly Tuesday lab meeting, pinned to its first Tuesday. */
const meeting = (over = {}) =>
  seedTask({
    id: 'mtg',
    title: 'Lab meeting',
    type: 'meeting',
    due: TUE,
    repeat: { every: 1, unit: 'week', slot: TUE },
    ...over,
  });

const withTasks = (...tasks) => ({ ...emptyState(TUE), tasks });
const open = (state) => state.tasks.filter((t) => !t.done);
const apply = (state, m) => applyMutation(state, m).state;

// ------------------------------------------------- moving one occurrence

test('moving one occurrence does not move the series', () => {
  // The bug: one week the meeting is on Thursday, and from then on every
  // occurrence was on Thursday.
  let s = withTasks(meeting());
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-03' }, localAt(2026, 12, 1)));
  s = apply(s, mutation('complete', 'mtg', null, localAt(2026, 12, 3)));

  const [next] = open(s);
  assert.equal(next.due, '2026-12-08');
  assert.equal(dayName(next.due), 'Tue', 'back on Tuesday');
});

test('the series stays on its day across many weeks of moves and completions', () => {
  let s = withTasks(meeting());
  const moves = { 0: '2026-12-03', 2: '2026-12-14' }; // Thu one week, Mon another
  for (let week = 0; week < 5; week += 1) {
    let [current] = open(s);
    if (moves[week]) {
      s = apply(s, mutation('reschedule', current.id, { due: moves[week] }, localAt(2026, 12, 1)));
      [current] = open(s);
    }
    const [y, m, d] = current.due.split('-').map(Number);
    s = apply(s, mutation('complete', current.id, null, localAt(y, m, d, 17)));
  }
  const [after] = open(s);
  assert.equal(after.due, '2027-01-05');
  assert.equal(dayName(after.due), 'Tue');
  // Every slot the series ever created was a Tuesday.
  for (const t of s.tasks) assert.equal(dayName(t.repeat.slot), 'Tue', t.id);
});

test('a moved occurrence keeps its own slot', () => {
  let s = withTasks(meeting());
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-03' }));
  const [moved] = open(s);
  assert.equal(moved.due, '2026-12-03');
  assert.equal(moved.repeat.slot, TUE, 'the move changed due, not slot');
});

test('a move earlier in the week does not produce a duplicate for that week', () => {
  // Monday instead of Tuesday, done Monday. The next must be next Tuesday — not
  // the Tuesday of the same week, which this occurrence already stood for.
  let s = withTasks(meeting({ due: '2026-12-08', repeat: { every: 1, unit: 'week', slot: '2026-12-08' } }));
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-07' }));
  s = apply(s, mutation('complete', 'mtg', null, localAt(2026, 12, 7)));
  assert.deepEqual(open(s).map((t) => t.due), ['2026-12-15']);
});

// ------------------------------------------------------------- skipping

test('skipping advances to the next occurrence and marks nothing done', () => {
  let s = withTasks(meeting({ due: '2026-12-08', repeat: { every: 1, unit: 'week', slot: '2026-12-08' } }));
  s = apply(s, mutation('skip', 'mtg', { on: '2026-12-08', title: 'Lab meeting' }));

  assert.equal(s.tasks.length, 1, 'the skipped occurrence is replaced, not kept');
  assert.equal(s.tasks.some((t) => t.done), false, 'no false record of work done');
  assert.equal(s.tasks[0].due, '2026-12-15');
  assert.equal(s.tasks[0].repeat.slot, '2026-12-15');
});

test('skipping an upcoming occurrence jumps to the one after it', () => {
  // Today is Wednesday the 23rd; next Tuesday's meeting is off.
  let s = withTasks(meeting({ due: '2026-12-29', repeat: { every: 1, unit: 'week', slot: '2026-12-29' } }));
  s = apply(s, mutation('skip', 'mtg', { on: '2026-12-23' }));
  assert.equal(s.tasks[0].due, '2027-01-05');
});

test('skipping an overdue occurrence lands on the next one still to come', () => {
  // Skipping last week's should not create this week's-already-past one.
  let s = withTasks(meeting({ due: '2026-12-15', repeat: { every: 1, unit: 'week', slot: '2026-12-15' } }));
  s = apply(s, mutation('skip', 'mtg', { on: '2026-12-23' }));
  assert.equal(s.tasks[0].due, '2026-12-29');
});

test('skipping an occurrence that was moved still returns to the series day', () => {
  let s = withTasks(meeting({ due: '2026-12-08', repeat: { every: 1, unit: 'week', slot: '2026-12-08' } }));
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-10' }));
  s = apply(s, mutation('skip', 'mtg', { on: '2026-12-08' }));
  assert.equal(s.tasks[0].due, '2026-12-15');
  assert.equal(dayName(s.tasks[0].due), 'Tue');
});

test('every-2-weeks skips by two weeks', () => {
  let s = withTasks(meeting({ repeat: { every: 2, unit: 'week', slot: TUE } }));
  s = apply(s, mutation('skip', 'mtg', { on: TUE }));
  assert.equal(s.tasks[0].due, '2026-12-15');
});

test('replaying a skip does not skip twice or duplicate', () => {
  const skip = mutation('skip', 'mtg', { on: TUE });
  let s = withTasks(meeting());
  s = apply(s, skip);
  const result = applyMutation(s, skip);
  assert.equal(result.skipped, 'task-missing', 'the skipped occurrence is already gone');
  assert.deepEqual(result.state.tasks.map((t) => t.due), ['2026-12-08']);
});

test('the skip day travels in the payload, so replay is timezone-proof', () => {
  // ts is late on the 1st in California, which is already the 2nd in UTC. The
  // payload's date wins either way, so every device lands on the same next one.
  const skip = mutation('skip', 'mtg', { on: TUE }, '2026-12-02T07:30:00Z');
  const s = apply(withTasks(meeting()), skip);
  assert.equal(s.tasks[0].id, 'mtg~2026-12-08');
});

test('skip is refused for a task that does not repeat', () => {
  const plain = seedTask({ id: 'p', due: TUE });
  const result = applyMutation(withTasks(plain), mutation('skip', 'p', { on: TUE }));
  assert.equal(result.skipped, 'not-repeating');
  assert.deepEqual(result.state.tasks, [plain], 'left exactly as it was');
});

test('a skip date that is not a date is refused', () => {
  assert.throws(() => mutation('skip', 'mtg', { on: 'next tuesday' }), ValidationError);
});

test('undoing a skip restores exactly what was there', () => {
  // main.js undoes a skip as: delete the new occurrence, add the old one back.
  const original = withTasks(meeting());
  let s = apply(original, mutation('skip', 'mtg', { on: TUE }));
  const [next] = s.tasks;
  s = apply(s, mutation('delete', next.id));
  s = apply(s, mutation('add', 'mtg', meeting()));
  assert.deepEqual(s.tasks, original.tasks);
});

test('a skip commit message names the task, not an id', () => {
  const s = withTasks(meeting());
  const after = apply(s, mutation('skip', 'mtg', { on: TUE, title: 'Lab meeting' }));
  assert.equal(
    describeMutations([mutation('skip', 'mtg', { on: TUE, title: 'Lab meeting' })], after),
    'skip: Lab meeting',
  );
});

// --------------------------------------------- moving the whole series

test('moving the whole series is an explicit re-anchor', () => {
  // "The meeting is on Thursdays now": set the slot, and every later one follows.
  let s = withTasks(meeting());
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-03' }));
  s = apply(s, mutation('edit', 'mtg', { repeat: { every: 1, unit: 'week', slot: '2026-12-03' } }));
  s = apply(s, mutation('complete', 'mtg', null, localAt(2026, 12, 3)));
  assert.deepEqual(open(s).map((t) => [t.due, dayName(t.due)]), [['2026-12-10', 'Thu']]);
});

test('changing the rule keeps the series anchored where it was', () => {
  // This week's occurrence was moved to Thursday; switching weekly → every 2
  // weeks must not quietly re-anchor the series to Thursday.
  let s = withTasks(meeting());
  s = apply(s, mutation('reschedule', 'mtg', { due: '2026-12-03' }));
  s = apply(s, mutation('edit', 'mtg', { repeat: { every: 2, unit: 'week' } }));
  assert.equal(s.tasks[0].repeat.slot, TUE);
  assert.equal(s.tasks[0].repeat.every, 2);
});

test('turning repeat on anchors the series to the task\'s date', () => {
  let s = withTasks(seedTask({ id: 'x', due: '2026-12-09' }));
  s = apply(s, mutation('edit', 'x', { repeat: { every: 1, unit: 'week' } }));
  assert.deepEqual(s.tasks[0].repeat, { every: 1, unit: 'week', slot: '2026-12-09' });
});

// ------------------------------------------------------ older data

test('older data with no slot behaves exactly as before', () => {
  const legacy = seedTask({ id: 'old', due: TUE, repeat: { every: 1, unit: 'week' } });
  assert.equal(slotOf(legacy), TUE, 'falls back to due');
  assert.equal(nextDue(legacy, '2026-12-03'), '2026-12-08');

  // ...and the occurrence it creates carries a slot from then on.
  const s = apply(withTasks(legacy), mutation('complete', 'old', null, localAt(2026, 12, 3)));
  assert.equal(open(s)[0].repeat.slot, '2026-12-08');
});

// ------------------------------------------------------ validation

test('a slot survives normalisation, and a bad one is refused', () => {
  const task = normaliseTask(meeting());
  assert.equal(task.repeat.slot, TUE, 'not stripped');
  assert.equal(isRepeat({ every: 1, unit: 'week', slot: '2026-02-30' }), false);
  assert.equal(isRepeat({ every: 1, unit: 'week', slot: 'tuesday' }), false);
  assert.equal(isRepeat({ every: 1, unit: 'week' }), true, 'slot stays optional');
});

// ------------------------------------------------------------ labels

test('weekly labels name the day, so a drift is visible at a glance', () => {
  assert.equal(repeatLabel({ every: 1, unit: 'week', slot: TUE }), 'weekly on Tue');
  assert.equal(repeatLabel({ every: 2, unit: 'week', slot: TUE }), 'every 2 weeks on Tue');
  assert.equal(repeatLabel({ every: 1, unit: 'week' }, '2026-12-03'), 'weekly on Thu');
  assert.equal(repeatLabel({ every: 1, unit: 'day', slot: TUE }), 'daily', 'no weekday for daily');
  assert.equal(repeatLabel({ every: 1, unit: 'week' }), 'weekly', 'no anchor, no weekday');
});

test('onLattice knows which days belong to the series', () => {
  const m = meeting();
  assert.equal(onLattice(m, '2026-12-08'), true);
  assert.equal(onLattice(m, '2026-11-24'), true, 'earlier days count too');
  assert.equal(onLattice(m, '2026-12-03'), false);
  const biweekly = meeting({ repeat: { every: 2, unit: 'week', slot: TUE } });
  assert.equal(onLattice(biweekly, '2026-12-08'), false);
  assert.equal(onLattice(biweekly, '2026-12-15'), true);
});

// ----------------------------------------------------------- capture

test('a captured series is anchored from the moment it is made', () => {
  // Without this, moving the first occurrence before ever completing it would
  // re-anchor the whole series.
  const parsed = parseCapture('lab meeting every tuesday', { today: '2026-12-23' });
  const task = toTask(parsed, { id: 'c1' });
  assert.equal(dayName(task.due), 'Tue');
  assert.equal(task.repeat.slot, task.due);
});
