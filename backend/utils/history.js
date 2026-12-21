const Player = require('../models/Player');
const Payment = require('../models/Payment');
const Attendance = require('../models/Attendance');
const WaitingListEntry = require('../models/WaitingListEntry');
const Coach = require('../models/Coach');
const CoachAttendance = require('../models/CoachAttendance');
const { getAppDateKey, dateKeyToUtc } = require('./appDate');
const HistoryEntry = require('../models/HistoryEntry');
const { decrypt } = require('./encryption');

const safeDecrypt = (value) => {
  if (!value) return '';
  try {
    return decrypt(value);
  } catch (error) {
    return '';
  }
};

const normalizeId = (value) => {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (value._id) return String(value._id);
  return String(value);
};

const buildGroupSnapshots = (player) => {
  const groups = Array.isArray(player.groupIds) && player.groupIds.length
    ? player.groupIds
    : [player.groupId].filter(Boolean);

  return groups.map((group) => ({
    _id: normalizeId(group),
    name: group?.name || ''
  })).filter((group) => group._id || group.name);
};

const snapshotPlayerDocument = (playerDocument) => {
  const player = playerDocument?.toObject ? playerDocument.toObject({ virtuals: true }) : playerDocument;
  const groups = buildGroupSnapshots(player || {});

  return {
    _id: normalizeId(player?._id),
    fullName: player?.fullName || '',
    dateOfBirth: player?.dateOfBirth || null,
    parentId: normalizeId(player?.parentId),
    parentName: player?.parentId?.name || '',
    parentPhone: safeDecrypt(player?.parentPhoneEncrypted),
    programId: normalizeId(player?.programId),
    programName: player?.programId?.name || '',
    coachId: normalizeId(player?.coachId),
    coachName: player?.coachId?.name || '',
    subscriptionId: normalizeId(player?.subscriptionId),
    groupId: normalizeId(player?.groupId),
    groupName: player?.groupId?.name || groups[0]?.name || '',
    groupIds: groups,
    groupNames: groups.map((group) => group.name).filter(Boolean),
    level: player?.level || '',
    skillLevels: {
      beam: player?.skillLevels?.beam || '',
      vault: player?.skillLevels?.vault || '',
      floor: player?.skillLevels?.floor || '',
      bars: player?.skillLevels?.bars || ''
    },
    startDate: player?.startDate || null,
    endDate: player?.endDate || null,
    currentSubscriptionStartedAt: player?.currentSubscriptionStartedAt || null,
    currentSubscriptionCreatedAt: player?.currentSubscriptionCreatedAt || null,
    currentSubscriptionPaymentConfirmedAt: player?.currentSubscriptionPaymentConfirmedAt || null,
    currentSubscriptionPaymentId: normalizeId(player?.currentSubscriptionPaymentId),
    attendancePackages: (player?.attendancePackages || []).map(({ attendanceId, cycle }) => ({ attendanceId: normalizeId(attendanceId), cycle })),
    currentSubscriptionAttendanceIds: (player?.currentSubscriptionAttendanceIds || []).map(normalizeId),
    currentSubscriptionExcludedAttendanceIds: (player?.currentSubscriptionExcludedAttendanceIds || []).map(normalizeId),
    packageName: player?.packageName || '',
    packageClasses: Number(player?.packageClasses || 0),
    packageHours: Number(player?.packageHours || 0),
    subscriptionScheduleMode: player?.subscriptionScheduleMode === 'custom' ? 'custom' : 'auto',
    subscriptionCustomDays: (player?.subscriptionCustomDays || []).map(Number),
    payment: Number(player?.payment || 0),
    previousDueBalance: Number(player?.previousDueBalance || 0),
    dueAdjustment: Number(player?.dueAdjustment || 0),
    attendanceDueManual: Boolean(player?.attendanceDueManual),
    ...(player?.preservedRemainingBalance === undefined ? {} : { preservedRemainingBalance: Number(player.preservedRemainingBalance) }),
    note: player?.note || '',
    noteUpdatedAt: player?.noteUpdatedAt || null,
    makeupClassesNote: player?.makeupClassesNote || '',
    freezeNote: player?.freezeNote || '',
    status: player?.status || '',
    showInAttendanceWhenFrozen: player?.showInAttendanceWhenFrozen !== false,
    subscriptionNeedsAttention: Boolean(player?.subscriptionNeedsAttention),
    attendanceAlertEnabled: Boolean(player?.attendanceAlertEnabled),
    profileImage: player?.profileImage || '',
    isDeleted: Boolean(player?.isDeleted),
    deletedAt: player?.deletedAt || null,
    createdAt: player?.createdAt || null
  };
};

const snapshotPaymentDocument = (paymentDocument) => {
  const payment = paymentDocument?.toObject ? paymentDocument.toObject() : paymentDocument;

  return {
    _id: normalizeId(payment?._id),
    playerId: normalizeId(payment?.playerId),
    playerName: payment?.playerNameSnapshot || payment?.playerId?.fullName || '',
    parentName: payment?.parentNameSnapshot || payment?.playerId?.parentId?.name || '',
    packageName: payment?.packageNameSnapshot || '',
    packageClasses: Number(payment?.packageClassesSnapshot || 0),
    packageHours: Number(payment?.packageHoursSnapshot || 0),
    subscriptionId: normalizeId(payment?.subscriptionId),
    totalAmount: Number(payment?.totalAmount || 0),
    paidAmount: Number(payment?.paidAmount || 0),
    remainingAmount: Number(payment?.remainingAmount || 0),
    transactionType: payment?.transactionType || '',
    paymentMethod: payment?.paymentMethod || '',
    parentPhoneSnapshot: payment?.parentPhoneSnapshot || '',
    receiptImage: payment?.receiptImage || '',
    paymentDate: payment?.paymentDate || null,
    notes: safeDecrypt(payment?.notesEncrypted),
    createdBy: normalizeId(payment?.createdBy),
    createdByName: payment?.createdBy?.name || '',
    createdAt: payment?.createdAt || null,
    updatedBy: normalizeId(payment?.updatedBy),
    updatedByName: payment?.updatedBy?.name || '',
    updatedAt: payment?.updatedAt || null
  };
};

const snapshotWaitingListDocument = (entryDocument) => {
  const entry = entryDocument?.toObject ? entryDocument.toObject() : entryDocument;
  const groups = Array.isArray(entry?.desiredGroupIds) && entry.desiredGroupIds.length
    ? entry.desiredGroupIds
    : [entry?.desiredGroupId].filter(Boolean);

  return {
    _id: normalizeId(entry?._id),
    playerName: entry?.playerName || '',
    playerAge: typeof entry?.playerAge === 'undefined' || entry?.playerAge === null ? '' : String(entry.playerAge),
    parentName: entry?.parentName || '',
    parentPhone: entry?.parentPhone || '',
    desiredGroupId: normalizeId(entry?.desiredGroupId || groups[0]),
    desiredGroupIds: groups.map(normalizeId).filter(Boolean),
    listType: entry?.listType === 'data' ? 'data' : 'waiting',
    createdBy: normalizeId(entry?.createdBy),
    contactedAt: entry?.contactedAt || null,
    notes: entry?.notes || '',
    createdAt: entry?.createdAt || null,
    updatedAt: entry?.updatedAt || null
  };
};

const snapshotCoachDocument = (coachDocument, attendanceRows = []) => {
  const coach = coachDocument?.toObject ? coachDocument.toObject() : coachDocument;
  return {
    _id: normalizeId(coach?._id),
    userId: normalizeId(coach?.userId),
    name: coach?.name || '',
    phone: coach?.phone || '',
    phone2: coach?.phone2 || '',
    specialization: coach?.specialization || '',
    attendanceHistory: attendanceRows.map((rowDocument) => {
      const row = rowDocument?.toObject ? rowDocument.toObject() : rowDocument;
      return {
        _id: normalizeId(row?._id),
        coachId: normalizeId(row?.coachId),
        date: row?.date || null,
        status: row?.status || '',
        arrivedAt: row?.arrivedAt || null,
        leftAt: row?.leftAt || null,
        absentAt: row?.absentAt || null,
        dayNote: row?.dayNote || '',
        createdBy: normalizeId(row?.createdBy),
        updatedBy: normalizeId(row?.updatedBy),
        createdAt: row?.createdAt || null,
        updatedAt: row?.updatedAt || null
      };
    })
  };
};

const diffChangedFields = (before = {}, after = {}) => {
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  return [...keys].filter((key) => JSON.stringify(before?.[key] ?? null) !== JSON.stringify(after?.[key] ?? null));
};

const createBaselineEntries = async (entityType, snapshots) => {
  if (!snapshots.length) {
    return null;
  }

  const changedAt = new Date();
  await HistoryEntry.insertMany(
    snapshots.map((snapshot) => ({
      entityType,
      entityId: snapshot._id,
      action: 'create',
      before: null,
      after: snapshot,
      changedFields: Object.keys(snapshot),
      changedAt
    }))
  );

  return changedAt;
};

const createHistoryEntry = async ({ entityType, entityId, action, before = null, after = null, userId, source = '', req }) => {
  try {
    await HistoryEntry.create({
      entityType,
      entityId,
      action,
      before,
      after,
      changedFields: diffChangedFields(before || {}, after || {}),
      changedBy: userId,
      source,
      ipAddress: req?.ip || req?.headers?.['x-forwarded-for'] || '',
      userAgent: req?.headers?.['user-agent'] || ''
    });
  } catch (error) {
    console.error('History entry error:', error.message);
  }
};

const loadCurrentPlayerSnapshots = async () => {
  const players = await Player.find({})
    .sort({ createdAt: -1, _id: -1 })
    .populate('parentId', 'name')
    .populate('programId', 'name level')
    .populate('groupId', 'name')
    .populate('groupIds', 'name')
    .populate('coachId', 'name');

  return players.map(snapshotPlayerDocument);
};

const loadCurrentPaymentSnapshots = async () => {
  const payments = await Payment.find({ isDeleted: { $ne: true } })
    .sort({ paymentDate: -1, _id: -1 })
    .populate('createdBy', 'name')
    .populate('updatedBy', 'name');

  return payments.map(snapshotPaymentDocument);
};

const loadCurrentWaitingListSnapshots = async () => {
  const entries = await WaitingListEntry.find({})
    .sort({ createdAt: 1, _id: 1 });

  return entries.map(snapshotWaitingListDocument);
};

const loadCurrentCoachSnapshots = async () => {
  const coaches = await Coach.find({}).sort({ _id: -1 });
  const attendanceRows = coaches.length
    ? await CoachAttendance.find({ coachId: { $in: coaches.map((coach) => coach._id) } })
      .sort({ date: -1, updatedAt: -1, _id: -1 })
    : [];
  const attendanceByCoachId = new Map();
  attendanceRows.forEach((row) => {
    const key = normalizeId(row.coachId);
    if (!attendanceByCoachId.has(key)) attendanceByCoachId.set(key, []);
    attendanceByCoachId.get(key).push(row);
  });

  return coaches.map((coach) => snapshotCoachDocument(coach, attendanceByCoachId.get(normalizeId(coach._id)) || []));
};

const ensureHistoryBaseline = async (entityType) => {
  const existingEntry = await HistoryEntry.findOne({ entityType }).sort({ changedAt: 1 }).lean();
  if (existingEntry) {
    return existingEntry.changedAt;
  }

  const snapshots = entityType === 'player'
    ? await loadCurrentPlayerSnapshots()
    : entityType === 'payment'
      ? await loadCurrentPaymentSnapshots()
      : entityType === 'coach'
        ? await loadCurrentCoachSnapshots()
        : await loadCurrentWaitingListSnapshots();

  return createBaselineEntries(entityType, snapshots);
};

const ensureHistoryBaselines = async () => {
  await ensureHistoryBaseline('player');
  await ensureHistoryBaseline('payment');
  await ensureHistoryBaseline('waitingList');
  await ensureHistoryBaseline('coach');
};

const getHistoryAvailableSince = async (entityType) => {
  const entry = await HistoryEntry.findOne({ entityType }).sort({ changedAt: 1 }).lean();
  return entry?.changedAt || null;
};

const loadAttendanceForDate = async (asOf) => {
  const dayKey = getAppDateKey(asOf);
  const startOfDay = dateKeyToUtc(dayKey);
  const endOfDay = new Date(`${dayKey}T23:59:59.999Z`);

  const attendance = await Attendance.find({
    date: { $gte: startOfDay, $lte: endOfDay }
  })
    .sort({ date: -1, _id: -1 })
    .populate({
      path: 'playerId',
      select: 'fullName parentId packageName packageClasses packageHours',
      populate: { path: 'parentId', select: 'name' }
    })
    .populate('groupId', 'name days startTime endTime')
    .lean();

  return attendance.map((record) => ({
    _id: normalizeId(record._id),
    playerId: normalizeId(record.playerId),
    playerName: record.playerId?.fullName || '',
    parentName: record.playerId?.parentId?.name || '',
    groupId: normalizeId(record.groupId),
    groupName: record.groupId?.name || '',
    packageName: record.playerId?.packageName || '',
    packageClasses: Number(record.playerId?.packageClasses || 0),
    packageHours: Number(record.playerId?.packageHours || 0),
    date: record.date || null,
    checkInTime: record.checkInTime || null,
    status: record.status || ''
  }));
};

const restoreStateAt = async (entityType, asOf) => {
  if (entityType === 'attendance') {
    return loadAttendanceForDate(asOf);
  }

  const baseState = entityType === 'player'
    ? await loadCurrentPlayerSnapshots()
    : entityType === 'payment'
      ? await loadCurrentPaymentSnapshots()
      : entityType === 'coach'
        ? await loadCurrentCoachSnapshots()
        : await loadCurrentWaitingListSnapshots();

  const stateMap = new Map(baseState.map((item) => [String(item._id), item]));
  const futureEvents = await HistoryEntry.find({
    entityType,
    changedAt: { $gt: asOf }
  })
    .sort({ changedAt: -1, _id: -1 })
    .lean();

  futureEvents.forEach((event) => {
    const entityKey = String(event.entityId);

    if (event.action === 'create') {
      stateMap.delete(entityKey);
      return;
    }

    if (event.action === 'update' || event.action === 'delete') {
      if (event.before) {
        stateMap.set(entityKey, event.before);
      } else {
        stateMap.delete(entityKey);
      }
    }
  });

  const rows = [...stateMap.values()];

  if (entityType === 'player') {
    return rows
      .filter((player) => {
        const createdAt = player.createdAt ? new Date(player.createdAt) : null;
        return !player.isDeleted && (!createdAt || createdAt <= asOf);
      })
      .sort((a, b) => {
        const createdAtDiff = new Date(b.createdAt || 0) - new Date(a.createdAt || 0);
        if (createdAtDiff !== 0) {
          return createdAtDiff;
        }
        return String(b._id || '').localeCompare(String(a._id || ''));
      });
  }

  if (entityType === 'waitingList') {
    return rows.sort((a, b) => {
      const createdAtDiff = new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
      if (createdAtDiff !== 0) {
        return createdAtDiff;
      }
      return String(a._id || '').localeCompare(String(b._id || ''));
    });
  }

  if (entityType === 'coach') {
    return rows.sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));
  }

  return rows.sort((a, b) => new Date(b.paymentDate || 0) - new Date(a.paymentDate || 0));
};

module.exports = {
  loadCurrentPlayerSnapshots,
  loadCurrentPaymentSnapshots,
  loadCurrentWaitingListSnapshots,
  loadCurrentCoachSnapshots,
  diffChangedFields,
  snapshotPlayerDocument,
  snapshotPaymentDocument,
  snapshotWaitingListDocument,
  snapshotCoachDocument,
  createHistoryEntry,
  restoreStateAt,
  loadAttendanceForDate,
  ensureHistoryBaseline,
  ensureHistoryBaselines,
  getHistoryAvailableSince
};
