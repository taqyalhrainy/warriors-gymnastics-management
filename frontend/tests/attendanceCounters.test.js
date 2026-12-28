import test from 'node:test';
import assert from 'node:assert/strict';
import { isMakeupWeek, isOutsideCustomSchedule, countAfterMark, previewPackageMove, attendanceCycleStart, authoritativeField, countAttendanceForCycle, packageCounter, mergeCurrentAttendanceState, isAttendanceSubscriptionExpired, isParentSubscriptionRed, getLatestSubscriptionCycleIndex } from '../src/utils/attendanceRecords.js';

test('Makeup Week disappears on the last visit and returns on correction within the window', () => {
  const now = new Date(2026, 11, 21);
  const card = { endDate: new Date(2026, 11, 20), packageClasses: 8, attendancePresentCount: 7 };
  assert.equal(isMakeupWeek(card, now), true);
  const mark = { status: 'present', date: now };
  const full = { ...card, todayAttendance: mark, attendancePresentCount: countAfterMark(card, mark) };
  assert.equal(full.attendancePresentCount, 8);
  assert.equal(isMakeupWeek(full, card.endDate), false);
  assert.equal(isMakeupWeek(full, now), false);
  assert.equal(isAttendanceSubscriptionExpired(full, now), true);
  assert.equal(isMakeupWeek({ ...full, attendancePresentCount: 9 }, now), false);
  assert.equal(isMakeupWeek({ ...full, attendancePresentCount: countAfterMark(full, null) }, now), true);
  assert.equal(isMakeupWeek({ subscriptionId: { endDate: card.endDate, totalSessions: 12, usedSessions: 12 } }, now), false);
});

test('Makeup Week includes End Date and the next seven days without extending membership', () => {
  const card = { endDate: new Date(2026, 11, 30), packageClasses: 8, attendancePresentCount: 7 };
  assert.equal(isMakeupWeek(card, card.endDate), true);
  assert.equal(isMakeupWeek(card, new Date(2027, 0, 7)), false);
  for (let offset = 0; offset <= 8; offset++) {
    const now = new Date(2026, 11, 30 + offset, 23, 59);
    assert.equal(isAttendanceSubscriptionExpired(card, now), true);
    assert.equal(isMakeupWeek(card, now), offset <= 7);
  }
  const first = new Date(2026, 11, 31);
  assert.equal(isMakeupWeek({ subscriptionId: { endDate: card.endDate } }, first), true);
  assert.equal(isMakeupWeek({ ...card, status: 'frozen' }, first), false);
  assert.equal(isMakeupWeek({ ...card, subscriptionNeedsAttention: true }, first), false);
  assert.equal(isMakeupWeek({ status: 'expired' }, first), false);
  assert.equal(isMakeupWeek({ ...card, attendancePresentCount: 8 }, new Date(2026, 11, 29)), false);
});

const player = { _id: 'a', status: 'active', startDate: '2026-08-01', currentSubscriptionStartedAt: '2026-09-20',
  endDate: '2026-10-20', packageClasses: 8,
  subscriptionId: { startDate: '2026-08-01', endDate: '2026-08-31', totalSessions: 12, usedSessions: 8 } };
const records = [1, 2, 3, 4, 5, 20, 21, 22].map((date) => ({
  _id: `r${date}`, playerId: 'a', status: 'present', date: `2026-09-${String(date).padStart(2, '0')}`
}));

test('opening or refreshing a renewed player stays 3/8 and does not revive old expiry', () => {
  const attendancePresentCount = countAttendanceForCycle(records, player);
  assert.equal(attendanceCycleStart(player), '2026-09-20');
  assert.equal(attendancePresentCount, 3);
  const current = { ...player, attendancePresentCount };
  assert.deepEqual(packageCounter(current), { used: 3, total: 8 });
  assert.equal(isAttendanceSubscriptionExpired(current, new Date('2026-09-29T12:00:00Z')), false);
  assert.equal(countAttendanceForCycle(records, current), 3);
});

test('historical group views retain current cycle fields and cannot restore the previous counter', () => {
  const snapshot = { ...player, groupIds: ['old'], currentSubscriptionStartedAt: '2026-08-01', attendancePresentCount: 8, status: 'expired' };
  const current = { ...player, groupIds: ['new'], attendancePresentCount: 3 };
  const historical = mergeCurrentAttendanceState(snapshot, current);
  assert.equal(countAttendanceForCycle(records, historical), 3);
  assert.deepEqual(historical.groupIds, ['old']);
  assert.equal(isAttendanceSubscriptionExpired(historical, new Date('2026-09-29')), false);
});

test('counts are per player and unique attendance record, with explicit inclusion and exclusion', () => {
  const changed = { ...player, currentSubscriptionAttendanceIds: ['r1'], currentSubscriptionExcludedAttendanceIds: ['r20'] };
  const mixed = [...records, { ...records[6], _id: 'second-class', groupId: 'second' },
    { ...records[0], _id: 'other', playerId: 'b', date: '2026-09-23' }];
  assert.equal(countAttendanceForCycle(mixed, changed), 4);
  assert.equal(countAttendanceForCycle(mixed, { ...changed, _id: 'b', currentSubscriptionAttendanceIds: [] }), 1);
  assert.equal(countAttendanceForCycle(records, { _id: 'a', packageClasses: 8 }), 8);
  assert.equal(countAttendanceForCycle([], player), 0);
});

test('genuine exhausted, expired and frozen subscriptions keep their intended badges', () => {
  const now = new Date('2026-09-29');
  assert.equal(isAttendanceSubscriptionExpired({ ...player, attendancePresentCount: 8 }, now), true);
  assert.equal(isAttendanceSubscriptionExpired({ ...player, endDate: '2026-09-28', attendancePresentCount: 3 }, now), true);
  assert.equal(isAttendanceSubscriptionExpired({ ...player, status: 'frozen', attendancePresentCount: 8 }, now), false);
});

test('current parent package is red when unpaid, due, ended, or exhausted', () => {
  const now = new Date('2026-09-29T12:00:00Z');
  const active = { ...player, payment: 100, currentSubscriptionPaidAmount: 100,
    endDate: '2026-10-20', attendancePresentCount: 3, attendanceDueManual: true };
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 1 }, {}, now), true);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: -100 }, {}, now), false);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 0, currentSubscriptionPaidAmount: 0 }, {}, now), true);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 0, currentSubscriptionPaidAmount: 99 }, {}, now), true);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 0 }, { endDate: '2026-09-28', used: 3, total: 8 }, now), true);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 0 }, { endDate: '2026-10-20', used: 8, total: 8 }, now), true);
  assert.equal(isParentSubscriptionRed({ ...active, previousDueBalance: 0 }, { endDate: '2026-10-20', used: 3, total: 8 }, now), false);
});

test('only the latest subscription cycle can receive a red or green current color', () => {
  const cycles = [
    { key: 'middle', startDate: '2026-09-01' },
    { key: 'old', startDate: '2026-08-01' },
    { key: 'latest', startDate: '2026-10-01' }
  ];
  assert.equal(getLatestSubscriptionCycleIndex(cycles), 2);
  assert.equal(getLatestSubscriptionCycleIndex([]), -1);
});

test('an explicit empty server value clears stale attendance and subscription data', () => {
  const stale = { todayAttendance: { status: 'present' }, subscriptionId: { status: 'expired' }, endDate: '2026-09-20', paymentRemainingAmount: 70 };
  const fresh = { todayAttendance: null, subscriptionId: null, endDate: null, paymentRemainingAmount: 0 };
  for (const key of Object.keys(fresh)) {
    assert.equal(authoritativeField(fresh, stale, key), fresh[key]);
  }
  assert.equal(authoritativeField({}, stale, 'todayAttendance'), stale.todayAttendance);
});

test('moving a class previews membership and counts without mutating rollback data', () => {
  const player = { _id: 'p', currentSubscriptionAttendanceIds: ['other'] };
  const record = { _id: 'r', playerId: 'p', date: '2026-12-15', status: 'present' };
  const current = '2026-12-01';
  const past = previewPackageMove(player, record, '2026-11-01', current);
  assert.equal(countAttendanceForCycle([record], past, current), 0);
  assert.equal(countAttendanceForCycle([record], player, current), 1);
  const returned = previewPackageMove(past, record, current, current);
  assert.deepEqual(returned.attendancePackages, [{ attendanceId: 'r', cycle: current }]);
  assert.deepEqual(returned.currentSubscriptionAttendanceIds, ['other', 'r']);
  assert.equal(countAttendanceForCycle([record], returned, current), 1);
  assert.equal(countAttendanceForCycle([{ ...record, status: 'absent' }], returned, current), 0);
});

test('12 classes over 11 days count as 12 on the card and in the package, including after a transfer', () => {
  const child = { _id: 'a', startDate: '2026-11-24', packageClasses: 12 };
  const rows = Array.from({ length: 11 }, (_, index) => ({
    _id: String(index), playerId: 'a', groupId: 'g1', status: 'present',
    date: new Date(Date.UTC(2026, 10, 24 + index)).toISOString()
  }));
  rows.push({ ...rows[0], _id: 'absent', status: 'absent', date: '2026-12-21' });
  const verify = (state, used) => {
    const count = countAttendanceForCycle(rows, state);
    assert.deepEqual(packageCounter({ ...state, attendancePresentCount: count }), { used, total: 12 });
    assert.equal(countAttendanceForCycle([...rows, rows[0]], state), used);
  };
  verify(child, 11);
  const extra = { ...rows[0], _id: 'extra', groupId: 'g2' };
  rows.push(extra);
  verify(child, 12);
  rows.push({ ...extra, _id: 'over', date: '2026-12-22' });
  verify(child, 13);
  rows.pop();
  const moved = previewPackageMove(child, extra, '2026-10-01', child.startDate);
  verify(moved, 11);
  verify(previewPackageMove(moved, extra, child.startDate, child.startDate), 12);
});

test('custom days flag Monday only when outside the schedule for that cycle', () => {
  const cycle = { subscriptionScheduleMode: 'custom', subscriptionCustomDays: [6, 3, 4] };
  assert.equal(isOutsideCustomSchedule(cycle, '2026-12-21T00:00:00Z'), true);
  for (const date of ['2026-12-19', '2026-12-23', '2026-12-24']) {
    assert.equal(isOutsideCustomSchedule(cycle, date), false);
  }
  assert.equal(isOutsideCustomSchedule({ ...cycle, subscriptionScheduleMode: 'auto' }, '2026-12-21'), false);
  assert.equal(isOutsideCustomSchedule({ ...cycle, subscriptionCustomDays: [1] }, '2026-12-21'), false);
});

test('card updates immediately, handles corrections and honours saved totals', () => {
  const card = { ...player, attendancePresentCount: 7 };
  const present = records.at(-1);
  const absent = { ...present, status: 'absent' };
  const marked = { ...card, todayAttendance: present, attendancePresentCount: 8 };
  assert.equal(countAfterMark(card, present), 8);
  assert.equal(countAfterMark(marked, present), 8);
  assert.equal(countAfterMark(marked, absent), 7);
  assert.equal(countAfterMark(marked, null), 7);
  assert.equal(countAfterMark({ ...card, todayAttendance: absent }, present), 8);
  assert.equal(countAfterMark({ ...card, attendancePresentCount: 8 }, present), 9);
  assert.equal(countAfterMark(marked, present, { attendancePresentCount: 0 }), 0);
  assert.equal(countAfterMark(card, records[0]), 7);
  assert.equal(countAfterMark({ ...card, currentSubscriptionExcludedAttendanceIds: [present._id] }, present), 7);
});
