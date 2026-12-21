const { getCurrentSubscriptionStart } = require('./subscriptionCycle');
const { getAppDateKey } = require('./appDate');

// Keep existing board, payment and reporting counters on the same membership rules.
function syncPackageAssignments(player, previousKey) {
  if (!player.attendancePackages.length) return;
  const start = getCurrentSubscriptionStart(player);
  const current = start && getAppDateKey(start);
  const included = new Set(player.currentSubscriptionAttendanceIds.map(String));
  const excluded = new Set(player.currentSubscriptionExcludedAttendanceIds.map(String));
  for (const item of player.attendancePackages) {
    if (previousKey && current && item.cycle === previousKey) item.cycle = current;
    const id = String(item.attendanceId);
    included.delete(id);
    excluded.delete(id);
    (item.cycle === current ? included : excluded).add(id);
  }
  player.currentSubscriptionAttendanceIds = [...included];
  player.currentSubscriptionExcludedAttendanceIds = [...excluded];
}

module.exports = { syncPackageAssignments };
