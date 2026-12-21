const Player = require('../models/Player');
const Payment = require('../models/Payment');
const Parent = require('../models/Parent');
const TrainingGroup = require('../models/TrainingGroup');
const WaitingListEntry = require('../models/WaitingListEntry');
const Coach = require('../models/Coach');
const CoachAttendance = require('../models/CoachAttendance');
const HistoryEntry = require('../models/HistoryEntry');
const { validateObjectId } = require('../middleware/validate');
const { createAuditLog } = require('../utils/audit');
const { encrypt } = require('../utils/encryption');
const { clearDashboardReportCache } = require('./reportController');
const { reconcileLinkedSubscriptions } = require('./playerController');
const {
  restoreStateAt,
  getHistoryAvailableSince,
  snapshotPlayerDocument,
  snapshotPaymentDocument,
  snapshotWaitingListDocument,
  createHistoryEntry
} = require('../utils/history');
const { loadCurrentPlayerSnapshots, loadCurrentPaymentSnapshots, loadCurrentWaitingListSnapshots,
  loadCurrentCoachSnapshots, diffChangedFields } = require('../utils/history');

const snapshotLoaders = { player: loadCurrentPlayerSnapshots, payment: loadCurrentPaymentSnapshots,
  waitingList: loadCurrentWaitingListSnapshots, coach: loadCurrentCoachSnapshots };

const restoreWithHistory = async (entityType, restore, req) => {
  const before = new Map((await snapshotLoaders[entityType]()).map((row) => [String(row._id), row]));
  const result = await restore();
  const after = new Map((await snapshotLoaders[entityType]()).map((row) => [String(row._id), row]));
  const entries = [];
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const oldRow = before.get(id) || null;
    const newRow = after.get(id) || null;
    const changedFields = diffChangedFields(oldRow, newRow);
    if (!changedFields.length) continue;
    entries.push({ entityType, entityId: id, action: !oldRow ? 'create' : !newRow ? 'delete' : 'update',
      before: oldRow, after: newRow, changedFields, changedBy: req.user._id, source: 'snapshot-restore' });
  }
  if (entries.length) await HistoryEntry.insertMany(entries);
  return result;
};

const snapshotRestoreJobs = new Map();
const RESTORE_SCOPES = ['players', 'payments', 'waitingList', 'coaches'];
const RESTORE_SCOPE_ENTITY_TYPES = {
  players: 'player',
  payments: 'payment',
  waitingList: 'waitingList',
  coaches: 'coach'
};

const asObjectId = (value) => (validateObjectId(value) ? value : undefined);
const asDate = (value) => {
  if (!value) return undefined;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
};

const buildPlayerRestorePayload = (snapshot) => ({
  fullName: snapshot.fullName || '',
  dateOfBirth: asDate(snapshot.dateOfBirth) || null,
  parentId: asObjectId(snapshot.parentId),
  parentPhoneEncrypted: snapshot.parentPhone ? encrypt(snapshot.parentPhone) : ' ',
  programId: asObjectId(snapshot.programId) || null,
  groupId: asObjectId(snapshot.groupId || snapshot.groupIds?.[0]?._id) || null,
  groupIds: Array.isArray(snapshot.groupIds)
    ? snapshot.groupIds.map((group) => asObjectId(group._id)).filter(Boolean)
    : [asObjectId(snapshot.groupId)].filter(Boolean),
  coachId: asObjectId(snapshot.coachId) || null,
  subscriptionId: asObjectId(snapshot.subscriptionId) || null,
  level: snapshot.level || '',
  skillLevels: {
    beam: snapshot.skillLevels?.beam || '',
    vault: snapshot.skillLevels?.vault || '',
    floor: snapshot.skillLevels?.floor || '',
    bars: snapshot.skillLevels?.bars || ''
  },
  startDate: asDate(snapshot.startDate) || null,
  endDate: asDate(snapshot.endDate) || null,
  currentSubscriptionStartedAt: asDate(snapshot.currentSubscriptionStartedAt) || null,
  currentSubscriptionCreatedAt: asDate(snapshot.currentSubscriptionCreatedAt) || null,
  currentSubscriptionPaymentConfirmedAt: asDate(snapshot.currentSubscriptionPaymentConfirmedAt) || null,
  currentSubscriptionPaymentId: asObjectId(snapshot.currentSubscriptionPaymentId) || null,
  attendancePackages: snapshot.attendancePackages || [],
  currentSubscriptionAttendanceIds: Array.isArray(snapshot.currentSubscriptionAttendanceIds)
    ? snapshot.currentSubscriptionAttendanceIds.map(asObjectId).filter(Boolean)
    : [],
  currentSubscriptionExcludedAttendanceIds: Array.isArray(snapshot.currentSubscriptionExcludedAttendanceIds)
    ? snapshot.currentSubscriptionExcludedAttendanceIds.map(asObjectId).filter(Boolean)
    : [],
  packageName: snapshot.packageName || '',
  packageClasses: Number(snapshot.packageClasses || 0),
  packageHours: Number(snapshot.packageHours || 0),
  subscriptionScheduleMode: snapshot.subscriptionScheduleMode === 'custom' ? 'custom' : 'auto',
  subscriptionCustomDays: (Array.isArray(snapshot.subscriptionCustomDays) ? snapshot.subscriptionCustomDays : [])
    .map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6),
  payment: Number(snapshot.payment || 0),
  previousDueBalance: Number(snapshot.previousDueBalance || 0),
  dueAdjustment: Number(snapshot.dueAdjustment || 0),
  attendanceDueManual: Boolean(snapshot.attendanceDueManual),
  ...(snapshot.preservedRemainingBalance === undefined ? {} : { preservedRemainingBalance: Number(snapshot.preservedRemainingBalance) }),
  remainingBalancePolicyVersion: 1,
  note: snapshot.note || '',
  noteUpdatedAt: asDate(snapshot.noteUpdatedAt) || null,
  makeupClassesNote: snapshot.makeupClassesNote || '',
  freezeNote: snapshot.freezeNote || '',
  status: snapshot.status || 'active',
  showInAttendanceWhenFrozen: snapshot.showInAttendanceWhenFrozen !== false,
  subscriptionNeedsAttention: Boolean(snapshot.subscriptionNeedsAttention),
  attendanceAlertEnabled: Boolean(snapshot.attendanceAlertEnabled),
  isDeleted: false,
  deletedAt: null,
  profileImage: snapshot.profileImage || '',
  createdAt: asDate(snapshot.createdAt) || new Date()
});

const buildPaymentRestorePayload = (snapshot) => ({
  isDeleted: false,
  deletedAt: null,
  deletedBy: null,
  playerId: asObjectId(snapshot.playerId),
  playerNameSnapshot: snapshot.playerName || '',
  parentNameSnapshot: snapshot.parentName || '',
  parentPhoneSnapshot: snapshot.parentPhoneSnapshot || '',
  packageNameSnapshot: snapshot.packageName || '',
  packageClassesSnapshot: Number(snapshot.packageClasses || 0),
  packageHoursSnapshot: Number(snapshot.packageHours || 0),
  subscriptionId: asObjectId(snapshot.subscriptionId) || null,
  totalAmount: Number(snapshot.totalAmount || 0),
  paidAmount: Number(snapshot.paidAmount || 0),
  remainingAmount: Number(snapshot.remainingAmount || 0),
  transactionType: snapshot.transactionType || '',
  paymentMethod: ['Click', 'Cash', 'Bank Transfer'].includes(snapshot.paymentMethod) ? snapshot.paymentMethod : 'Cash',
  receiptImage: snapshot.receiptImage || '',
  paymentDate: asDate(snapshot.paymentDate) || new Date(),
  notesEncrypted: encrypt(snapshot.notes || ''),
  createdBy: asObjectId(snapshot.createdBy) || null,
  createdAt: asDate(snapshot.createdAt) || asDate(snapshot.paymentDate) || new Date(),
  updatedBy: asObjectId(snapshot.updatedBy) || null,
  updatedAt: asDate(snapshot.updatedAt) || null
});

const buildWaitingListRestorePayload = (snapshot, fallbackUserId) => ({
  playerName: snapshot.playerName || '',
  playerAge: typeof snapshot.playerAge === 'undefined' || snapshot.playerAge === null ? '' : String(snapshot.playerAge),
  parentName: snapshot.parentName || '',
  parentPhone: snapshot.parentPhone || '',
  desiredGroupId: asObjectId(snapshot.desiredGroupId || snapshot.desiredGroupIds?.[0]) || undefined,
  desiredGroupIds: Array.isArray(snapshot.desiredGroupIds)
    ? snapshot.desiredGroupIds.map(asObjectId).filter(Boolean)
    : [asObjectId(snapshot.desiredGroupId)].filter(Boolean),
  listType: snapshot.listType === 'data' ? 'data' : 'waiting',
  createdBy: asObjectId(snapshot.createdBy) || fallbackUserId,
  contactedAt: asDate(snapshot.contactedAt) || null,
  notes: snapshot.notes || '',
  createdAt: asDate(snapshot.createdAt) || new Date(),
  updatedAt: asDate(snapshot.updatedAt) || new Date()
});

const buildCoachRestorePayload = (snapshot) => ({
  userId: asObjectId(snapshot.userId) || null,
  name: snapshot.name || '',
  phone: snapshot.phone || '',
  phone2: snapshot.phone2 || '',
  specialization: snapshot.specialization || ''
});

const buildCoachAttendanceRestorePayload = (row, coachId) => ({
  coachId,
  date: asDate(row.date) || new Date(),
  status: ['present', 'left', 'absent'].includes(row.status) ? row.status : undefined,
  arrivedAt: asDate(row.arrivedAt) || null,
  leftAt: asDate(row.leftAt) || null,
  absentAt: asDate(row.absentAt) || null,
  dayNote: row.dayNote || '',
  createdBy: asObjectId(row.createdBy) || null,
  updatedBy: asObjectId(row.updatedBy) || null,
  createdAt: asDate(row.createdAt) || new Date(),
  updatedAt: asDate(row.updatedAt) || null
});

const removeUndefinedFields = (value) => Object.fromEntries(
  Object.entries(value).filter(([, fieldValue]) => typeof fieldValue !== 'undefined')
);

const loadPlayerForSnapshot = (id) => Player.findById(id)
  .populate('parentId', 'name')
  .populate('programId', 'name level')
  .populate('groupId', 'name')
  .populate('groupIds', 'name')
  .populate('coachId', 'name')
  .populate('subscriptionId', 'type status totalSessions remainingSessions usedSessions startDate endDate price');

const loadPaymentForSnapshot = (id) => Payment.findById(id)
  .populate({
    path: 'playerId',
    select: 'fullName parentId',
    populate: { path: 'parentId', select: 'name' }
  })
  .populate('createdBy', 'name')
  .populate('updatedBy', 'name');

const syncParentChildren = async () => {
  const activePlayers = await Player.find({ isDeleted: { $ne: true } }).select('_id parentId').lean();
  const childrenByParentId = new Map();

  activePlayers.forEach((player) => {
    const parentId = String(player.parentId || '');
    if (!parentId) return;
    if (!childrenByParentId.has(parentId)) {
      childrenByParentId.set(parentId, []);
    }
    childrenByParentId.get(parentId).push(player._id);
  });

  const parents = await Parent.find().select('_id children');
  for (const parent of parents) {
    parent.children = childrenByParentId.get(String(parent._id)) || [];
    await parent.save();
  }
};

const syncGroupCounts = async () => {
  const counts = await Player.aggregate([
    { $match: { isDeleted: { $ne: true }, status: { $ne: 'left' } } },
    {
      $project: {
        groupIds: {
          $setUnion: [
            { $ifNull: ['$groupIds', []] },
            {
              $cond: [
                { $ne: [{ $ifNull: ['$groupId', null] }, null] },
                ['$groupId'],
                []
              ]
            }
          ]
        }
      }
    },
    { $unwind: '$groupIds' },
    { $group: { _id: '$groupIds', currentCount: { $sum: 1 } } }
  ]);
  const countByGroupId = new Map(counts.map((item) => [String(item._id), item.currentCount]));
  const groups = await TrainingGroup.find().select('_id currentCount');

  for (const group of groups) {
    group.currentCount = countByGroupId.get(String(group._id)) || 0;
    await group.save();
  }
};

const restorePlayers = async (targetPlayers, req) => {
  const targetById = new Map(targetPlayers.map((player) => [String(player._id), player]));
  const currentPlayers = await Player.find({}).select('_id parentId isDeleted').lean();
  const operations = [];
  let restored = 0;
  let removed = 0;
  let skipped = 0;

  for (const player of currentPlayers) {
    const playerId = String(player._id);
    const target = targetById.get(playerId);

    if (!target) {
      if (!player.isDeleted) {
        operations.push({
          updateOne: {
            filter: { _id: player._id },
            update: {
              $set: {
                isDeleted: true,
                deletedAt: new Date()
              }
            }
          }
        });
        removed += 1;
      }
      continue;
    }

    const payload = buildPlayerRestorePayload(target);
    if (!payload.parentId && player.parentId) {
      payload.parentId = player.parentId;
    }
    if (!payload.parentId) {
      skipped += 1;
      targetById.delete(playerId);
      continue;
    }

    operations.push({
      updateOne: {
        filter: { _id: player._id },
        update: { $set: payload }
      }
    });
    restored += 1;
    targetById.delete(playerId);
  }

  for (const target of targetById.values()) {
    const payload = buildPlayerRestorePayload(target);
    if (!payload.parentId || !validateObjectId(target._id)) {
      skipped += 1;
      continue;
    }
    operations.push({
      insertOne: {
        document: { _id: target._id, ...payload }
      }
    });
    restored += 1;
  }

  if (operations.length) {
    await Player.bulkWrite(operations, { ordered: false });
  }

  return { restored, removed, skipped };
};

const restorePayments = async (targetPayments, req) => {
  const targetById = new Map(targetPayments.map((payment) => [String(payment._id), payment]));
  const currentPayments = await Payment.find({}).select('_id playerId isDeleted').lean();
  const operations = [];
  let restored = 0;
  let removed = 0;
  let preserved = 0;
  let skipped = 0;

  for (const payment of currentPayments) {
    const paymentId = String(payment._id);
    const target = targetById.get(paymentId);

    if (!target) {
      // Financial receipts are append-only evidence. Restoring an older
      // snapshot may reactivate or repair an older receipt, but it must never
      // archive a newer receipt that was recorded after the target time.
      if (!payment.isDeleted) preserved += 1;
      continue;
    }

    const payload = buildPaymentRestorePayload(target);
    if (!payload.playerId && payment.playerId) {
      payload.playerId = payment.playerId;
    }
    if (!payload.playerId && !payload.playerNameSnapshot) {
      skipped += 1;
      targetById.delete(paymentId);
      continue;
    }

    operations.push({
      updateOne: {
        filter: { _id: payment._id },
        update: { $set: payload }
      }
    });
    restored += 1;
    targetById.delete(paymentId);
  }

  for (const target of targetById.values()) {
    const payload = buildPaymentRestorePayload(target);
    if ((!payload.playerId && !payload.playerNameSnapshot) || !validateObjectId(target._id)) {
      skipped += 1;
      continue;
    }
    operations.push({
      insertOne: {
        document: { _id: target._id, ...payload }
      }
    });
    restored += 1;
  }

  if (operations.length) {
    await Payment.bulkWrite(operations, { ordered: false });
  }

  return { restored, removed, preserved, skipped };
};

const getHistorySnapshot = async (req, res, next) => {
  try {
    const { entityType, at } = req.query;

    if (!['player', 'payment', 'attendance'].includes(entityType)) {
      return res.status(400).json({ message: 'History requires entityType=player, entityType=payment, or entityType=attendance.' });
    }

    if (!at) {
      return res.status(400).json({ message: 'History requires a target date and time.' });
    }

    const asOf = new Date(at);
    if (Number.isNaN(asOf.getTime())) {
      return res.status(400).json({ message: 'Invalid history date/time.' });
    }

    const rows = await restoreStateAt(entityType, asOf);
    const availableSince = await getHistoryAvailableSince(entityType);
    res.json({
      entityType,
      asOf: asOf.toISOString(),
      availableSince: availableSince ? new Date(availableSince).toISOString() : null,
      count: rows.length,
      rows
    });
  } catch (error) {
    console.error('Snapshot restore error:', error);
    next(error);
  }
};

const restoreWaitingList = async (targetEntries, req) => {
  const targetById = new Map(targetEntries.map((entry) => [String(entry._id), entry]));
  const currentEntries = await WaitingListEntry.find({}).select('_id').lean();
  const operations = [];
  let restored = 0;
  let removed = 0;
  let skipped = 0;

  for (const entry of currentEntries) {
    const entryId = String(entry._id);
    const target = targetById.get(entryId);

    if (!target) {
      operations.push({ deleteOne: { filter: { _id: entry._id } } });
      removed += 1;
      continue;
    }

    const payload = buildWaitingListRestorePayload(target, req.user._id);
    operations.push({
      updateOne: {
        filter: { _id: entry._id },
        update: { $set: payload }
      }
    });
    restored += 1;
    targetById.delete(entryId);
  }

  for (const target of targetById.values()) {
    if (!validateObjectId(target._id)) {
      skipped += 1;
      continue;
    }
    operations.push({
      insertOne: {
        document: { _id: target._id, ...buildWaitingListRestorePayload(target, req.user._id) }
      }
    });
    restored += 1;
  }

  if (operations.length) {
    await WaitingListEntry.bulkWrite(operations, { ordered: false });
  }

  return { restored, removed, skipped };
};

const restoreCoaches = async (targetCoaches) => {
  const targetById = new Map(targetCoaches.map((coach) => [String(coach._id), coach]));
  const currentCoaches = await Coach.find({}).select('_id').lean();
  const coachOperations = [];
  let restored = 0;
  let removed = 0;
  let skipped = 0;

  for (const coach of currentCoaches) {
    const coachId = String(coach._id);
    const target = targetById.get(coachId);

    if (!target) {
      coachOperations.push({ deleteOne: { filter: { _id: coach._id } } });
      removed += 1;
      continue;
    }

    const payload = buildCoachRestorePayload(target);
    if (!payload.name) {
      skipped += 1;
      targetById.delete(coachId);
      continue;
    }
    coachOperations.push({ updateOne: { filter: { _id: coach._id }, update: { $set: payload } } });
    restored += 1;
    targetById.delete(coachId);
  }

  for (const target of targetById.values()) {
    if (!validateObjectId(target._id) || !target.name) {
      skipped += 1;
      continue;
    }
    coachOperations.push({ insertOne: { document: { _id: target._id, ...buildCoachRestorePayload(target) } } });
    restored += 1;
  }

  if (coachOperations.length) {
    await Coach.bulkWrite(coachOperations, { ordered: false });
  }

  const targetCoachIds = targetCoaches.map((coach) => asObjectId(coach._id)).filter(Boolean);
  await CoachAttendance.deleteMany({ coachId: { $in: targetCoachIds } });
  const attendanceDocuments = [];
  targetCoaches.forEach((coach) => {
    const coachId = asObjectId(coach._id);
    if (!coachId) return;
    (coach.attendanceHistory || []).forEach((row) => {
      if (!validateObjectId(row._id)) return;
      attendanceDocuments.push(removeUndefinedFields({ _id: row._id, ...buildCoachAttendanceRestorePayload(row, coachId) }));
    });
  });
  if (attendanceDocuments.length) {
    await CoachAttendance.insertMany(attendanceDocuments, { ordered: false });
  }

  return { restored, removed, skipped };
};

const getPlayerHistory = async (req, res, next) => {
  try {
    const { playerId } = req.params;
    if (!validateObjectId(playerId)) {
      return res.status(400).json({ message: 'Invalid player ID.' });
    }

    const entries = await HistoryEntry.find({
      entityType: 'player',
      entityId: playerId
    })
      .sort({ changedAt: 1, _id: 1 })
      .select('action before after changedFields changedAt')
      .lean();

    res.json({
      playerId,
      entries: entries.map((entry) => ({
        action: entry.action,
        changedAt: entry.changedAt,
        changedFields: entry.changedFields || [],
        before: entry.before || null,
        after: entry.after || null
      }))
    });
  } catch (error) {
    next(error);
  }
};

const runSnapshotRestore = async ({ jobId, asOf, scopes, reqMeta }) => {
  const job = snapshotRestoreJobs.get(jobId);
  if (!job) return;

  try {
    job.status = 'running';
    job.message = 'Preparing snapshot...';
    const shouldRestorePlayers = scopes.includes('players');
    const shouldRestorePayments = scopes.includes('payments');
    const shouldRestoreWaitingList = scopes.includes('waitingList');
    const shouldRestoreCoaches = scopes.includes('coaches');
    const [players, payments, waitingList, coaches] = await Promise.all([
      shouldRestorePlayers ? restoreStateAt('player', asOf) : Promise.resolve([]),
      shouldRestorePayments ? restoreStateAt('payment', asOf) : Promise.resolve([]),
      shouldRestoreWaitingList ? restoreStateAt('waitingList', asOf) : Promise.resolve([]),
      shouldRestoreCoaches ? restoreStateAt('coach', asOf) : Promise.resolve([])
    ]);

    let playerResult = null;
    let paymentResult = null;
    let waitingListResult = null;
    let coachResult = null;
    if (shouldRestorePlayers) {
      job.message = 'Restoring players...';
      playerResult = await restoreWithHistory('player', () => restorePlayers(players, reqMeta), reqMeta);
      await reconcileLinkedSubscriptions();
    }
    if (shouldRestorePayments) {
      job.message = 'Restoring payments...';
      paymentResult = await restoreWithHistory('payment', () => restorePayments(payments, reqMeta), reqMeta);
    }
    if (shouldRestoreWaitingList) {
      job.message = 'Restoring waiting list...';
      waitingListResult = await restoreWithHistory('waitingList', () => restoreWaitingList(waitingList, reqMeta), reqMeta);
    }
    if (shouldRestoreCoaches) {
      job.message = 'Restoring coaches...';
      coachResult = await restoreWithHistory('coach', () => restoreCoaches(coaches), reqMeta);
    }
    job.message = 'Rebuilding links and counters...';
    await Promise.all([
      syncParentChildren(),
      syncGroupCounts()
    ]);
    clearDashboardReportCache();
    await createAuditLog({ userId: reqMeta.user._id, action: `restore snapshot ${asOf.toISOString()} (${scopes.join(', ')})`, entity: 'HistoryEntry', entityId: null, req: reqMeta });

    job.status = 'complete';
    job.message = 'Snapshot restored successfully.';
    job.result = {
      asOf: asOf.toISOString(),
      scopes,
      skippedUnavailableScopes: job.skippedUnavailableScopes || [],
      players: playerResult,
      payments: paymentResult,
      waitingList: waitingListResult,
      coaches: coachResult
    };
    job.completedAt = new Date();
  } catch (error) {
    console.error('Snapshot restore error:', error);
    job.status = 'failed';
    job.message = error.message || 'Unable to restore snapshot.';
    job.completedAt = new Date();
  }
};

const restoreHistorySnapshot = async (req, res, next) => {
  try {
    const { at, confirm } = req.body || {};
    const requestedScopes = Array.isArray(req.body?.scopes) ? req.body.scopes : RESTORE_SCOPES;
    let scopes = [...new Set(requestedScopes)].filter((scope) => RESTORE_SCOPES.includes(scope));
    if (confirm !== 'RESTORE') {
      return res.status(400).json({ message: 'Snapshot restore requires confirmation.' });
    }
    if (!scopes.length) {
      return res.status(400).json({ message: 'Choose at least one snapshot section to restore.' });
    }

    if (!at) {
      return res.status(400).json({ message: 'Snapshot restore requires a target date and time.' });
    }

    const asOf = new Date(at);
    if (Number.isNaN(asOf.getTime())) {
      return res.status(400).json({ message: 'Invalid snapshot date/time.' });
    }
    if (asOf > new Date()) return res.status(400).json({ message: 'Choose a snapshot time in the past.' });
    const availabilityChecks = await Promise.all(scopes.map(async (scope) => ({
      scope,
      availableSince: await getHistoryAvailableSince(RESTORE_SCOPE_ENTITY_TYPES[scope])
    })));
    const unavailableScopes = availabilityChecks.filter(({ availableSince }) => (
      availableSince && new Date(availableSince) > asOf
    ));
    scopes = scopes.filter((scope) => !unavailableScopes.some((item) => item.scope === scope));
    if (!scopes.length) {
      return res.status(400).json({
        message: `Cannot restore before the first saved snapshot for ${unavailableScopes.map((item) => item.scope).join(', ')}.`
      });
    }
    const skippedUnavailableScopes = unavailableScopes.map((item) => item.scope);

    if ([...snapshotRestoreJobs.values()].some((job) => ['queued', 'running'].includes(job.status))) {
      return res.status(409).json({ message: 'A snapshot restore is already running.' });
    }

    const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    snapshotRestoreJobs.set(jobId, {
      id: jobId,
      status: 'queued',
      message: 'Snapshot restore queued.',
      asOf: asOf.toISOString(),
      scopes,
      skippedUnavailableScopes,
      startedAt: new Date(),
      result: null
    });

    const reqMeta = {
      user: req.user,
      ip: req.ip,
      headers: req.headers
    };
    setImmediate(() => runSnapshotRestore({ jobId, asOf, scopes, reqMeta }));

    res.status(202).json({
      jobId,
      status: 'queued',
      message: 'Snapshot restore started.',
      asOf: asOf.toISOString(),
      scopes,
      skippedUnavailableScopes
    });
  } catch (error) {
    next(error);
  }
};

const getSnapshotRestoreStatus = (req, res) => {
  const job = snapshotRestoreJobs.get(req.params.jobId);
  if (!job) {
    return res.status(404).json({ message: 'Snapshot restore job was not found.' });
  }

  res.json(job);
};

module.exports = { getHistorySnapshot, getPlayerHistory, restoreHistorySnapshot, getSnapshotRestoreStatus };
