const id = (value) => String(value?._id || value || '');
const day = (value) => {
  const date = new Date(value);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
};

export const authoritativeField = (incoming, fallback, key, defaultValue) => {
  if (incoming && Object.hasOwn(incoming, key) && incoming[key] !== undefined) return incoming[key];
  if (fallback && Object.hasOwn(fallback, key) && fallback[key] !== undefined) return fallback[key];
  return defaultValue;
};

export const isOutsideCustomSchedule = (cycle, date) => {
  if (cycle?.subscriptionScheduleMode !== 'custom' || !Array.isArray(cycle.subscriptionCustomDays) || !date) return false;
  const days = cycle.subscriptionCustomDays.map(Number).filter(day => Number.isInteger(day) && day >= 0 && day <= 6);
  // Attendance dates are calendar days stored at UTC midnight.
  const weekday = new Date(date).getUTCDay();
  return days.length > 0 && Number.isFinite(weekday) && !days.includes(weekday);
};

export const countAfterMark = (player, next, usage) => {
  if (Number.isFinite(usage?.attendancePresentCount)) return Math.max(0, usage.attendancePresentCount);
  const previous = player?.todayAttendance;
  const start = attendanceCycleStart(player);
  const counts = row => Number(row?.status === 'present' && isAttendanceInCycle(row, player, start));
  return Math.max(0, packageCounter(player).used + counts(next) - counts(previous));
};

// Mirror the server's assignment and current-package counters until the save returns.
export const previewPackageMove = (player, record, cycle, currentCycle) => {
  const attendanceId = id(record);
  const membership = (values, include) => {
    const remaining = (values || []).filter(value => id(value) !== attendanceId);
    return include ? [...remaining, attendanceId] : remaining;
  };
  return {
    ...player,
    attendancePackages: [
      ...(player.attendancePackages || []).filter(item => id(item.attendanceId) !== attendanceId),
      { attendanceId, cycle }
    ],
    currentSubscriptionAttendanceIds: membership(player.currentSubscriptionAttendanceIds, cycle === currentCycle),
    currentSubscriptionExcludedAttendanceIds: membership(player.currentSubscriptionExcludedAttendanceIds, cycle !== currentCycle)
  };
};

export const isAttendanceInCycle = (record, player, cycleStart) => {
  if ((player?.currentSubscriptionExcludedAttendanceIds || []).some((value) => id(value) === id(record._id))) return false;
  if ((player?.currentSubscriptionAttendanceIds || []).some((value) => id(value) === id(record._id))) return true;
  return !cycleStart || day(record.date) >= day(cycleStart);
};

export const attendanceCycleStart = (player) => {
  const values = [
    player?.currentSubscriptionStartedAt,
    player?.startDate
  ].filter(Boolean);
  return values.reduce((latest, value) => {
    const timestamp = new Date(value).getTime();
    if (!Number.isFinite(timestamp)) return latest;
    return !latest || timestamp > new Date(latest).getTime() ? value : latest;
  }, '') || player?.subscriptionId?.startDate || '';
};

export const packageCounter = (player) => {
  const total = Math.max(0, Number(player?.packageClasses || player?.subscriptionId?.totalSessions || 0));
  const count = Number(player?.attendancePresentCount ?? player?.subscriptionId?.usedSessions ?? 0);
  return { total, used: Math.max(0, count) };
};

// A player can attend multiple classes in one day. Pending marks have no ID yet.
export const countAttendanceForCycle = (records, player, cycleStart = attendanceCycleStart(player)) => {
  if (!Array.isArray(records)) return packageCounter(player).used;
  const sessions = new Set();
  for (const record of records) {
    if (record.status !== 'present') continue;
    if (player && record.playerId && id(record.playerId) !== id(player)) continue;
    if (player && !isAttendanceInCycle(record, player, cycleStart)) continue;
    const date = day(record.date);
    if (!Number.isFinite(date)) continue;
    sessions.add(id(record._id) || `pending:${date}:${id(record.groupId)}`);
  }
  return sessions.size;
};

// Historical group membership must not replace the current subscription used by counters.
export const mergeCurrentAttendanceState = (snapshot, current) => {
  const result = { ...snapshot };
  for (const key of ['startDate', 'endDate', 'currentSubscriptionStartedAt',
    'currentSubscriptionAttendanceIds', 'currentSubscriptionExcludedAttendanceIds', 'attendancePackages',
    'packageClasses', 'packageHours', 'packageName', 'subscriptionId',
    'attendancePresentCount', 'status', 'subscriptionNeedsAttention']) {
    if (Object.hasOwn(current, key)) result[key] = current[key];
  }
  return result;
};

export const isAttendanceSubscriptionExpired = (player, now = new Date()) => {
  if (!player || player.status === 'frozen') return false;
  if (player.subscriptionNeedsAttention || player.status === 'expired') return true;
  const end = player.endDate || player.subscriptionId?.endDate;
  if (end && day(end) <= day(now)) return true;
  const { total, used } = packageCounter(player);
  return total > 0 && used >= total;
};

// End Date itself and the following seven calendar days.
export const isMakeupWeek = (player, now = new Date()) => {
  const end = player?.endDate || player?.subscriptionId?.endDate;
  if (!end || player.status === 'frozen' || player.subscriptionNeedsAttention) return false;
  const { total, used } = packageCounter(player);
  if (total > 0 && used >= total) return false;
  const lastDay = new Date(day(end));
  lastDay.setDate(lastDay.getDate() + 7);
  const today = day(now);
  return today >= day(end) && today <= lastDay.getTime();
};

export const isParentSubscriptionRed = (player, cycle = {}, now = new Date()) => {
  const attendanceDue = player?.attendanceDueManual
    ? Number(player.previousDueBalance || 0) - Number(player.dueAdjustment || 0)
    : 0;
  if (attendanceDue > 0) return true;

  const expectedPayment = Math.max(0, Number(
    cycle.expectedPayment
    ?? cycle.payment
    ?? player?.payment
    ?? player?.subscriptionId?.price
    ?? 0
  ));
  const paidAmount = Math.max(0, Number(
    cycle.paidAmount
    ?? player?.currentSubscriptionPaidAmount
    ?? player?.paidTotal
    ?? 0
  ));
  if (expectedPayment > 0 && paidAmount < expectedPayment) return true;

  const end = cycle.endDate || player?.endDate || player?.subscriptionId?.endDate;
  if (end && day(end) <= day(now)) return true;

  const total = Math.max(0, Number(cycle.total ?? player?.packageClasses ?? player?.subscriptionId?.totalSessions ?? 0));
  const used = Math.max(0, Number(cycle.used ?? player?.attendancePresentCount ?? player?.subscriptionId?.usedSessions ?? 0));
  return total > 0 && used >= total;
};

export const getLatestSubscriptionCycleIndex = (cycles = []) => cycles.reduce((latestIndex, cycle, index) => {
  const cycleTime = new Date(cycle?.startDate || 0).getTime();
  const latestTime = latestIndex >= 0 ? new Date(cycles[latestIndex]?.startDate || 0).getTime() : -Infinity;
  if (!Number.isFinite(cycleTime)) return latestIndex;
  return latestIndex < 0 || cycleTime > latestTime ? index : latestIndex;
}, -1);

// A recorded class belongs to its original group, even after a membership change.
export const attachAttendanceRecords = (groups, records) => {
  const playersById = new Map(groups.flatMap((group) => group.players.map((player) => [id(player), player])));
  const recordsByGroup = new Map();
  records.forEach((record) => {
    const groupId = id(record.groupId);
    if (!recordsByGroup.has(groupId)) recordsByGroup.set(groupId, new Map());
    recordsByGroup.get(groupId).set(id(record.playerId), record);
  });
  return groups.map((group) => {
    const marks = recordsByGroup.get(id(group)) || new Map();
    const members = new Map(group.players.map((player) => [id(player), player]));
    marks.forEach((record, playerId) => {
      if (!members.has(playerId) && playersById.has(playerId)) members.set(playerId, playersById.get(playerId));
    });
    const players = [...members.values()].map((player) => ({
      ...player,
      attendanceGroupId: id(group),
      todayAttendance: marks.get(id(player)) || null
    }));
    return { ...group, players, currentCount: players.length,
      markedCount: players.filter((player) => player.todayAttendance).length,
      presentCount: players.filter((player) => player.todayAttendance?.status === 'present').length };
  });
};

export const getUnassignedAttendance = (records, assignedRecords) => {
  const assigned = new Set(assignedRecords.map((record) => id(record)));
  return records.filter((record) => !assigned.has(id(record)));
};
