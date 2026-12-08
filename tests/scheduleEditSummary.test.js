// Plain-language summary shown after saving a class schedule edit
// (client/src/format.js).

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { formatDayShort, scheduleEditSummary } from '../client/src/format.js';

test('formatDayShort renders a calendar date without a timezone shift', () => {
  assert.equal(formatDayShort('2028-06-13'), 'Tue, Jun 13');
  assert.equal(formatDayShort('2028-01-01'), 'Sat, Jan 1');
  assert.equal(formatDayShort(null), '');
});

test('a clean save just says what moved', () => {
  assert.equal(
    scheduleEditSummary({
      updated: [{ date: '2028-05-02' }, { date: '2028-05-09' }],
      kept_booked: [],
      skipped_conflict: [],
      cancelled: [],
    }),
    'Schedule saved. 2 upcoming classes moved to match.',
  );
  assert.equal(
    scheduleEditSummary({ updated: [], kept_booked: [], skipped_conflict: [], cancelled: [] }),
    'Schedule saved.',
  );
});

test('dates that did not move are listed by name, with the reason', () => {
  assert.equal(
    scheduleEditSummary({
      updated: [{ date: '2028-06-06' }],
      kept_booked: [{ date: '2028-06-13' }, { date: '2028-06-20' }],
      skipped_conflict: [{ date: '2028-07-11', reason: 'resource_busy' }],
      cancelled: [{ date: '2028-08-29' }],
    }),
    'Schedule saved. 1 upcoming class moved to match. ' +
      '1 upcoming class after the new end date cancelled: Tue, Aug 29. ' +
      'Left as they were because people are booked: Tue, Jun 13, Tue, Jun 20. ' +
      "Not moved because the new time isn't free: Tue, Jul 11.",
  );
});
