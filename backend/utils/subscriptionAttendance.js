const Attendance = require('../models/Attendance');
const Subscription = require('../models/Subscription');
const { getAppDateKey, getAppDateOnly } = require('./appDate');
const { getCurrentSubscriptionStart } = require('./subscriptionCycle');

const synchronizeSubscriptionAttendanceUsage = async (player, today = new Date()) => {
  if (!player?._id) return;
  const subscription = player.subscriptionId
    ? await Subscription.findOne({ _id: player.subscriptionId?._id || player.subscriptionId, playerId: player._id })
    : await Subscription.findOne({ playerId: player._id });
  const cycleStart = getCurrentSubscriptionStart(player, subscription?.startDate);
  const normalizedCycleStart = cycleStart && !Number.isNaN(cycleStart.getTime()) ? getAppDateOnly(cycleStart) : null;

  const explicitlyCountedIds = new Set((player.currentSubscriptionAttendanceIds || []).map(String));
  const explicitlyExcludedIds = new Set((player.currentSubscriptionExcludedAttendanceIds || []).map(String));
  const presentRecords = await Attendance.find({
    playerId: player._id,
    status: 'present'
  }).select('_id date').lean();
  const countedIds = new Set();
  let latestAttendanceDate = null;

  presentRecords.forEach((record) => {
    if (explicitlyExcludedIds.has(String(record._id))) return;

    const recordDate = getAppDateOnly(record.date);
    const isInCurrentCycle = !normalizedCycleStart
      || recordDate >= normalizedCycleStart
      || explicitlyCountedIds.has(String(record._id));
    if (!isInCurrentCycle) return;

    countedIds.add(String(record._id));
    if (!latestAttendanceDate || recordDate > latestAttendanceDate) {
      latestAttendanceDate = recordDate;
    }
  });

  const attendancePresentCount = countedIds.size;
  if (!subscription || subscription.type !== 'sessions') {
    return { attendancePresentCount };
  }

  const totalSessions = Math.max(0, Number(subscription.totalSessions || 0));
  // Only the remaining balance is bounded. Extra visits still count.
  subscription.usedSessions = attendancePresentCount;
  subscription.remainingSessions = totalSessions
    ? Math.max(0, totalSessions - subscription.usedSessions)
    : Math.max(0, Number(subscription.remainingSessions || 0));
  subscription.lastAttendanceDate = latestAttendanceDate || undefined;

  if ((subscription.endDate && getAppDateKey(subscription.endDate) <= getAppDateKey(today)) || (totalSessions > 0 && subscription.remainingSessions === 0)) {
    subscription.status = 'expired';
  } else if (totalSessions > 0 && subscription.remainingSessions <= 2) {
    subscription.status = 'almost_expired';
  } else {
    subscription.status = 'active';
  }
  await subscription.save();
  return {
    attendancePresentCount,
    usedSessions: subscription.usedSessions,
    remainingSessions: subscription.remainingSessions
  };
};

module.exports = { synchronizeSubscriptionAttendanceUsage };
