import { Suspense, useEffect, useLayoutEffect, useRef, useState } from 'react';
import usePackageMove from '../hooks/usePackageMove.js';
import { Link, useOutlet } from 'react-router-dom';
import Sidebar from '../components/Sidebar.jsx';
import DataStatus from '../components/DataStatus.jsx';
import { useSectionLoader } from '../hooks/useSectionLoader.js';
import { updateTodayAttendance, cancelTodayAttendance, fetchAttendanceByPlayer, fetchTodayAttendance } from '../services/attendance.js';
import { fetchGroups, fetchAttendanceBoard, reorderGroups as reorderGroupsRequest } from '../services/groups.js';
import { fetchHistorySnapshot, fetchPlayerHistory } from '../services/history.js';
import { fetchParents } from '../services/parents.js';
import { deletePlayer, getPlayer, updatePlayer } from '../services/players.js';
import { fetchPackageOptions } from '../services/packageOptions.js';
import { createWaitingListEntry } from '../services/waitingList.js';
import { fetchSavedNotificationMessages, sendPlayerNotification } from '../services/notifications.js';
import { useLanguage } from '../context/LanguageContext.jsx';
import { normalizeDigits, parseLocalizedNumber } from '../utils/numberInput.js';
import { compressProfileImage } from '../utils/imageUpload.js';
import { getCacheVersion } from '../services/cache.js';
import { countAfterMark, isOutsideCustomSchedule, previewPackageMove, attachAttendanceRecords, isAttendanceInCycle, getUnassignedAttendance, attendanceCycleStart, authoritativeField, packageCounter, countAttendanceForCycle, mergeCurrentAttendanceState, isAttendanceSubscriptionExpired, isMakeupWeek } from '../utils/attendanceRecords.js';
import { formatPlayerNoteTimestamp } from '../utils/playerNoteTimestamp.js';
import { parseManualAttendanceDue } from '../utils/attendanceDue.js';

const ATTENDANCE_BOARD_CACHE_TTL_MS = 5 * 60 * 1000;
const LOCAL_ATTENDANCE_OVERRIDE_TTL_MS = 60 * 1000;
const LOCAL_PLAYER_OVERRIDE_TTL_MS = 3 * 60 * 1000;
const PLAYER_SKILL_LEVELS = [
  { key: 'beam', label: 'Beam' },
  { key: 'vault', label: 'Vault' },
  { key: 'floor', label: 'Floor' },
  { key: 'bars', label: 'Bars' }
];
const SUBSCRIPTION_DAY_OPTIONS = [
  ['Sun', 0],
  ['Mon', 1],
  ['Tue', 2],
  ['Wed', 3],
  ['Thu', 4],
  ['Fri', 5],
  ['Sat', 6]
];
const emptySkillLevels = () => Object.fromEntries(PLAYER_SKILL_LEVELS.map(({ key }) => [key, '']));
const getSkillLevels = (player) => Object.fromEntries(PLAYER_SKILL_LEVELS.map(({ key }) => [key, player?.skillLevels?.[key] || '']));
let attendanceBoardCache = null;
let attendanceBoardCacheTimestamp = 0;
let attendanceBoardCacheDate = '';
let attendanceBoardCacheVersion = -1;

const getLocalDateValue = (date = new Date()) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

const getDateInputValue = (date = new Date()) => {
  if (!date) return '';
  const value = new Date(date);
  if (Number.isNaN(value.getTime())) return '';
  return getLocalDateValue(value);
};

const getEarliestDateValue = (...dates) => dates
  .map((date) => getDateInputValue(date))
  .filter(Boolean)
  .sort((first, second) => new Date(first) - new Date(second))[0] || '';

const getFourWeekEndDateValue = (startDate) => {
  const [year, month, day] = String(startDate || getDateInputValue()).split('-').map(Number);
  const value = new Date(year, month - 1, day);
  if (Number.isNaN(value.getTime())) return '';
  value.setDate(value.getDate() + 28);
  return getDateInputValue(value);
};

const DAY_INDEXES = {
  sunday: 0, sun: 0, 'الأحد': 0,
  monday: 1, mon: 1, 'الاثنين': 1, 'الإثنين': 1,
  tuesday: 2, tue: 2, tues: 2, 'الثلاثاء': 2,
  wednesday: 3, wed: 3, 'الأربعاء': 3,
  thursday: 4, thu: 4, thurs: 4, 'الخميس': 4,
  friday: 5, fri: 5, 'الجمعة': 5,
  saturday: 6, sat: 6, 'السبت': 6
};

const getDayIndexFromText = (value) => {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return null;
  if (Number.isInteger(DAY_INDEXES[normalized])) return DAY_INDEXES[normalized];
  const match = Object.entries(DAY_INDEXES).find(([dayName]) => normalized.includes(dayName));
  return match ? match[1] : null;
};

const getCleanGroupDays = (group) => {
  const rawDays = Array.isArray(group?.days) ? group.days : [group?.days].filter(Boolean);
  return [...new Set(rawDays
    .flatMap((value) => String(value || '').split(/[\/,|]+/))
    .map((value) => value.trim())
    .filter((value) => value && Number.isInteger(getDayIndexFromText(value)) && !/\d|:|-/.test(value)))];
};

const getGroupScheduledDayIndexes = (group) => {
  const daySources = getCleanGroupDays(group);
  if (group?.name) daySources.push(group.name);
  return daySources
    .flatMap((value) => String(value || '').split(/[\/,|]+/))
    .map(getDayIndexFromText)
    .filter((day) => Number.isInteger(day));
};

const getScheduledEndDateValue = (startDate, player, availableGroups = [], options = {}) => {
  const totalClasses = Number(options.totalClasses || player?.packageClasses || player?.subscriptionId?.totalSessions || 0);
  const selectedGroupIds = Array.isArray(options.groupIds) ? options.groupIds.map(String).filter(Boolean) : [];
  const playerGroups = selectedGroupIds.length
    ? selectedGroupIds
    : (player?.groupIds?.length ? player.groupIds : [player?.groupId].filter(Boolean));
  const groups = playerGroups.map((group) => {
    if (group?.days) return group;
    const groupId = getEntityId(group);
    return availableGroups.find((availableGroup) => getEntityId(availableGroup._id) === groupId) || group;
  });
  const scheduledDays = new Set(
    options.dayIndexes?.length
      ? options.dayIndexes
      : groups
        .flatMap(getGroupScheduledDayIndexes)
        .filter((day) => Number.isInteger(day))
  );

  if (!startDate || totalClasses <= 0 || !scheduledDays.size) {
    return getFourWeekEndDateValue(startDate);
  }

  const [year, month, day] = String(startDate).split('-').map(Number);
  const date = new Date(year, month - 1, day);
  if (Number.isNaN(date.getTime())) return '';

  let scheduledClasses = 0;
  while (scheduledClasses < totalClasses) {
    if (scheduledDays.has(date.getDay())) scheduledClasses += 1;
    if (scheduledClasses < totalClasses) date.setDate(date.getDate() + 1);
  }

  return getDateInputValue(date);
};

const getLocalDateOnly = (date = new Date()) => {
  const value = new Date(date);
  value.setHours(0, 0, 0, 0);
  return value;
};

const getLocalDateEnd = (date = new Date()) => {
  const value = new Date(date);
  value.setHours(23, 59, 59, 999);
  return value;
};

const getObjectIdDate = (id) => {
  const value = String(id || '');
  if (!/^[a-f\d]{24}$/i.test(value)) {
    return null;
  }
  return new Date(parseInt(value.slice(0, 8), 16) * 1000);
};

const getAttendanceRangeStartValue = () => {
  const date = new Date();
  date.setMonth(date.getMonth() - 3);
  return getLocalDateValue(date);
};

const getHistorySnapshotIsoForDate = (dateValue) => new Date(`${dateValue}T23:59:59.999`).toISOString();

const getEntityId = (value) => String(value?._id || value || '');
const getAttendanceRecordKey = (playerId, groupId) => `${getEntityId(playerId)}:${getEntityId(groupId)}`;
const getPlayerAttendanceGroupId = (player) => (
  getEntityId(player?.attendanceGroupId)
  || getEntityId(player?.groupId)
  || getEntityId(player?.groupIds?.[0])
);
const dedupePlayersById = (players = []) => {
  const seenPlayerIds = new Set();
  return players.filter((player) => {
    const playerId = getEntityId(player._id);
    if (!playerId || seenPlayerIds.has(playerId)) {
      return false;
    }
    seenPlayerIds.add(playerId);
    return true;
  });
};

const decodeDisplayText = (value) => {
  if (typeof value !== 'string') {
    return value || '';
  }

  if (typeof document === 'undefined') {
    return value
      .replace(/&amp;/g, '&')
      .replace(/&#x2F;/g, '/')
      .replace(/&#47;/g, '/');
  }

  const textarea = document.createElement('textarea');
  let decoded = value;
  for (let index = 0; index < 3; index += 1) {
    textarea.innerHTML = decoded;
    if (textarea.value === decoded) break;
    decoded = textarea.value;
  }
  return decoded;
};

const isPlayerVisibleInAttendance = (player) => (
  !player?.isDeleted
  && player?.status !== 'left'
  && !(player?.status === 'frozen' && player?.showInAttendanceWhenFrozen === false)
);
const isPlayerFrozen = (player) => player?.status === 'frozen';

const getPlayerPackageCounter = packageCounter;

const mergeStablePlayerFields = (incomingPlayer, fallbackPlayer = null) => ({
  ...incomingPlayer,
  dateOfBirth: authoritativeField(incomingPlayer, fallbackPlayer, 'dateOfBirth', null),
  profileImage: authoritativeField(incomingPlayer, fallbackPlayer, 'profileImage', ''),
  parentId: authoritativeField(incomingPlayer, fallbackPlayer, 'parentId'),
  parentPhone: authoritativeField(incomingPlayer, fallbackPlayer, 'parentPhone'),
  groupId: authoritativeField(incomingPlayer, fallbackPlayer, 'groupId'),
  groupIds: Array.isArray(incomingPlayer?.groupIds) ? incomingPlayer.groupIds : (fallbackPlayer?.groupIds || []),
  startDate: authoritativeField(incomingPlayer, fallbackPlayer, 'startDate'),
  endDate: authoritativeField(incomingPlayer, fallbackPlayer, 'endDate'),
  currentSubscriptionStartedAt: authoritativeField(incomingPlayer, fallbackPlayer, 'currentSubscriptionStartedAt'),
  attendancePackages: incomingPlayer?.attendancePackages ?? fallbackPlayer?.attendancePackages ?? [],
  currentSubscriptionAttendanceIds: Array.isArray(incomingPlayer?.currentSubscriptionAttendanceIds)
    ? incomingPlayer.currentSubscriptionAttendanceIds
    : (fallbackPlayer?.currentSubscriptionAttendanceIds || []),
  currentSubscriptionExcludedAttendanceIds: Array.isArray(incomingPlayer?.currentSubscriptionExcludedAttendanceIds)
    ? incomingPlayer.currentSubscriptionExcludedAttendanceIds
    : (fallbackPlayer?.currentSubscriptionExcludedAttendanceIds || []),
  packageName: authoritativeField(incomingPlayer, fallbackPlayer, 'packageName', ''),
  packageClasses: authoritativeField(incomingPlayer, fallbackPlayer, 'packageClasses', 0),
  packageHours: authoritativeField(incomingPlayer, fallbackPlayer, 'packageHours', 0),
  subscriptionScheduleMode: authoritativeField(incomingPlayer, fallbackPlayer, 'subscriptionScheduleMode', 'auto'),
  subscriptionCustomDays: Array.isArray(incomingPlayer?.subscriptionCustomDays)
    ? incomingPlayer.subscriptionCustomDays
    : (fallbackPlayer?.subscriptionCustomDays || []),
  payment: authoritativeField(incomingPlayer, fallbackPlayer, 'payment', 0),
  skillLevels: incomingPlayer?.skillLevels && typeof incomingPlayer.skillLevels === 'object'
    ? { ...emptySkillLevels(), ...incomingPlayer.skillLevels }
    : getSkillLevels(fallbackPlayer),
  makeupClassesNote: authoritativeField(incomingPlayer, fallbackPlayer, 'makeupClassesNote', ''),
  noteUpdatedAt: authoritativeField(incomingPlayer, fallbackPlayer, 'noteUpdatedAt', null),
  paymentRemainingAmount: authoritativeField(incomingPlayer, fallbackPlayer, 'paymentRemainingAmount', 0),
  attendancePresentCount: authoritativeField(incomingPlayer, fallbackPlayer, 'attendancePresentCount', 0),
  attendanceGroupId: authoritativeField(incomingPlayer, fallbackPlayer, 'attendanceGroupId'),
  todayAttendance: authoritativeField(incomingPlayer, fallbackPlayer, 'todayAttendance', null),
  subscriptionId: incomingPlayer?.subscriptionId && typeof incomingPlayer.subscriptionId === 'object'
    ? {
      ...(fallbackPlayer?.subscriptionId && typeof fallbackPlayer.subscriptionId === 'object' ? fallbackPlayer.subscriptionId : {}),
      ...incomingPlayer.subscriptionId
    }
    : authoritativeField(incomingPlayer, fallbackPlayer, 'subscriptionId'),
  status: authoritativeField(incomingPlayer, fallbackPlayer, 'status', 'active'),
  subscriptionNeedsAttention: typeof incomingPlayer?.subscriptionNeedsAttention === 'boolean'
    ? incomingPlayer.subscriptionNeedsAttention
    : Boolean(fallbackPlayer?.subscriptionNeedsAttention)
});

const formatCompactMoney = (value) => Number(value || 0).toLocaleString('en-US');
const getPlayerAge = (dateOfBirth) => {
  if (!dateOfBirth) return '';
  const birthDate = new Date(dateOfBirth);
  if (Number.isNaN(birthDate.getTime())) return '';
  const today = new Date();
  let age = today.getFullYear() - birthDate.getFullYear();
  const monthDiff = today.getMonth() - birthDate.getMonth();
  if (monthDiff < 0 || (monthDiff === 0 && today.getDate() < birthDate.getDate())) age -= 1;
  return age >= 0 ? age : '';
};

const getAttendanceMoneyState = (value) => {
  const amount = Number(value || 0);
  if (amount > 0) {
    return { label: `Due ${formatCompactMoney(amount)}`, className: 'attendance-money-due' };
  }
  if (amount < 0) {
    return { label: `Credit ${formatCompactMoney(Math.abs(amount))}`, className: 'attendance-money-due is-credit' };
  }
  return null;
};

const isPlayerSubscriptionExpired = isAttendanceSubscriptionExpired;

const getSnapshotGroups = (player) => {
  if (Array.isArray(player?.groupIds) && player.groupIds.length) {
    return player.groupIds
      .map((group) => ({
        _id: group?._id || group,
        name: group?.name || ''
      }))
      .filter((group) => group._id);
  }

  if (player?.groupId) {
    return [{
      _id: player.groupId,
      name: player.groupName || ''
    }];
  }

  return [];
};

const mapSnapshotPlayerToAttendancePlayer = (player) => {
  const groups = getSnapshotGroups(player);
  const firstGroup = groups[0] || null;

  return {
    _id: player._id,
    fullName: player.fullName || '',
    dateOfBirth: player.dateOfBirth || null,
    parentId: (player.parentId || player.parentName) ? {
      _id: player.parentId || '',
      name: player.parentName || ''
    } : null,
    parentPhone: player.parentPhone || '',
    programId: player.programId ? {
      _id: player.programId,
      name: player.programName || ''
    } : null,
    coachId: player.coachId ? {
      _id: player.coachId,
      name: player.coachName || ''
    } : null,
    subscriptionId: player.subscriptionId || '',
    groupId: firstGroup ? { ...firstGroup } : null,
    groupIds: groups.map((group) => ({ ...group })),
    level: player.level || '',
    skillLevels: getSkillLevels(player),
    startDate: player.startDate || null,
    endDate: player.endDate || null,
    packageName: player.packageName || '',
    packageClasses: Number(player.packageClasses || 0),
    packageHours: Number(player.packageHours || 0),
    subscriptionScheduleMode: player.subscriptionScheduleMode === 'custom' ? 'custom' : 'auto',
    subscriptionCustomDays: Array.isArray(player.subscriptionCustomDays) ? player.subscriptionCustomDays.map(Number) : [],
    payment: Number(player.payment || 0),
    previousDueBalance: Number(player.previousDueBalance || 0),
    dueAdjustment: Number(player.dueAdjustment || 0),
    note: decodeDisplayText(player.note),
    makeupClassesNote: decodeDisplayText(player.makeupClassesNote),
    freezeNote: decodeDisplayText(player.freezeNote),
    status: player.status || '',
    profileImage: player.profileImage || '',
    createdAt: player.createdAt || null
  };
};

const AttendancePage = () => {
  const [groupColumns, setGroupColumns] = useState([]);
  const [selectedPlayer, setSelectedPlayer] = useState(null);
  const [selectedPlayerAttendanceHistory, setSelectedPlayerAttendanceHistory] = useState([]);
  const [selectedPlayerSubscriptionHistory, setSelectedPlayerSubscriptionHistory] = useState([]);
  const [openSubscriptionHistoryKey, setOpenSubscriptionHistoryKey] = useState('');
  const [previewProfileImage, setPreviewProfileImage] = useState('');
  const [showSelectedPlayerAttendanceHistory, setShowSelectedPlayerAttendanceHistory] = useState(false);
  const [editingAttendanceHistoryId, setEditingAttendanceHistoryId] = useState(null);
  const [pendingAttendanceHistoryId, setPendingAttendanceHistoryId] = useState(null);
  const [dueAdjustmentForm, setDueAdjustmentForm] = useState('');
  const [isSavingDueAdjustment, setIsSavingDueAdjustment] = useState(false);
  const [dueAdjustmentStatus, setDueAdjustmentStatus] = useState(null);
  const [isEditingSelectedPlayer, setIsEditingSelectedPlayer] = useState(false);
  const [selectedPlayerForm, setSelectedPlayerForm] = useState(null);
  const [showUnsavedExitConfirm, setShowUnsavedExitConfirm] = useState(false);
  const [pendingFrozenVisibilitySave, setPendingFrozenVisibilitySave] = useState(null);
  const [showSubscriptionModal, setShowSubscriptionModal] = useState(false);
  const [showLevelModal, setShowLevelModal] = useState(false);
  const [showPlayerMessageModal, setShowPlayerMessageModal] = useState(false);
  const [playerMessageForm, setPlayerMessageForm] = useState({ title: '', message: '' });
  const [playerMessageSavedMessages, setPlayerMessageSavedMessages] = useState([]);
  const [playerMessageStatus, setPlayerMessageStatus] = useState('');
  const [isLoadingPlayerMessages, setIsLoadingPlayerMessages] = useState(false);
  const [isSendingPlayerMessage, setIsSendingPlayerMessage] = useState(false);
  const [levelForm, setLevelForm] = useState(emptySkillLevels);
  const [levelMessage, setLevelMessage] = useState('');
  const [isSavingLevel, setIsSavingLevel] = useState(false);
  const [isSubscriptionGroupPickerOpen, setIsSubscriptionGroupPickerOpen] = useState(false);
  const [subscriptionForm, setSubscriptionForm] = useState({
    startDate: '',
    endDate: '',
    groupIds: [],
    scheduleMode: 'auto',
    customDays: [],
    customClasses: ''
  });
  const [subscriptionMessage, setSubscriptionMessage] = useState('');
  const [isSavingSubscription, setIsSavingSubscription] = useState(false);
  const [pendingSelectedPlayerMutation, setPendingSelectedPlayerMutation] = useState('');
  const [editParents, setEditParents] = useState([]);
  const [editGroups, setEditGroups] = useState([]);
  const [packageOptions, setPackageOptions] = useState([]);
  const [selectedSummaryGroup, setSelectedSummaryGroup] = useState(null);
  const [message, setMessage] = useState('');
  const [isLoading, setIsLoading] = useState(true);
  const [marksLoading, setMarksLoading] = useState(false);
  const [boardLoadError, setBoardLoadError] = useState('');
  const { states: loadStates, load: loadSection } = useSectionLoader();
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [hoveredSummaryGroup, setHoveredSummaryGroup] = useState(null);
  const [search, setSearch] = useState('');
  const [selectedAttendanceDate, setSelectedAttendanceDate] = useState(() => getLocalDateValue());
  const [draggedGroupId, setDraggedGroupId] = useState(null);
  const [dragOverGroupId, setDragOverGroupId] = useState(null);
  const [touchDragPreview, setTouchDragPreview] = useState(null);
  const [isCoarsePointerDevice, setIsCoarsePointerDevice] = useState(false);
  const [pendingAttendanceKeys, setPendingAttendanceKeys] = useState([]);
  const attendanceBoardRef = useRef(null);
  const chat = useOutlet();
  const inChat = Boolean(chat);
  const chatLinkRef = useRef(null);
  const pagePosition = useRef(null);

  // Keep the board and player dialog mounted so each scroll container keeps its place.
  useLayoutEffect(() => {
    if (inChat) {
      window.scrollTo(0, 0);
    } else if (pagePosition.current) {
      window.scrollTo(pagePosition.current.x, pagePosition.current.y);
      chatLinkRef.current?.focus({ preventScroll: true });
      pagePosition.current = null;
    }
  }, [inChat]);
  const attendanceLoadRequestIdRef = useRef(0);
  const attendanceBoardRevisionRef = useRef(0);
  const groupColumnsRef = useRef([]);
  const loadedAttendanceDateRef = useRef('');
  const touchHoldTimeoutRef = useRef(null);
  const draggedGroupIdRef = useRef(null);
  const dragOverGroupIdRef = useRef(null);
  const pointerDragActiveRef = useRef(false);
  const activePointerIdRef = useRef(null);
  const dragStartRectRef = useRef(null);
  const pointerHoldGroupIdRef = useRef(null);
  const pointerStartPointRef = useRef(null);
  const attendanceDateInputRef = useRef(null);
  const pendingAttendanceKeysRef = useRef(new Set());
  const attendanceActionSequenceRef = useRef(0);
  const latestAttendanceActionRef = useRef(new Map());
  const localAttendanceOverridesRef = useRef(new Map());
  const localPlayerOverridesRef = useRef(new Map());
  const playerAttendanceRefreshRequestIdRef = useRef(new Map());
  const subscriptionSaveSequenceRef = useRef(0);
  const pendingAttendanceHistoryIdRef = useRef(null);
  const didRunInitialAttendanceLoadRef = useRef(false);
  const selectedPlayerRef = useRef(null);
  const selectedPlayerFormDirtyRef = useRef(false);
  const selectedPlayerImageDirtyRef = useRef(false);
  const selectedPlayerLoadRequestIdRef = useRef(0);
  const selectedPlayerEditRequestIdRef = useRef(0);
  const selectedPlayerMutationSequenceRef = useRef(0);
  const pendingSelectedPlayerMutationRef = useRef('');
  const { language, t } = useLanguage();
  const [todayDateValue, setTodayDateValue] = useState(() => getLocalDateValue());
  useEffect(() => {
    let timer;
    const syncDay = () => {
      clearTimeout(timer);
      const now = new Date();
      setTodayDateValue(getLocalDateValue(now));
      const midnight = new Date(now);
      midnight.setHours(24, 0, 0, 0);
      timer = setTimeout(syncDay, midnight - now + 100);
    };
    syncDay();
    document.addEventListener('visibilitychange', syncDay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', syncDay);
    };
  }, []);
  const attendanceRangeStartValue = getAttendanceRangeStartValue();
  const isViewingToday = selectedAttendanceDate === todayDateValue;
  const isAttendanceDateOutOfRange = selectedAttendanceDate < attendanceRangeStartValue || selectedAttendanceDate > todayDateValue;
  const isAttendanceBoardTransitioning = !isAttendanceDateOutOfRange && isLoading;

  const getLocalAttendanceOverrideKey = (date, playerId, groupId) => `${date}:${getEntityId(playerId)}:${getEntityId(groupId)}`;

  const setLocalAttendanceOverride = (date, playerId, groupId, record) => {
    const key = getLocalAttendanceOverrideKey(date, playerId, groupId);
    localAttendanceOverridesRef.current.set(key, {
      date,
      playerId: getEntityId(playerId),
      groupId: getEntityId(groupId),
      record,
      expiresAt: Date.now() + LOCAL_ATTENDANCE_OVERRIDE_TTL_MS
    });
  };

  const isMatchingAttendanceRecord = (first, second) => (
    first
    && second
    && getEntityId(first.playerId) === getEntityId(second.playerId)
    && getEntityId(first.groupId) === getEntityId(second.groupId)
    && getDateInputValue(first.date) === getDateInputValue(second.date)
    && first.status === second.status
  );

  const getActiveAttendanceOverrides = () => {
    const activeOverrides = [];
    localAttendanceOverridesRef.current.forEach((override, key) => {
      if (!override || override.expiresAt <= Date.now()) {
        localAttendanceOverridesRef.current.delete(key);
        return;
      }
      activeOverrides.push([key, override]);
    });
    return activeOverrides;
  };

  const applyLocalAttendanceOverrides = (records, date) => {
    const recordsByKey = new Map((records || []).map((record) => [
      getLocalAttendanceOverrideKey(date, record.playerId, record.groupId),
      record
    ]));
    getActiveAttendanceOverrides().forEach(([key, override]) => {
      if (override.date !== date) return;
      const serverRecord = recordsByKey.get(key);
      if (override.record === null) {
        if (!serverRecord) {
          localAttendanceOverridesRef.current.delete(key);
        }
        recordsByKey.delete(key);
        return;
      }
      if (isMatchingAttendanceRecord(serverRecord, override.record)) {
        localAttendanceOverridesRef.current.delete(key);
        return;
      }
      recordsByKey.set(key, override.record);
    });
    return [...recordsByKey.values()];
  };

  const applyLocalPlayerAttendanceOverrides = (records, playerId) => {
    const rows = [...(records || [])];
    getActiveAttendanceOverrides().forEach(([key, override]) => {
      if (override.playerId !== getEntityId(playerId)) return;
      const index = rows.findIndex(record => override.record?._id
        ? getEntityId(record) === getEntityId(override.record)
        : getLocalAttendanceOverrideKey(getDateInputValue(record.date), record.playerId, record.groupId) === key);
      if (override.record === null) {
        if (index < 0) localAttendanceOverridesRef.current.delete(key);
        else rows.splice(index, 1);
      } else if (isMatchingAttendanceRecord(rows[index], override.record)) {
        localAttendanceOverridesRef.current.delete(key);
      } else if (index < 0) {
        rows.push(override.record);
      } else {
        rows[index] = override.record;
      }
    });
    return rows.sort((first, second) => new Date(second.date) - new Date(first.date));
  };
  const selectedAttendanceDateLabel = isViewingToday
    ? 'Today'
    : new Date(`${selectedAttendanceDate}T00:00:00`).toLocaleDateString();

  const applyTodayRecordsToGroups = (groups, todayRecords) => {
    return attachAttendanceRecords(groups, todayRecords);
  };

  const buildHistoricalGroups = (groups, playerSnapshots, snapshotDate, currentGroupsWithPlayers = []) => {
    const groupsById = new Map();
    const fallbackGroupIds = [];
    const historicalPlayerIds = new Set();
    const currentPlayerById = new Map();

    currentGroupsWithPlayers.forEach((group) => {
      group.players.forEach((player) => {
        if (!currentPlayerById.has(getEntityId(player._id))) {
          currentPlayerById.set(getEntityId(player._id), player);
        }
      });
    });

    const mergeCurrentPackageCounter = (player, groupId) => {
      const currentPlayer = currentPlayerById.get(getEntityId(player._id));
      if (!currentPlayer) {
        return {
          ...player,
          attendanceGroupId: groupId
        };
      }

      return {
        ...mergeCurrentAttendanceState(player, currentPlayer),
        fullName: currentPlayer.fullName || player.fullName,
        parentId: authoritativeField(currentPlayer, player, 'parentId'),
        parentPhone: authoritativeField(currentPlayer, player, 'parentPhone'),
        note: currentPlayer.note ?? player.note,
        makeupClassesNote: currentPlayer.makeupClassesNote ?? player.makeupClassesNote,
        freezeNote: currentPlayer.freezeNote ?? player.freezeNote,
        previousDueBalance: currentPlayer.previousDueBalance,
        dueAdjustment: currentPlayer.dueAdjustment,
        attendanceDueManual: currentPlayer.attendanceDueManual,
        paymentRemainingAmount: currentPlayer.paymentRemainingAmount,
        profileImage: authoritativeField(currentPlayer, player, 'profileImage', ''),
        attendanceGroupId: groupId,
        attendancePresentCount: currentPlayer.attendancePresentCount ?? player.attendancePresentCount,
        subscriptionId: authoritativeField(currentPlayer, player, 'subscriptionId')
      };
    };

    const ensureHistoricalGroup = (groupId, groupName = 'Historical group') => {
      if (!groupsById.has(groupId)) {
        fallbackGroupIds.push(groupId);
        groupsById.set(groupId, {
          _id: groupId,
          name: groupName,
          days: [],
          startTime: '',
          endTime: '',
          maxCapacity: '-',
          currentCount: 0,
          color: '#64748b',
          players: [],
          markedCount: 0,
          presentCount: 0
        });
      }

      return groupsById.get(groupId);
    };

    const addPlayerToGroup = (groupId, groupName, player) => {
      const targetGroup = ensureHistoricalGroup(groupId, groupName);
      const playerId = getEntityId(player);
      if (targetGroup.players.some((groupPlayer) => getEntityId(groupPlayer) === playerId)) {
        return;
      }

      targetGroup.players.push({
        ...mergeCurrentPackageCounter(player, groupId),
        groupId: { _id: groupId, name: targetGroup.name }
      });
      targetGroup.currentCount = targetGroup.players.length;
    };

    groups.forEach((group) => {
      groupsById.set(String(group._id), {
        ...group,
        players: [],
        currentCount: 0,
        markedCount: 0,
        presentCount: 0,
        color: group.color || '#2563eb'
      });
    });

    playerSnapshots
      .filter((player) => isPlayerVisibleInAttendance(player, snapshotDate))
      .forEach((player) => {
        const playerGroups = getSnapshotGroups(player);
        if (!playerGroups.length) {
          return;
        }

        const attendancePlayer = mapSnapshotPlayerToAttendancePlayer(player);
        historicalPlayerIds.add(getEntityId(attendancePlayer));
        playerGroups.forEach((snapshotGroup) => {
          const groupId = String(snapshotGroup._id);
          addPlayerToGroup(groupId, snapshotGroup.name || 'Historical group', attendancePlayer);
        });
      });

    currentGroupsWithPlayers.forEach((group) => {
      group.players
        .filter((player) => {
          return !historicalPlayerIds.has(getEntityId(player))
            && isPlayerVisibleInAttendance(player, snapshotDate);
        })
        .forEach((player) => {
          addPlayerToGroup(String(group._id), group.name || 'Historical group', player);
        });
    });

    return [
      ...groups.map((group) => groupsById.get(String(group._id))),
      ...fallbackGroupIds.map((groupId) => groupsById.get(groupId))
    ].filter(Boolean);
  };

  const rememberLocalPlayerOverride = (player) => {
    const playerId = getEntityId(player?._id);
    if (!playerId) return;
    localPlayerOverridesRef.current.set(playerId, {
      player,
      expiresAt: Date.now() + LOCAL_PLAYER_OVERRIDE_TTL_MS
    });
  };

  const applyLocalPlayerOverridesToGroups = (groups) => {
    const now = Date.now();
    const activeOverrides = [];
    localPlayerOverridesRef.current.forEach((override, playerId) => {
      if (!override?.player || override.expiresAt <= now) {
        localPlayerOverridesRef.current.delete(playerId);
        return;
      }
      activeOverrides.push(override.player);
    });

    if (!activeOverrides.length) return groups;

    let nextGroups = groups.map((group) => ({
      ...group,
      players: dedupePlayersById(group.players || [])
    }));

    activeOverrides.forEach((overridePlayer) => {
      const playerId = getEntityId(overridePlayer._id);
      const targetGroupIds = new Set(getSnapshotGroups(overridePlayer).map((group) => getEntityId(group._id)).filter(Boolean));
      const shouldUseLoadedGroups = targetGroupIds.size === 0 && !overridePlayer.isDeleted && overridePlayer.status !== 'left';
      const isVisible = isPlayerVisibleInAttendance(overridePlayer);
      let fallbackPlayer = null;

      nextGroups.forEach((group) => {
        const loadedPlayer = group.players.find((player) => getEntityId(player._id) === playerId);
        if (!fallbackPlayer && loadedPlayer) fallbackPlayer = loadedPlayer;
      });

      nextGroups = nextGroups.map((group) => {
        const groupId = getEntityId(group._id);
        const currentPlayers = group.players || [];
        const loadedPlayerIndex = currentPlayers.findIndex((player) => getEntityId(player._id) === playerId);
        const loadedPlayer = loadedPlayerIndex >= 0 ? currentPlayers[loadedPlayerIndex] : null;
        const shouldInclude = isVisible && (targetGroupIds.has(groupId) || (shouldUseLoadedGroups && Boolean(loadedPlayer)));
        let players = currentPlayers.filter((player) => getEntityId(player._id) !== playerId);

        if (shouldInclude) {
          const mergedPlayer = {
            ...loadedPlayer,
            ...mergeStablePlayerFields(overridePlayer, loadedPlayer || fallbackPlayer),
            attendancePresentCount: loadedPlayer?.attendancePresentCount ?? overridePlayer.attendancePresentCount,
            attendanceGroupId: groupId,
            todayAttendance: loadedPlayer?.todayAttendance || null
          };
          const insertAt = loadedPlayerIndex >= 0 ? loadedPlayerIndex : players.length;
          players.splice(insertAt, 0, mergedPlayer);
        }

        return {
          ...group,
          players,
          currentCount: players.length
        };
      });
    });

    return nextGroups;
  };

  const retryBoard = useRef(0);
  const flagBoardFailure = (error, message) => {
    const status = error.response?.status;
    const transient = !status || [408, 429, 500, 502, 503, 504].includes(status);
    retryBoard.current = transient ? Math.min(5, retryBoard.current + 1) : 0;
    setBoardLoadError(transient ? message + ' Reconnecting automatically…' : message);
  };

  const loadAttendanceBoard = async (options = {}) => {
    let force = Boolean(options.force);
    const silent = Boolean(options.silent);
    const date = options.date || selectedAttendanceDate;
    const viewingToday = date === todayDateValue;
    const requestId = ++attendanceLoadRequestIdRef.current;
    const startedBoardRevision = attendanceBoardRevisionRef.current;
    const loadedDateAtStart = loadedAttendanceDateRef.current;

    const currentCacheVersion = getCacheVersion();
    const hasCachedBoardForDate = attendanceBoardCache && attendanceBoardCacheDate === date && attendanceBoardCacheVersion === currentCacheVersion && (Date.now() - attendanceBoardCacheTimestamp) < ATTENDANCE_BOARD_CACHE_TTL_MS;
    if (!force && hasCachedBoardForDate) {
      setBoardLoadError('');
      setMarksLoading(false);
      const cachedBoardWithOverrides = applyLocalPlayerOverridesToGroups(attendanceBoardCache);
      attendanceBoardCache = cachedBoardWithOverrides;
      groupColumnsRef.current = cachedBoardWithOverrides;
      setGroupColumns(cachedBoardWithOverrides);
      loadedAttendanceDateRef.current = date;
      setIsLoading(false);
      setIsRefreshing(false);
      // Show the cached board immediately, then reconcile marks made at reception.
      force = true;
    }

    try {
      if (!silent && !hasCachedBoardForDate) {
        if (loadedDateAtStart !== date) {
          setIsLoading(true);
        } else {
          setIsRefreshing(true);
        }
      }
      setBoardLoadError('');
      setMarksLoading(true);
      // Show players early; attendance actions remain disabled until their marks arrive.
      const recordsRequest = fetchTodayAttendance({ date }, { force })
        .then((records) => ({ records }), (error) => ({ error }));
      const groups = await fetchAttendanceBoard({ force });
      const playerSnapshotResult = viewingToday
        ? null
        : await fetchHistorySnapshot({
          entityType: 'player',
          at: getHistorySnapshotIsoForDate(date)
        });
      const currentGroupsWithPlayers = groups.map((group) => {
          const players = dedupePlayersById(group.players)
            .filter((player) => isPlayerVisibleInAttendance(player, date));

          return {
            ...group,
            players,
            color: group.color
          };
        });
      const groupsWithPlayers = viewingToday
        ? currentGroupsWithPlayers
        : buildHistoricalGroups(groups, playerSnapshotResult?.rows || [], date, currentGroupsWithPlayers);
      const groupsWithLocalPlayers = applyLocalPlayerOverridesToGroups(groupsWithPlayers);
      if (requestId === attendanceLoadRequestIdRef.current && loadedDateAtStart !== date
        && attendanceBoardRevisionRef.current === startedBoardRevision) {
        groupColumnsRef.current = groupsWithLocalPlayers;
        setGroupColumns(groupsWithLocalPlayers);
        setIsLoading(false);
      }
      const recordsResult = await recordsRequest;
      if (recordsResult.error) throw recordsResult.error;
      const todayRecords = recordsResult.records;
      const groupsWithTodayAttendance = applyTodayRecordsToGroups(groupsWithLocalPlayers, applyLocalAttendanceOverrides(todayRecords, date));
      if (requestId !== attendanceLoadRequestIdRef.current) {
        return groupColumnsRef.current;
      }
      if (loadedDateAtStart === date && attendanceBoardRevisionRef.current !== startedBoardRevision) {
        return groupColumnsRef.current;
      }

      retryBoard.current = 0;
      attendanceBoardCache = groupsWithTodayAttendance;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = date;
      attendanceBoardCacheVersion = getCacheVersion();
      groupColumnsRef.current = groupsWithTodayAttendance;
      setGroupColumns(groupsWithTodayAttendance);
      loadedAttendanceDateRef.current = date;
      if (!silent) setMessage(`${date === todayDateValue ? 'Today' : new Date(`${date}T00:00:00`).toLocaleDateString()} attendance loaded`);
      return groupsWithTodayAttendance;
    } catch (err) {
      if (requestId === attendanceLoadRequestIdRef.current) {
        setMessage(err.response?.data?.message || 'Unable to load attendance board');
        flagBoardFailure(err, 'Unable to load attendance board.');
      }
      return groupColumnsRef.current;
    } finally {
      if (requestId === attendanceLoadRequestIdRef.current) setMarksLoading(false);
      if (!silent && requestId === attendanceLoadRequestIdRef.current) {
        setIsLoading(false);
        setIsRefreshing(false);
      }
    }
  };

  useEffect(() => {
    loadAttendanceBoard({ date: selectedAttendanceDate });
  }, []);

  useEffect(() => {
    if (!boardLoadError || !retryBoard.current || marksLoading || isAttendanceDateOutOfRange) return;
    let timer;
    let started = false;
    const recover = () => {
      if (started) return;
      clearTimeout(timer);
      if (document.hidden || !navigator.onLine || pendingAttendanceKeysRef.current.size) {
        timer = setTimeout(recover, 4000);
        return;
      }
      started = true;
      loadAttendanceBoard({ date: selectedAttendanceDate, force: true, silent: true });
    };
    timer = setTimeout(recover, Math.min(30000, 2000 * 2 ** (retryBoard.current - 1)));
    window.addEventListener('online', recover);
    document.addEventListener('visibilitychange', recover);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('online', recover);
      document.removeEventListener('visibilitychange', recover);
    };
  }, [boardLoadError, marksLoading, selectedAttendanceDate, isAttendanceDateOutOfRange]);

  useEffect(() => {
    const refreshOnReturn = () => {
      if (document.hidden || boardLoadError || isAttendanceDateOutOfRange || selectedPlayerRef.current
        || pendingAttendanceKeysRef.current.size || pendingSelectedPlayerMutationRef.current
        || pendingAttendanceHistoryIdRef.current || loadedAttendanceDateRef.current !== selectedAttendanceDate
        || isRefreshing || marksLoading) return;
      loadAttendanceBoard({ date: selectedAttendanceDate, force: true, silent: true });
    };
    window.addEventListener('focus', refreshOnReturn);
    return () => window.removeEventListener('focus', refreshOnReturn);
  }, [selectedAttendanceDate, isAttendanceDateOutOfRange, isRefreshing, marksLoading, boardLoadError]);

  useEffect(() => {
    groupColumnsRef.current = groupColumns;
    setSelectedSummaryGroup((currentGroup) => (
      currentGroup
        ? (groupColumns.find((group) => getEntityId(group._id) === getEntityId(currentGroup._id)) || null)
        : currentGroup
    ));
  }, [groupColumns]);

  useEffect(() => {
    selectedPlayerRef.current = selectedPlayer;
  }, [selectedPlayer]);

  useEffect(() => {
    if (isAttendanceDateOutOfRange) {
      attendanceLoadRequestIdRef.current += 1;
      loadedAttendanceDateRef.current = '';
      setGroupColumns([]);
      setIsLoading(false);
      setIsRefreshing(false);
      setMessage('Out of range (maximum range is 3 months)');
      setMarksLoading(false);
      setBoardLoadError('');
      return;
    }

    if (!didRunInitialAttendanceLoadRef.current) {
      didRunInitialAttendanceLoadRef.current = true;
      return;
    }

    loadAttendanceBoard({ force: true, date: selectedAttendanceDate });
  }, [selectedAttendanceDate]);

  useEffect(() => {
    if (typeof window === 'undefined') {
      return undefined;
    }

    const mediaQuery = window.matchMedia('(hover: none) and (pointer: coarse)');
    const updateTouchDeviceState = () => {
      setIsCoarsePointerDevice(mediaQuery.matches);
    };

    updateTouchDeviceState();
    if (typeof mediaQuery.addEventListener === 'function') {
      mediaQuery.addEventListener('change', updateTouchDeviceState);
      return () => mediaQuery.removeEventListener('change', updateTouchDeviceState);
    }

    mediaQuery.addListener(updateTouchDeviceState);
    return () => mediaQuery.removeListener(updateTouchDeviceState);
  }, []);

  useEffect(() => {
    draggedGroupIdRef.current = draggedGroupId;
  }, [draggedGroupId]);

  useEffect(() => {
    dragOverGroupIdRef.current = dragOverGroupId;
  }, [dragOverGroupId]);

  useEffect(() => {
    const cancelPointerDrag = () => {
      clearTouchHold();
      pointerDragActiveRef.current = false;
      activePointerIdRef.current = null;
      dragStartRectRef.current = null;
      pointerHoldGroupIdRef.current = null;
      pointerStartPointRef.current = null;
      document.body.classList.remove('attendance-touch-dragging');
      setDraggedGroupId(null);
      setDragOverGroupId(null);
      setTouchDragPreview(null);
    };

    const handleWindowPointerMove = (event) => {
      if ((event.pointerType !== 'touch' && event.pointerType !== 'pen') || activePointerIdRef.current !== event.pointerId) {
        return;
      }

      if (touchHoldTimeoutRef.current && pointerStartPointRef.current) {
        const deltaX = Math.abs(event.clientX - pointerStartPointRef.current.x);
        const deltaY = Math.abs(event.clientY - pointerStartPointRef.current.y);
        if (deltaX > 18 || deltaY > 18) {
          clearTouchHold();
          activePointerIdRef.current = null;
          dragStartRectRef.current = null;
          pointerHoldGroupIdRef.current = null;
          pointerStartPointRef.current = null;
        }
      }

      if (!pointerDragActiveRef.current) {
        return;
      }

      event.preventDefault();
      if (dragStartRectRef.current && pointerStartPointRef.current) {
        setTouchDragPreview({
          x: dragStartRectRef.current.left + (event.clientX - pointerStartPointRef.current.x),
          y: dragStartRectRef.current.top + (event.clientY - pointerStartPointRef.current.y),
          width: dragStartRectRef.current.width,
          height: dragStartRectRef.current.height
        });
      }
      autoScrollBoard(event.clientX);
      const hoveredGroupId = findTouchedGroupId({ clientX: event.clientX, clientY: event.clientY });
      if (hoveredGroupId && hoveredGroupId !== dragOverGroupIdRef.current) {
        setDragOverGroupId(hoveredGroupId);
      }
    };

    const handleWindowPointerUp = async (event) => {
      if ((event.pointerType !== 'touch' && event.pointerType !== 'pen') || activePointerIdRef.current !== event.pointerId) {
        return;
      }

      clearTouchHold();

      if (!pointerDragActiveRef.current) {
        activePointerIdRef.current = null;
        dragStartRectRef.current = null;
        pointerHoldGroupIdRef.current = null;
        pointerStartPointRef.current = null;
        return;
      }

      const sourceGroupId = draggedGroupIdRef.current;
      const targetGroupId = dragOverGroupIdRef.current;
      cancelPointerDrag();

      if (sourceGroupId && targetGroupId && sourceGroupId !== targetGroupId) {
        await commitReorder(sourceGroupId, targetGroupId);
      }
    };

    const handleWindowPointerCancel = () => {
      cancelPointerDrag();
    };

    window.addEventListener('pointermove', handleWindowPointerMove, { passive: false });
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerCancel);

    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerCancel);
    };
  }, [groupColumns]);

  const reorderGroups = (items, fromGroupId, toGroupId) => {
    const nextItems = [...items];
    const fromIndex = nextItems.findIndex((group) => group._id === fromGroupId);
    const toIndex = nextItems.findIndex((group) => group._id === toGroupId);

    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) {
      return items;
    }

    const [movedGroup] = nextItems.splice(fromIndex, 1);
    nextItems.splice(toIndex, 0, movedGroup);
    return nextItems;
  };

  const handleDragStart = (event, groupId) => {
    draggedGroupIdRef.current = groupId;
    dragOverGroupIdRef.current = groupId;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', groupId);
    }
    setDraggedGroupId(groupId);
    setDragOverGroupId(groupId);
  };

  const handleDragOver = (event, groupId) => {
    event.preventDefault();
    if (event.dataTransfer) {
      event.dataTransfer.dropEffect = 'move';
    }
    autoScrollBoard(event.clientX);
    if (dragOverGroupId !== groupId) {
      dragOverGroupIdRef.current = groupId;
      setDragOverGroupId(groupId);
    }
  };

  const commitReorder = async (fromGroupId, targetGroupId) => {
    if (!fromGroupId || fromGroupId === targetGroupId) {
      return;
    }

    const previousGroups = groupColumns;
    const reorderedGroups = reorderGroups(groupColumns, fromGroupId, targetGroupId);
    attendanceBoardRevisionRef.current += 1;
    setGroupColumns(reorderedGroups);
      attendanceBoardCache = reorderedGroups;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = selectedAttendanceDate;
      attendanceBoardCacheVersion = getCacheVersion();

    try {
      await reorderGroupsRequest(reorderedGroups.map((group) => group._id));
      setMessage('Group order updated');
    } catch (err) {
      attendanceBoardRevisionRef.current += 1;
      setGroupColumns(previousGroups);
      attendanceBoardCache = previousGroups;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = selectedAttendanceDate;
      attendanceBoardCacheVersion = getCacheVersion();
      setMessage(err.response?.data?.message || 'Unable to update group order');
    }
  };

  const handleDrop = async (event, targetGroupId) => {
    event.preventDefault();
    const sourceGroupId = event.dataTransfer?.getData('text/plain') || draggedGroupIdRef.current || draggedGroupId;

    if (!sourceGroupId || sourceGroupId === targetGroupId) {
      draggedGroupIdRef.current = null;
      dragOverGroupIdRef.current = null;
      setDraggedGroupId(null);
      setDragOverGroupId(null);
      return;
    }

    draggedGroupIdRef.current = null;
    dragOverGroupIdRef.current = null;
    setDraggedGroupId(null);
    setDragOverGroupId(null);
    await commitReorder(sourceGroupId, targetGroupId);
  };

  const handleDragEnd = () => {
    draggedGroupIdRef.current = null;
    dragOverGroupIdRef.current = null;
    setDraggedGroupId(null);
    setDragOverGroupId(null);
  };

  const clearTouchHold = () => {
    if (touchHoldTimeoutRef.current) {
      clearTimeout(touchHoldTimeoutRef.current);
      touchHoldTimeoutRef.current = null;
    }
  };

  const findTouchedGroupId = (touch) => {
    const touchedElement = document.elementFromPoint(touch.clientX, touch.clientY);
    return touchedElement?.closest('[data-group-id]')?.getAttribute('data-group-id') || null;
  };

  const autoScrollBoard = (clientX) => {
    const boardElement = attendanceBoardRef.current;
    if (!boardElement) {
      return;
    }

    const boardRect = boardElement.getBoundingClientRect();
    const edgeThreshold = 72;
    const scrollStep = 18;

    if (clientX < boardRect.left + edgeThreshold) {
      boardElement.scrollBy({ left: -scrollStep, behavior: 'auto' });
    } else if (clientX > boardRect.right - edgeThreshold) {
      boardElement.scrollBy({ left: scrollStep, behavior: 'auto' });
    }
  };

  const getGroupStyle = (group) => {
    if (!isCoarsePointerDevice || draggedGroupId !== group._id || !touchDragPreview) {
      return { '--group-color': group.color };
    }

    return {
      '--group-color': group.color,
      position: 'fixed',
      left: `${touchDragPreview.x}px`,
      top: `${touchDragPreview.y}px`,
      width: `${touchDragPreview.width}px`,
      height: `${touchDragPreview.height}px`,
      zIndex: 1200,
      pointerEvents: 'none',
      transform: 'rotate(1deg) scale(0.98)',
      opacity: 0.96
    };
  };

  const handlePointerDown = (event, groupId) => {
    if (event.pointerType !== 'touch' && event.pointerType !== 'pen') {
      return;
    }

    clearTouchHold();
    activePointerIdRef.current = event.pointerId;
    pointerHoldGroupIdRef.current = groupId;
    pointerStartPointRef.current = { x: event.clientX, y: event.clientY };
    dragStartRectRef.current = event.currentTarget.closest('[data-group-id]')?.getBoundingClientRect() || null;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    touchHoldTimeoutRef.current = setTimeout(() => {
      const activeRect = event.currentTarget.closest('[data-group-id]')?.getBoundingClientRect();
      dragStartRectRef.current = activeRect || dragStartRectRef.current;
      pointerDragActiveRef.current = true;
      document.body.classList.add('attendance-touch-dragging');
      setDraggedGroupId(groupId);
      setDragOverGroupId(groupId);
      if (dragStartRectRef.current) {
        setTouchDragPreview({
          x: dragStartRectRef.current.left,
          y: dragStartRectRef.current.top,
          width: dragStartRectRef.current.width,
          height: dragStartRectRef.current.height
        });
      }
      setMessage('Drag the group to a new position');
    }, 450);
  };

  const setPlayerAttendanceInBoard = (playerId, targetGroupId, attendance, attendanceUsage = null) => {
    attendanceBoardRevisionRef.current += 1;
    setGroupColumns((currentGroups) => {
      const currentPlayerRecords = currentGroups
        .flatMap((group) => group.players
          .filter((player) => player._id === playerId)
          .map((player) => ({ player, groupId: getEntityId(group._id) })));
      const targetPlayerRecord = currentPlayerRecords
        .find((item) => item.groupId === getEntityId(targetGroupId))?.player || null;
      const nextPresentCount = countAfterMark(targetPlayerRecord || currentPlayerRecords[0]?.player, attendance, attendanceUsage);

      const nextGroups = currentGroups.map((group) => {
        let changed = false;
        const nextPlayers = dedupePlayersById(group.players).map((player) => {
          if (player._id !== playerId) {
            return player;
          }

          changed = true;
          const isTargetGroup = getEntityId(group._id) === getEntityId(targetGroupId);
          const nextAttendance = targetGroupId && isTargetGroup ? attendance : player.todayAttendance;
          const clearedAttendance = !attendance && (!targetGroupId || isTargetGroup) ? null : nextAttendance;
          const nextPlayerPresentCount = nextPresentCount;
          const authoritativeUsedSessions = Number(attendanceUsage?.usedSessions);
          const authoritativeRemainingSessions = Number(attendanceUsage?.remainingSessions);
          const subscription = player.subscriptionId && typeof player.subscriptionId === 'object'
            ? {
              ...player.subscriptionId,
              usedSessions: Number.isFinite(authoritativeUsedSessions)
                ? authoritativeUsedSessions
                : player.subscriptionId.usedSessions,
              remainingSessions: Number.isFinite(authoritativeRemainingSessions)
                ? authoritativeRemainingSessions
                : player.subscriptionId.remainingSessions
            }
            : player.subscriptionId;

          return {
            ...player,
            subscriptionId: subscription,
            attendancePresentCount: nextPlayerPresentCount,
            todayAttendance: clearedAttendance
          };
        });

        if (!changed) {
          return group;
        }

        const markedCount = nextPlayers.filter((item) => Boolean(item.todayAttendance)).length;
        const presentCount = nextPlayers.filter((item) => item.todayAttendance?.status === 'present').length;

        return {
          ...group,
          players: nextPlayers,
          markedCount,
          presentCount
        };
      });

      attendanceBoardCache = nextGroups;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = selectedAttendanceDate;
      attendanceBoardCacheVersion = getCacheVersion();
      groupColumnsRef.current = nextGroups;
      return nextGroups;
    });
  };

  const setAttendanceActionPending = (key, isPending) => {
    const nextKeys = new Set(pendingAttendanceKeysRef.current);
    if (isPending) {
      nextKeys.add(key);
    } else {
      nextKeys.delete(key);
    }
    pendingAttendanceKeysRef.current = nextKeys;
    setPendingAttendanceKeys([...nextKeys]);
  };

  const getAttendanceActionKey = playerId => getEntityId(playerId);

  const isAttendanceActionPending = (playerId, groupId) => pendingAttendanceKeys.includes(getAttendanceActionKey(playerId, groupId));

  const getAttendancePlayerFromBoard = (groups, playerId, groupId) => groups
    .find((group) => getEntityId(group._id) === getEntityId(groupId))
    ?.players.find((currentPlayer) => getEntityId(currentPlayer._id) === getEntityId(playerId)) || null;

  const patchPlayerInAttendanceBoard = (updatedPlayer, attendanceRecords = null, fallbackGroupId = '') => {
    if (!updatedPlayer?._id) {
      return;
    }

    attendanceBoardRevisionRef.current += 1;
    setGroupColumns((currentGroups) => {
      const playerId = getEntityId(updatedPlayer._id);
      const attendanceByGroupId = new Map();
      const existingPlayerByGroupId = new Map();
      const targetGroups = getSnapshotGroups(updatedPlayer);
      const targetGroupIds = new Set(targetGroups.map((group) => getEntityId(group._id)).filter(Boolean));
      const isVisibleForSelectedDate = isPlayerVisibleInAttendance(updatedPlayer);
      const hasAttendanceOverride = Array.isArray(attendanceRecords);
      const selectedDateRecords = hasAttendanceOverride
        ? attendanceRecords.filter((record) => getDateInputValue(record.date) === selectedAttendanceDate)
        : [];
      const overrideAttendanceByGroupId = new Map();
      selectedDateRecords.forEach((record) => {
        overrideAttendanceByGroupId.set(getEntityId(record.groupId), record);
      });
      if (hasAttendanceOverride && fallbackGroupId && !overrideAttendanceByGroupId.has(getEntityId(fallbackGroupId))) {
        overrideAttendanceByGroupId.set(getEntityId(fallbackGroupId), null);
      }

      currentGroups.forEach((group) => {
        const groupId = getEntityId(group._id);
        const existingPlayer = group.players.find((player) => getEntityId(player._id) === playerId);
        if (existingPlayer) {
          existingPlayerByGroupId.set(groupId, existingPlayer);
          if (existingPlayer.todayAttendance) {
            attendanceByGroupId.set(groupId, existingPlayer.todayAttendance);
          }
        }
      });
      const existingPlayerAnyGroup = Array.from(existingPlayerByGroupId.values())[0] || null;

      const nextGroups = currentGroups.map((group) => {
        const groupId = getEntityId(group._id);
        const recordedAttendance = hasAttendanceOverride
          ? overrideAttendanceByGroupId.get(groupId)
          : attendanceByGroupId.get(groupId);
        const shouldIncludePlayer = isVisibleForSelectedDate && (targetGroupIds.has(groupId) || Boolean(recordedAttendance));
        const groupInfo = targetGroups.find((targetGroup) => getEntityId(targetGroup._id) === groupId);
        const cleanPlayers = dedupePlayersById(group.players);
        const existingPlayerIndex = cleanPlayers.findIndex((player) => getEntityId(player._id) === playerId);
        const existingPlayer = existingPlayerByGroupId.get(groupId);
        let nextPlayers = cleanPlayers.filter((player) => getEntityId(player._id) !== playerId);

        if (shouldIncludePlayer) {
          const stablePlayer = mergeStablePlayerFields(updatedPlayer, existingPlayer || existingPlayerAnyGroup);
          const patchedPlayer = {
            ...existingPlayer,
            ...stablePlayer,
            attendanceGroupId: groupId,
            attendancePresentCount: stablePlayer.attendancePresentCount
              ?? existingPlayer?.attendancePresentCount
              ?? existingPlayerAnyGroup?.attendancePresentCount,
            groupId: groupInfo ? { ...groupInfo } : stablePlayer.groupId,
            todayAttendance: hasAttendanceOverride
              ? (overrideAttendanceByGroupId.get(groupId) || null)
              : (attendanceByGroupId.get(groupId) || null)
          };
          if (existingPlayerIndex >= 0) {
            nextPlayers.splice(existingPlayerIndex, 0, patchedPlayer);
          } else {
            nextPlayers = [...nextPlayers, patchedPlayer];
          }
        }

        return {
          ...group,
          players: nextPlayers,
          currentCount: nextPlayers.length,
          markedCount: nextPlayers.filter((player) => Boolean(player.todayAttendance)).length,
          presentCount: nextPlayers.filter((player) => player.todayAttendance?.status === 'present').length
        };
      });

      attendanceBoardCache = nextGroups;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = selectedAttendanceDate;
      attendanceBoardCacheVersion = getCacheVersion();
      groupColumnsRef.current = nextGroups;
      return nextGroups;
    });
  };

  const syncPlayerInAttendanceBoard = (updatedPlayer, attendanceRecords = null, fallbackGroupId = '') => {
    const playerId = getEntityId(updatedPlayer?._id);
    const existingOverride = localPlayerOverridesRef.current.get(playerId);
    if (existingOverride?.player && existingOverride.expiresAt > Date.now()) {
      localPlayerOverridesRef.current.set(playerId, {
        player: mergeStablePlayerFields(updatedPlayer, existingOverride.player),
        expiresAt: Date.now() + LOCAL_PLAYER_OVERRIDE_TTL_MS
      });
    }
    patchPlayerInAttendanceBoard(updatedPlayer, attendanceRecords, fallbackGroupId);
  };

  const patchExistingPlayerInAttendanceBoard = (updatedPlayer) => {
    if (!updatedPlayer?._id) return;

    rememberLocalPlayerOverride(updatedPlayer);
    attendanceBoardRevisionRef.current += 1;
    setGroupColumns((currentGroups) => {
      const playerId = getEntityId(updatedPlayer._id);
      const nextGroups = currentGroups.map((group) => ({
        ...group,
        players: group.players.map((player) => {
          if (getEntityId(player._id) !== playerId) return player;
          const stablePlayer = mergeStablePlayerFields(updatedPlayer, player);
          return {
            ...player,
            ...stablePlayer,
            groupId: stablePlayer.groupId,
            groupIds: stablePlayer.groupIds,
            attendanceGroupId: stablePlayer.attendanceGroupId || player.attendanceGroupId || getEntityId(group._id),
            attendancePresentCount: stablePlayer.attendancePresentCount ?? player.attendancePresentCount,
            todayAttendance: player.todayAttendance
          };
        })
      }));

      attendanceBoardCache = nextGroups;
      attendanceBoardCacheTimestamp = Date.now();
      attendanceBoardCacheDate = selectedAttendanceDate;
      attendanceBoardCacheVersion = getCacheVersion();
      groupColumnsRef.current = nextGroups;
      return nextGroups;
    });
  };

  const isSelectedPlayerOpen = (playerId) => getEntityId(selectedPlayerRef.current?._id) === getEntityId(playerId);

  const setSelectedPlayerIfOpen = (player, { updateForm = true } = {}) => {
    if (!isSelectedPlayerOpen(player?._id)) {
      return;
    }

    setSelectedPlayer(player);
    if (updateForm) {
      setSelectedPlayerForm(createSelectedPlayerForm(player));
    }
  };

  const applyOptimisticSelectedPlayer = (nextPlayer, attendanceRecords = null, fallbackGroupId = '') => {
    rememberLocalPlayerOverride(nextPlayer);
    syncPlayerInAttendanceBoard(nextPlayer, attendanceRecords, fallbackGroupId);
    setSelectedPlayerIfOpen(nextPlayer);
  };

  const beginSelectedPlayerMutation = (name) => {
    // Discard card/editor reads that began before this mutation.
    selectedPlayerLoadRequestIdRef.current += 1;
    selectedPlayerEditRequestIdRef.current += 1;
    const mutation = {
      sequence: selectedPlayerMutationSequenceRef.current + 1,
      playerId: getEntityId(selectedPlayerRef.current?._id),
      sessionId: selectedPlayerLoadRequestIdRef.current
    };
    selectedPlayerMutationSequenceRef.current = mutation.sequence;
    pendingSelectedPlayerMutationRef.current = name;
    setPendingSelectedPlayerMutation(name);
    return mutation;
  };

  const isCurrentSelectedPlayerMutation = (mutation) => (
    mutation
    && selectedPlayerMutationSequenceRef.current === mutation.sequence
    && selectedPlayerLoadRequestIdRef.current === mutation.sessionId
    && isSelectedPlayerOpen(mutation.playerId)
  );

  const isLatestSelectedPlayerMutation = (mutation) => (
    mutation
    && selectedPlayerMutationSequenceRef.current === mutation.sequence
  );

  const finishSelectedPlayerMutation = (mutation) => {
    if (mutation && selectedPlayerMutationSequenceRef.current === mutation.sequence) {
      pendingSelectedPlayerMutationRef.current = '';
      setPendingSelectedPlayerMutation('');
    }
  };

  const getCurrentSubscriptionAttendanceIdSet = (player) => new Set(
    (player?.currentSubscriptionAttendanceIds || []).map((id) => getEntityId(id))
  );

  const getCurrentSubscriptionExcludedAttendanceIdSet = (player) => new Set(
    (player?.currentSubscriptionExcludedAttendanceIds || []).map((id) => getEntityId(id))
  );

  const getCurrentSubscriptionCycleStartValue = (player = selectedPlayer) => (
    getDateInputValue(attendanceCycleStart(player))
  );

  const isRecordExplicitlyCountedInCurrentSubscription = (record, player = selectedPlayer) => (
    Boolean(record?._id) && getCurrentSubscriptionAttendanceIdSet(player).has(getEntityId(record._id))
  );

  const isRecordExplicitlyExcludedFromCurrentSubscription = (record, player = selectedPlayer) => (
    Boolean(record?._id) && getCurrentSubscriptionExcludedAttendanceIdSet(player).has(getEntityId(record._id))
  );

  const isAttendanceRecordInSubscriptionCycle = (record, player, cycleStartOverride = '') => {
    return isAttendanceInCycle(record, player, cycleStartOverride || getCurrentSubscriptionCycleStartValue(player));
  };

  const getAttendancePresentCountForCycle = (records, player, cycleStartOverride = '') => {
    return countAttendanceForCycle(records, player, cycleStartOverride || attendanceCycleStart(player));
  };

  const withAttendancePresentCount = (player, records, cycleStartOverride = '', groupId = '') => {
    if (!player || !Array.isArray(records)) {
      return player;
    }

    const targetGroupId = getEntityId(groupId) || getPlayerAttendanceGroupId(player);
    const attendancePresentCount = getAttendancePresentCountForCycle(records, player, cycleStartOverride);
    const totalSessions = packageCounter(player).total;
    const subscription = player.subscriptionId && typeof player.subscriptionId === 'object'
      ? {
        ...player.subscriptionId,
        usedSessions: attendancePresentCount,
        remainingSessions: totalSessions
          ? Math.max(0, totalSessions - attendancePresentCount)
          : player.subscriptionId.remainingSessions
      }
      : player.subscriptionId;

    return {
      ...player,
      attendanceGroupId: targetGroupId || player.attendanceGroupId,
      subscriptionId: subscription,
      attendancePresentCount
    };
  };

  const refreshPlayerAttendanceCount = async (playerId, groupId) => {
    const playerKey = getEntityId(playerId);
    const requestId = (playerAttendanceRefreshRequestIdRef.current.get(playerKey) || 0) + 1;
    playerAttendanceRefreshRequestIdRef.current.set(playerKey, requestId);
    try {
      const attendanceRecords = applyLocalPlayerAttendanceOverrides(
        await fetchAttendanceByPlayer(playerId, { force: true }),
        playerId
      );
      if (playerAttendanceRefreshRequestIdRef.current.get(playerKey) !== requestId) {
        return;
      }
      const boardPlayer = getAttendancePlayerFromBoard(groupColumnsRef.current, playerId, groupId)
        || (isSelectedPlayerOpen(playerId) ? selectedPlayerRef.current : null);
      if (!boardPlayer) return;

      const refreshedPlayer = withAttendancePresentCount(boardPlayer, attendanceRecords, '', groupId);
      syncPlayerInAttendanceBoard(refreshedPlayer, attendanceRecords, groupId);
      setSelectedPlayerIfOpen(refreshedPlayer);
      if (isSelectedPlayerOpen(playerId)) {
        setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
      }
    } catch (error) {
      flagBoardFailure(error, 'Unable to verify attendance count.');
    } finally {
      if (playerAttendanceRefreshRequestIdRef.current.get(playerKey) === requestId) {
        playerAttendanceRefreshRequestIdRef.current.delete(playerKey);
      }
    }
  };

  const setAttendanceHistoryPending = (recordId) => {
    pendingAttendanceHistoryIdRef.current = recordId;
    setPendingAttendanceHistoryId(recordId);
  };

  const handleAction = async (player, groupId, status) => {
    if (isAttendanceDateOutOfRange) {
      setMessage('Out of range (maximum range is 3 months)');
      return;
    }

    const actionKey = getAttendanceActionKey(player._id, groupId);
    if (pendingAttendanceKeysRef.current.has(actionKey)) {
      return;
    }

    const actionSequence = attendanceActionSequenceRef.current + 1;
    attendanceActionSequenceRef.current = actionSequence;
    const playerDateKey = `${getEntityId(player._id)}:${selectedAttendanceDate}`;
    latestAttendanceActionRef.current.set(playerDateKey, actionSequence);
    const previousPlayerRecord = getAttendancePlayerFromBoard(groupColumnsRef.current, player._id, groupId);
    const previousAttendance = previousPlayerRecord?.todayAttendance || null;
    const optimisticAttendance = {
      ...(previousAttendance || {}),
      playerId: player._id,
      groupId,
      status,
      date: new Date(`${selectedAttendanceDate}T00:00:00`).toISOString(),
      checkInTime: status === 'present' ? new Date().toISOString() : undefined
    };
    const overrideKey = getLocalAttendanceOverrideKey(selectedAttendanceDate, player._id, groupId);
    setLocalAttendanceOverride(selectedAttendanceDate, player._id, groupId, optimisticAttendance);

    setMessage('');
    setAttendanceActionPending(actionKey, true);
    setPlayerAttendanceInBoard(player._id, groupId, optimisticAttendance);

    if (selectedPlayer?._id === player._id) {
      setSelectedPlayer((currentPlayer) => currentPlayer ? {
        ...currentPlayer,
        todayAttendance: optimisticAttendance
      } : currentPlayer);
    }

    try {
      const savedAttendance = await updateTodayAttendance({ playerId: player._id, groupId, status, date: selectedAttendanceDate });
      if (latestAttendanceActionRef.current.get(playerDateKey) !== actionSequence) {
        return;
      }
      setLocalAttendanceOverride(selectedAttendanceDate, player._id, groupId, savedAttendance);
      setPlayerAttendanceInBoard(player._id, groupId, savedAttendance, savedAttendance);
      if (selectedPlayer?._id === player._id) {
        setSelectedPlayer((currentPlayer) => currentPlayer ? {
          ...currentPlayer,
          todayAttendance: savedAttendance
        } : currentPlayer);
      }
      if (!Number.isFinite(savedAttendance.attendancePresentCount)) {
        await refreshPlayerAttendanceCount(player._id, groupId);
      }
      setMessage('Attendance recorded');
    } catch (err) {
      if (latestAttendanceActionRef.current.get(playerDateKey) === actionSequence) {
        localAttendanceOverridesRef.current.delete(overrideKey);
        setPlayerAttendanceInBoard(player._id, groupId, previousAttendance, previousPlayerRecord);

        if (selectedPlayer?._id === player._id) {
          setSelectedPlayer((currentPlayer) => currentPlayer ? {
            ...currentPlayer,
            todayAttendance: previousAttendance
          } : currentPlayer);
        }
      }

      if (!err.response || err.response.status >= 500 || err.response.status === 408) {
        flagBoardFailure(err, 'Save not confirmed. Check attendance after reload.');
      }
      setMessage(err.response?.data?.message || 'Unable to record attendance');
    } finally {
      if (latestAttendanceActionRef.current.get(playerDateKey) === actionSequence) {
        latestAttendanceActionRef.current.delete(playerDateKey);
      }
      setAttendanceActionPending(actionKey, false);
    }
  };

  const handleCancelAttendance = async (player, groupId) => {
    if (isAttendanceDateOutOfRange) {
      setMessage('Out of range (maximum range is 3 months)');
      return;
    }

    const actionKey = getAttendanceActionKey(player._id, groupId);
    if (pendingAttendanceKeysRef.current.has(actionKey)) {
      return;
    }

    const actionSequence = attendanceActionSequenceRef.current + 1;
    attendanceActionSequenceRef.current = actionSequence;
    const playerDateKey = `${getEntityId(player._id)}:${selectedAttendanceDate}`;
    latestAttendanceActionRef.current.set(playerDateKey, actionSequence);
    const previousPlayerRecord = getAttendancePlayerFromBoard(groupColumnsRef.current, player._id, groupId);
    const previousAttendance = previousPlayerRecord?.todayAttendance || null;
    const overrideKey = getLocalAttendanceOverrideKey(selectedAttendanceDate, player._id, groupId);
    setLocalAttendanceOverride(selectedAttendanceDate, player._id, groupId, null);
    setMessage('');
    setAttendanceActionPending(actionKey, true);
    setPlayerAttendanceInBoard(player._id, groupId, null);

    if (selectedPlayer?._id === player._id) {
      setSelectedPlayer((currentPlayer) => currentPlayer ? {
        ...currentPlayer,
        todayAttendance: null
      } : currentPlayer);
    }

    try {
      const attendanceGroupId = getEntityId(previousAttendance?.groupId) || groupId;
      const cancellation = await cancelTodayAttendance({ playerId: player._id, groupId: attendanceGroupId, date: selectedAttendanceDate });
      if (latestAttendanceActionRef.current.get(playerDateKey) !== actionSequence) {
        return;
      }
      setPlayerAttendanceInBoard(player._id, groupId, null, cancellation);
      if (!Number.isFinite(cancellation.attendancePresentCount)) {
        await refreshPlayerAttendanceCount(player._id, attendanceGroupId);
      }
      setMessage('Attendance cancelled');
    } catch (err) {
      if (latestAttendanceActionRef.current.get(playerDateKey) === actionSequence) {
        localAttendanceOverridesRef.current.delete(overrideKey);
        setPlayerAttendanceInBoard(player._id, groupId, previousAttendance, previousPlayerRecord);

        if (selectedPlayer?._id === player._id) {
          setSelectedPlayer((currentPlayer) => currentPlayer ? {
            ...currentPlayer,
            todayAttendance: previousAttendance
          } : currentPlayer);
        }
      }

      if (!err.response || err.response.status >= 500 || err.response.status === 408) {
        flagBoardFailure(err, 'Save not confirmed. Check attendance after reload.');
      }
      setMessage(err.response?.data?.message || 'Unable to cancel attendance');
    } finally {
      if (latestAttendanceActionRef.current.get(playerDateKey) === actionSequence) {
        latestAttendanceActionRef.current.delete(playerDateKey);
      }
      setAttendanceActionPending(actionKey, false);
    }
  };

  const handleSelectPlayer = async (player) => {
    selectedPlayerImageDirtyRef.current = false;
    const requestId = ++selectedPlayerLoadRequestIdRef.current;
    selectedPlayerFormDirtyRef.current = false;
    selectedPlayerEditRequestIdRef.current += 1;
    try {
      setMessage('');
      const stableInitialPlayer = mergeStablePlayerFields(
        player,
        getEntityId(selectedPlayerRef.current?._id) === getEntityId(player._id) ? selectedPlayerRef.current : null
      );
      setSelectedPlayer(stableInitialPlayer);
      setSelectedPlayerForm(createSelectedPlayerForm(stableInitialPlayer));
      setSelectedPlayerAttendanceHistory([]);
      setSelectedPlayerSubscriptionHistory([]);
      setOpenSubscriptionHistoryKey('');
      setShowSelectedPlayerAttendanceHistory(false);
      setDueAdjustmentForm('');
      setDueAdjustmentStatus(null);
      setEditingAttendanceHistoryId(null);
      setIsEditingSelectedPlayer(false);

      const [latestPlayerResponse, attendanceResponse, playerHistory] = await Promise.all([
        loadSection('selectedPlayer', () => getPlayer(player._id, { force: true }), (data) => {
          if (requestId !== selectedPlayerLoadRequestIdRef.current) return;
          const latest = mergeStablePlayerFields(data, stableInitialPlayer);
          setSelectedPlayer(latest);
          if (!selectedPlayerFormDirtyRef.current) setSelectedPlayerForm(createSelectedPlayerForm(latest));
        }),
        loadSection('selectedAttendance', () => fetchAttendanceByPlayer(player._id, { force: true }), (records) => {
          if (requestId === selectedPlayerLoadRequestIdRef.current) {
            setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(applyLocalPlayerAttendanceOverrides(records, player._id)));
          }
        }),
        loadSection('selectedHistory', () => fetchPlayerHistory(player._id), (history) => {
          if (requestId === selectedPlayerLoadRequestIdRef.current) {
            setSelectedPlayerSubscriptionHistory(buildSubscriptionHistory(history.entries || [], stableInitialPlayer));
          }
        })
      ]);

      if (requestId !== selectedPlayerLoadRequestIdRef.current || !latestPlayerResponse || !attendanceResponse || !playerHistory) {
        return;
      }
      const latestPlayer = mergeStablePlayerFields(latestPlayerResponse, stableInitialPlayer);
      const attendanceRecords = applyLocalPlayerAttendanceOverrides(attendanceResponse, player._id);

      const subscriptionHistory = buildSubscriptionHistory(playerHistory.entries || [], latestPlayer)
        .filter((cycle) => !attendanceCycleStart(latestPlayer) || getLocalDateOnly(cycle.startDate).getTime() <= getLocalDateOnly(attendanceCycleStart(latestPlayer)).getTime());
      const latestRemainingAmount = typeof latestPlayer.paymentRemainingAmount !== 'undefined'
        ? latestPlayer.paymentRemainingAmount
        : player.paymentRemainingAmount;
      const currentCycleStart = getCurrentSubscriptionCycleStartValue(latestPlayer);
      const latestPlayerWithCount = withAttendancePresentCount(
        { ...latestPlayer, paymentRemainingAmount: latestRemainingAmount, dueAdjustment: latestPlayer.dueAdjustment || 0 },
        attendanceRecords,
        currentCycleStart,
        getPlayerAttendanceGroupId(player)
      );

      syncPlayerInAttendanceBoard(latestPlayerWithCount, attendanceRecords, getPlayerAttendanceGroupId(player));
      setSelectedPlayer(latestPlayerWithCount);
      if (!selectedPlayerFormDirtyRef.current) {
        setSelectedPlayerForm(createSelectedPlayerForm(latestPlayerWithCount));
      }
      setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
      setSelectedPlayerSubscriptionHistory(subscriptionHistory);
    } catch (err) {
      setMessage(err.response?.data?.message || 'Unable to load student card');
    }
  };

  const createSelectedPlayerForm = (player) => ({
    __v: player?.__v,
    fullName: player?.fullName || '',
    dateOfBirth: player?.dateOfBirth?.split?.('T')?.[0] || '',
    profileImage: player?.profileImage || '',
    parentId: player?.parentId?._id || player?.parentId || '',
    parentPhone: player?.parentPhone || '',
    groupIds: player?.groupIds?.length ? player.groupIds.map((group) => group._id || group) : (player?.groupId?._id ? [player.groupId._id] : []),
    startDate: player?.startDate?.split?.('T')?.[0] || '',
    endDate: player?.endDate?.split?.('T')?.[0] || '',
    packageName: player?.packageName || '',
    packageClasses: player?.packageClasses ?? '',
    packageHours: player?.packageHours ?? '',
    subscriptionScheduleMode: player?.subscriptionScheduleMode === 'custom' ? 'custom' : 'auto',
    subscriptionCustomDays: Array.isArray(player?.subscriptionCustomDays)
      ? player.subscriptionCustomDays.map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6)
      : [],
    payment: player?.payment ?? '',
    dueAdjustment: player?.dueAdjustment ?? 0,
    note: decodeDisplayText(player?.note),
    makeupClassesNote: decodeDisplayText(player?.makeupClassesNote),
    freezeNote: decodeDisplayText(player?.freezeNote),
    status: player?.status || 'active',
    showInAttendanceWhenFrozen: player?.showInAttendanceWhenFrozen !== false
  });

  const handleStartEditSelectedPlayer = async () => {
    if (!selectedPlayer?._id) {
      return;
    }

    const requestId = ++selectedPlayerEditRequestIdRef.current;
    const editingPlayerId = selectedPlayer._id;
    selectedPlayerImageDirtyRef.current = false;
    selectedPlayerFormDirtyRef.current = false;

    try {
      setMessage('');
      setIsEditingSelectedPlayer(true);
      setSelectedPlayerForm(createSelectedPlayerForm(selectedPlayer));

      const [parentsData, groupsData, packageData, latestPlayer] = await Promise.all([
        fetchParents(),
        fetchGroups(),
        fetchPackageOptions(),
        getPlayer(selectedPlayer._id, { force: true })
      ]);

      if (requestId !== selectedPlayerEditRequestIdRef.current || editingPlayerId !== selectedPlayer?._id) {
        return;
      }

      setEditParents(parentsData);
      setEditGroups(groupsData);
      setPackageOptions(packageData);
      const stableLatestPlayer = mergeStablePlayerFields(latestPlayer, selectedPlayer);
      setSelectedPlayer(stableLatestPlayer);
      if (!selectedPlayerFormDirtyRef.current) {
        setSelectedPlayerForm(createSelectedPlayerForm(stableLatestPlayer));
      }
    } catch (err) {
      if (requestId !== selectedPlayerEditRequestIdRef.current) {
        return;
      }
      setIsEditingSelectedPlayer(false);
      setSelectedPlayerForm(null);
      setMessage(err.response?.data?.message || 'Unable to open player editor');
    }
  };

  const handleSelectedPlayerFormChange = (event) => {
    const { name, value } = event.target;
    selectedPlayerFormDirtyRef.current = true;

    if (name === 'parentId') {
      const selectedParent = editParents.find((parent) => parent._id === value);
      setSelectedPlayerForm((current) => ({
        ...current,
        parentId: value,
        parentPhone: selectedParent?.phone || current.parentPhone || ''
      }));
      return;
    }

    if (name === 'packageName') {
      const selectedPackage = packageOptions.find((option) => option.label === value);
      setSelectedPlayerForm((current) => {
        const next = {
          ...current,
          packageName: value,
          packageClasses: selectedPackage ? selectedPackage.classes : '',
          packageHours: selectedPackage ? selectedPackage.hours : ''
        };
        return { ...next, endDate: getSelectedPlayerEditEndDate(next) };
      });
      return;
    }

    if (name === 'payment' || name === 'packageClasses' || name === 'packageHours') {
      setSelectedPlayerForm((current) => {
        const next = { ...current, [name]: normalizeDigits(value) };
        return name === 'packageClasses' ? { ...next, endDate: getSelectedPlayerEditEndDate(next) } : next;
      });
      return;
    }

    if (name === 'startDate') {
      setSelectedPlayerForm((current) => {
        const next = { ...current, startDate: value };
        return { ...next, endDate: getSelectedPlayerEditEndDate(next) };
      });
      return;
    }

    setSelectedPlayerForm((current) => ({ ...current, [name]: value }));
  };

  const handleSelectedPlayerProfileImageChange = async (event) => {
    const file = event.target.files?.[0];
    if (!file) return;
    selectedPlayerFormDirtyRef.current = true;
    try {
      const profileImage = await compressProfileImage(file);
      selectedPlayerImageDirtyRef.current = true;
      setSelectedPlayerForm((current) => ({ ...current, profileImage }));
      setMessage('');
    } catch (error) {
      setMessage(error.message || 'Unable to load image.');
    }
  };

  const handleSelectedPlayerGroupToggle = (groupId) => {
    selectedPlayerFormDirtyRef.current = true;
    setSelectedPlayerForm((current) => {
      const nextGroupIds = current.groupIds.includes(groupId)
        ? current.groupIds.filter((id) => id !== groupId)
        : [...current.groupIds, groupId];

      const next = {
        ...current,
        groupIds: nextGroupIds
      };
      return { ...next, endDate: getSelectedPlayerEditEndDate(next) };
    });
  };

  const getSelectedPlayerEditEndDate = (form) => {
    if (form.subscriptionScheduleMode === 'custom' && !form.subscriptionCustomDays.length) {
      return form.endDate;
    }
    return getScheduledEndDateValue(form.startDate, selectedPlayer, editGroups.length ? editGroups : groupColumns, {
      groupIds: form.groupIds,
      totalClasses: form.packageClasses,
      ...(form.subscriptionScheduleMode === 'custom' ? { dayIndexes: form.subscriptionCustomDays } : {})
    });
  };

  const handleSelectedPlayerScheduleModeChange = (subscriptionScheduleMode) => {
    selectedPlayerFormDirtyRef.current = true;
    setSelectedPlayerForm((current) => {
      const next = { ...current, subscriptionScheduleMode };
      return { ...next, endDate: getSelectedPlayerEditEndDate(next) };
    });
  };

  const handleSelectedPlayerCustomDayToggle = (dayIndex) => {
    selectedPlayerFormDirtyRef.current = true;
    setSelectedPlayerForm((current) => {
      const subscriptionCustomDays = current.subscriptionCustomDays.includes(dayIndex)
        ? current.subscriptionCustomDays.filter((day) => day !== dayIndex)
        : [...current.subscriptionCustomDays, dayIndex].sort((first, second) => first - second);
      const next = { ...current, subscriptionCustomDays };
      return { ...next, endDate: getSelectedPlayerEditEndDate(next) };
    });
  };

  const handleCancelSelectedPlayerEdit = () => {
    selectedPlayerFormDirtyRef.current = false;
    selectedPlayerEditRequestIdRef.current += 1;
    setIsEditingSelectedPlayer(false);
    setSelectedPlayerForm(selectedPlayer ? createSelectedPlayerForm(selectedPlayer) : null);
    setShowUnsavedExitConfirm(false);
    setPendingFrozenVisibilitySave(null);
  };

  const normalizeSelectedPlayerForm = (form) => {
    if (!form) {
      return null;
    }

    return {
      ...form,
      groupIds: [...(form.groupIds || [])].map(String).sort(),
      subscriptionCustomDays: [...(form.subscriptionCustomDays || [])].map(Number).sort((first, second) => first - second),
      payment: String(form.payment ?? ''),
      packageClasses: String(form.packageClasses ?? ''),
      packageHours: String(form.packageHours ?? '')
    };
  };

  const hasUnsavedSelectedPlayerChanges = () => {
    if (!isEditingSelectedPlayer || !selectedPlayer || !selectedPlayerForm) {
      return false;
    }

    return JSON.stringify(normalizeSelectedPlayerForm(selectedPlayerForm))
      !== JSON.stringify(normalizeSelectedPlayerForm(createSelectedPlayerForm(selectedPlayer)));
  };

  const closeSelectedPlayer = ({ force = false } = {}) => {
    if (!force && isEditingSelectedPlayer) {
      setShowUnsavedExitConfirm(true);
      return;
    }

    setShowUnsavedExitConfirm(false);
    setPendingFrozenVisibilitySave(null);
    selectedPlayerFormDirtyRef.current = false;
    selectedPlayerLoadRequestIdRef.current += 1;
    selectedPlayerEditRequestIdRef.current += 1;
    setIsEditingSelectedPlayer(false);
    setSelectedPlayerForm(null);
    setPreviewProfileImage('');
    setShowLevelModal(false);
    setShowPlayerMessageModal(false);
    setSelectedPlayer(null);
  };

  const openPlayerMessageModal = async () => {
    if (!selectedPlayer?._id) return;
    setPlayerMessageForm({ title: '', message: '' });
    setPlayerMessageSavedMessages([]);
    setPlayerMessageStatus('');
    setShowPlayerMessageModal(true);
    setIsLoadingPlayerMessages(true);
    try {
      const items = await fetchSavedNotificationMessages({ force: true });
      setPlayerMessageSavedMessages((items || []).map((item) => ({ ...item, id: item._id || item.id })));
    } catch (error) {
      setPlayerMessageStatus(error.response?.data?.message || 'Unable to load saved messages.');
    } finally {
      setIsLoadingPlayerMessages(false);
    }
  };

  const closePlayerMessageModal = () => {
    if (!isSendingPlayerMessage) setShowPlayerMessageModal(false);
  };

  const handlePlayerSavedMessageChange = (event) => {
    const savedMessage = playerMessageSavedMessages.find((item) => item.id === event.target.value);
    if (savedMessage) {
      setPlayerMessageForm({ title: savedMessage.title || '', message: savedMessage.message || '' });
      setPlayerMessageStatus('');
    }
  };

  const handleSendPlayerMessage = async (event) => {
    event.preventDefault();
    if (!selectedPlayer?._id || isSendingPlayerMessage) return;
    setIsSendingPlayerMessage(true);
    setPlayerMessageStatus('');
    try {
      await sendPlayerNotification(selectedPlayer._id, {
        title: playerMessageForm.title,
        message: playerMessageForm.message,
        type: 'announcement'
      });
      setMessage(`Message sent to ${selectedPlayer.fullName}'s parent.`);
      setShowPlayerMessageModal(false);
    } catch (error) {
      setPlayerMessageStatus(error.response?.data?.message || 'Unable to send message.');
    } finally {
      setIsSendingPlayerMessage(false);
    }
  };

  const openLevelModal = () => {
    setLevelForm(getSkillLevels(selectedPlayer));
    setLevelMessage('');
    setShowLevelModal(true);
  };

  const closeLevelModal = () => {
    if (!isSavingLevel) setShowLevelModal(false);
  };

  const handleLevelSave = async (event) => {
    event.preventDefault();
    if (!selectedPlayer?._id || isSavingLevel || pendingSelectedPlayerMutationRef.current) return;
    const previousPlayer = selectedPlayer;
    const nextSkillLevels = Object.fromEntries(PLAYER_SKILL_LEVELS.map(({ key }) => [key, levelForm[key].trim()]));
    const mutation = beginSelectedPlayerMutation('skill-levels');
    setIsSavingLevel(true);
    setLevelMessage('');
    try {
      const savedPlayer = await updatePlayer(selectedPlayer._id, { skillLevels: nextSkillLevels, __v: selectedPlayer.__v });
      if (!isLatestSelectedPlayerMutation(mutation)) return;
      const committedPlayer = mergeStablePlayerFields(savedPlayer, { ...previousPlayer, skillLevels: nextSkillLevels });
      applyOptimisticSelectedPlayer(committedPlayer);
      setShowLevelModal(false);
      setMessage('Level saved');
    } catch (error) {
      if (isLatestSelectedPlayerMutation(mutation)) applyOptimisticSelectedPlayer(previousPlayer);
      setLevelMessage(error.response?.data?.message || 'Unable to save level.');
    } finally {
      setIsSavingLevel(false);
      finishSelectedPlayerMutation(mutation);
    }
  };

  const openSubscriptionModal = () => {
    const startDate = getDateInputValue();
    const groupIds = (selectedPlayer?.groupIds?.length ? selectedPlayer.groupIds : [selectedPlayer?.groupId].filter(Boolean))
      .map((group) => getEntityId(group._id || group))
      .filter(Boolean);
    const scheduleMode = selectedPlayer?.subscriptionScheduleMode === 'custom' ? 'custom' : 'auto';
    const customDays = Array.isArray(selectedPlayer?.subscriptionCustomDays) ? selectedPlayer.subscriptionCustomDays.map(Number) : [];
    const customClasses = selectedPlayer?.packageClasses || selectedPlayer?.subscriptionId?.totalSessions || '';
    setSubscriptionForm({
      startDate,
      endDate: getScheduledEndDateValue(startDate, selectedPlayer, groupColumns, {
        groupIds,
        totalClasses: customClasses,
        ...(scheduleMode === 'custom' && customDays.length ? { dayIndexes: customDays } : {})
      }),
      groupIds,
      scheduleMode,
      customDays,
      customClasses
    });
    setSubscriptionMessage('');
    setIsSubscriptionGroupPickerOpen(false);
    setShowSubscriptionModal(true);
  };

  const getSubscriptionEndDate = (form) => getScheduledEndDateValue(
    form.startDate,
    selectedPlayer,
    groupColumns,
    form.scheduleMode === 'custom'
      ? {
        dayIndexes: form.customDays,
        totalClasses: form.customClasses,
        groupIds: form.groupIds
      }
      : { groupIds: form.groupIds }
  );

  const handleSubscriptionStartDateChange = (startDate) => {
    setSubscriptionForm((current) => ({
      ...current,
      startDate,
      endDate: getSubscriptionEndDate({ ...current, startDate })
    }));
  };

  const handleSubscriptionScheduleModeChange = (scheduleMode) => {
    setSubscriptionForm((current) => {
      const next = { ...current, scheduleMode };
      return { ...next, endDate: getSubscriptionEndDate(next) };
    });
  };

  const handleSubscriptionCustomDayToggle = (dayIndex) => {
    setSubscriptionForm((current) => {
      const customDays = current.customDays.includes(dayIndex)
        ? current.customDays.filter((day) => day !== dayIndex)
        : [...current.customDays, dayIndex].sort((first, second) => first - second);
      const next = { ...current, customDays };
      return { ...next, endDate: getSubscriptionEndDate(next) };
    });
  };

  const handleSubscriptionCustomClassesChange = (customClasses) => {
    setSubscriptionForm((current) => {
      const next = { ...current, customClasses: normalizeDigits(customClasses) };
      return { ...next, endDate: getSubscriptionEndDate(next) };
    });
  };

  const handleSubscriptionGroupToggle = (groupId) => {
    setSubscriptionForm((current) => {
      const groupIds = current.groupIds.includes(groupId)
        ? current.groupIds.filter((id) => id !== groupId)
        : [...current.groupIds, groupId];
      const next = { ...current, groupIds };
      return { ...next, endDate: getSubscriptionEndDate(next) };
    });
  };

  useEffect(() => {
    if (!showSubscriptionModal || !subscriptionForm.startDate) return;
    const nextEndDate = getSubscriptionEndDate(subscriptionForm);
    setSubscriptionForm((current) => (
      current.endDate === nextEndDate
        ? current
        : { ...current, endDate: nextEndDate }
    ));
  }, [showSubscriptionModal, subscriptionForm.startDate, subscriptionForm.groupIds, subscriptionForm.scheduleMode, subscriptionForm.customDays, subscriptionForm.customClasses, selectedPlayer, groupColumns]);

  const closeSubscriptionModal = () => {
    if (isSavingSubscription) return;
    const confirmed = window.confirm('Exit without saving this subscription?');
    if (confirmed) setShowSubscriptionModal(false);
  };

  const handleSubscriptionSave = async (event, keepWarning = false) => {
    event.preventDefault();
    if (!selectedPlayer?._id || isSavingSubscription) {
      return;
    }
    if (pendingSelectedPlayerMutationRef.current || pendingAttendanceKeysRef.current.size) {
      setSubscriptionMessage('Please wait for the current save to finish.');
      return;
    }
    if (!subscriptionForm.groupIds.length) {
      setSubscriptionMessage('Choose at least one group for this subscription.');
      return;
    }
    if (subscriptionForm.scheduleMode === 'custom' && !subscriptionForm.customDays.length) {
      setSubscriptionMessage('Choose at least one custom attendance day.');
      return;
    }

    const confirmed = window.confirm('This will start a new subscription cycle and cannot be undone. Continue?');
    if (!confirmed) return;

    const saveSequence = subscriptionSaveSequenceRef.current + 1;
    subscriptionSaveSequenceRef.current = saveSequence;
    selectedPlayerLoadRequestIdRef.current += 1;
    const previousPlayer = selectedPlayer;
    const availableGroups = editGroups.length ? editGroups : groupColumns;
    const selectedGroupRefs = subscriptionForm.groupIds
      .map((groupId) => availableGroups.find((group) => getEntityId(group._id) === getEntityId(groupId)) || { _id: groupId, name: '' });
    const subscriptionPackageClasses = subscriptionForm.scheduleMode === 'custom'
      ? parseLocalizedNumber(subscriptionForm.customClasses)
      : Number(selectedPlayer.packageClasses || 0);
    const optimisticPlayerBase = {
      ...selectedPlayer,
      startDate: subscriptionForm.startDate,
      endDate: subscriptionForm.endDate,
      groupId: selectedGroupRefs[0] || selectedPlayer.groupId,
      groupIds: selectedGroupRefs.length ? selectedGroupRefs : selectedPlayer.groupIds,
      status: selectedPlayer.status === 'expired' ? 'active' : selectedPlayer.status,
      subscriptionNeedsAttention: keepWarning,
      packageClasses: subscriptionPackageClasses,
      subscriptionScheduleMode: subscriptionForm.scheduleMode,
      subscriptionCustomDays: subscriptionForm.scheduleMode === 'custom' ? subscriptionForm.customDays : [],
      paymentRemainingAmount: Number(selectedPlayer.paymentRemainingAmount || 0),
      currentSubscriptionStartedAt: subscriptionForm.startDate,
      currentSubscriptionAttendanceIds: [],
      currentSubscriptionExcludedAttendanceIds: [],
      subscriptionId: selectedPlayer.subscriptionId && typeof selectedPlayer.subscriptionId === 'object'
        ? {
          ...selectedPlayer.subscriptionId,
          startDate: subscriptionForm.startDate,
          endDate: subscriptionForm.endDate,
        }
        : selectedPlayer.subscriptionId
    };
    const optimisticPlayer = withAttendancePresentCount(
      optimisticPlayerBase,
      selectedPlayerAttendanceHistory,
      subscriptionForm.startDate,
      getPlayerAttendanceGroupId(selectedPlayer)
    );

    setSubscriptionMessage('');
    setIsSavingSubscription(true);
    let savedPlayer = null;
    try {
      const optimisticCycle = {
        key: subscriptionForm.startDate,
        subscriptionScheduleMode: subscriptionForm.scheduleMode,
        subscriptionCustomDays: subscriptionForm.customDays,
        changedAt: new Date().toISOString(),
        startDate: subscriptionForm.startDate,
        endDate: subscriptionForm.endDate,
        packageName: selectedPlayer.packageName || '',
        packageClasses: subscriptionPackageClasses,
        packageHours: Number(selectedPlayer.packageHours || 0),
        payment: Number(selectedPlayer.payment || 0)
      };
      applyOptimisticSelectedPlayer(optimisticPlayer);
      setSelectedPlayerSubscriptionHistory((current) => [
        optimisticCycle,
        ...current.filter((cycle) => cycle.key !== optimisticCycle.key)
      ].sort((first, second) => new Date(second.startDate) - new Date(first.startDate)));
      setOpenSubscriptionHistoryKey(optimisticCycle.key);
      savedPlayer = await updatePlayer(selectedPlayer._id, {
        __v: selectedPlayer.__v,
        startDate: subscriptionForm.startDate,
        endDate: subscriptionForm.endDate,
        groupId: subscriptionForm.groupIds[0] || '',
        groupIds: subscriptionForm.groupIds,
        packageClasses: subscriptionPackageClasses,
        subscriptionScheduleMode: subscriptionForm.scheduleMode,
        subscriptionCustomDays: subscriptionForm.scheduleMode === 'custom' ? subscriptionForm.customDays : [],
        status: selectedPlayer.status === 'expired' ? 'active' : selectedPlayer.status,
        subscriptionNeedsAttention: keepWarning,
        newSubscription: true
      });
      if (subscriptionSaveSequenceRef.current !== saveSequence) {
        return;
      }
      setShowSubscriptionModal(false);
      setMessage('New subscription started');

      const committedPlayer = mergeStablePlayerFields(savedPlayer, optimisticPlayer);
      syncPlayerInAttendanceBoard(committedPlayer, null, getPlayerAttendanceGroupId(selectedPlayer));
      setSelectedPlayerIfOpen(committedPlayer);

      const [attendanceData, playerHistory] = await Promise.all([
        fetchAttendanceByPlayer(selectedPlayer._id),
        fetchPlayerHistory(selectedPlayer._id)
      ]);
      const attendanceRecords = applyLocalPlayerAttendanceOverrides(attendanceData, selectedPlayer._id);
      const refreshedHistory = buildSubscriptionHistory(playerHistory.entries || [], savedPlayer)
        .filter((cycle) => !attendanceCycleStart(savedPlayer) || getLocalDateOnly(cycle.startDate).getTime() <= getLocalDateOnly(attendanceCycleStart(savedPlayer)).getTime());

      const countedPlayer = withAttendancePresentCount(
        savedPlayer,
        attendanceRecords,
        subscriptionForm.startDate,
        getPlayerAttendanceGroupId(selectedPlayer)
      );
      const refreshedPlayerWithCount = {
        ...countedPlayer,
        dueAdjustment: Number(savedPlayer.dueAdjustment || 0),
        paymentRemainingAmount: typeof savedPlayer.paymentRemainingAmount !== 'undefined'
          ? savedPlayer.paymentRemainingAmount
          : Number(savedPlayer.previousDueBalance || 0) - Number(savedPlayer.dueAdjustment || 0)
      };

      syncPlayerInAttendanceBoard(refreshedPlayerWithCount, attendanceRecords, getPlayerAttendanceGroupId(selectedPlayer));
      setSelectedPlayerIfOpen(refreshedPlayerWithCount);
      if (isSelectedPlayerOpen(refreshedPlayerWithCount._id)) {
        setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
        setSelectedPlayerSubscriptionHistory(refreshedHistory);
        setOpenSubscriptionHistoryKey(getDateInputValue(refreshedHistory[0]?.startDate) || subscriptionForm.startDate);
      }
    } catch (error) {
      if (subscriptionSaveSequenceRef.current === saveSequence) {
        if (savedPlayer) {
          const committedPlayer = mergeStablePlayerFields(savedPlayer, optimisticPlayer);
          syncPlayerInAttendanceBoard(committedPlayer, null, getPlayerAttendanceGroupId(previousPlayer));
          setSelectedPlayerIfOpen(committedPlayer);
          setShowSubscriptionModal(false);
          setMessage('New subscription saved');
          setSubscriptionMessage('');
        } else {
          applyOptimisticSelectedPlayer(previousPlayer);
          if (isSelectedPlayerOpen(previousPlayer._id)) {
            setShowSubscriptionModal(true);
          }
          setSubscriptionMessage(error.response?.data?.message || 'Unable to start a new subscription.');
        }
      }
    } finally {
      setIsSavingSubscription(false);
    }
  };

  const handleClearSubscriptionAttention = async () => {
    if (!selectedPlayer?._id) {
      return;
    }
    if (pendingSelectedPlayerMutationRef.current) {
      return;
    }
    const mutation = beginSelectedPlayerMutation('subscription-attention');
    const previousPlayer = selectedPlayer;
    const optimisticPlayer = {
      ...selectedPlayer,
      subscriptionNeedsAttention: false
    };

    try {
      setMessage('');
      patchExistingPlayerInAttendanceBoard(optimisticPlayer);
      setSelectedPlayerIfOpen(optimisticPlayer);
      setMessage('Subscription warning cleared');
      const savedPlayer = await updatePlayer(selectedPlayer._id, { subscriptionNeedsAttention: false });
      if (!isLatestSelectedPlayerMutation(mutation)) {
        return;
      }
      const confirmedPlayer = mergeStablePlayerFields(savedPlayer, optimisticPlayer);
      patchExistingPlayerInAttendanceBoard(confirmedPlayer);
      setSelectedPlayerIfOpen(confirmedPlayer);
    } catch (error) {
      if (isLatestSelectedPlayerMutation(mutation)) {
        patchExistingPlayerInAttendanceBoard(previousPlayer);
        setSelectedPlayerIfOpen(previousPlayer);
        if (isCurrentSelectedPlayerMutation(mutation)) {
          setMessage(error.response?.data?.message || 'Unable to clear subscription warning');
        }
      }
    } finally {
      finishSelectedPlayerMutation(mutation);
    }
  };

  const handleSetSubscriptionAttention = async () => {
    if (!selectedPlayer?._id) {
      return;
    }
    if (pendingSelectedPlayerMutationRef.current) {
      return;
    }

    const mutation = beginSelectedPlayerMutation('subscription-attention');
    const previousPlayer = selectedPlayer;
    const optimisticPlayer = {
      ...selectedPlayer,
      subscriptionNeedsAttention: true
    };

    try {
      setMessage('');
      patchExistingPlayerInAttendanceBoard(optimisticPlayer);
      setSelectedPlayerIfOpen(optimisticPlayer);
      setMessage('Subscription warning enabled');
      const savedPlayer = await updatePlayer(selectedPlayer._id, { subscriptionNeedsAttention: true });
      if (!isLatestSelectedPlayerMutation(mutation)) {
        return;
      }
      const confirmedPlayer = mergeStablePlayerFields(savedPlayer, optimisticPlayer);
      patchExistingPlayerInAttendanceBoard(confirmedPlayer);
      setSelectedPlayerIfOpen(confirmedPlayer);
    } catch (error) {
      if (isLatestSelectedPlayerMutation(mutation)) {
        patchExistingPlayerInAttendanceBoard(previousPlayer);
        setSelectedPlayerIfOpen(previousPlayer);
        if (isCurrentSelectedPlayerMutation(mutation)) {
          setMessage(error.response?.data?.message || 'Unable to mark subscription warning');
        }
      }
    } finally {
      finishSelectedPlayerMutation(mutation);
    }
  };

  const handleAttendanceAlertToggle = async (isEnabled) => {
    if (!selectedPlayer?._id) {
      return;
    }
    if (pendingSelectedPlayerMutationRef.current) {
      return;
    }

    const mutation = beginSelectedPlayerMutation('attendance-alert');
    const previousPlayer = selectedPlayer;
    const optimisticPlayer = {
      ...selectedPlayer,
      attendanceAlertEnabled: isEnabled
    };

    try {
      setMessage('');
      patchExistingPlayerInAttendanceBoard(optimisticPlayer);
      setSelectedPlayerIfOpen(optimisticPlayer);
      setMessage(isEnabled ? 'Attendance alert dot enabled' : 'Attendance alert dot cleared');
      const savedPlayer = await updatePlayer(selectedPlayer._id, { attendanceAlertEnabled: isEnabled });
      if (!isLatestSelectedPlayerMutation(mutation)) {
        return;
      }
      const confirmedPlayer = mergeStablePlayerFields(savedPlayer, optimisticPlayer);
      patchExistingPlayerInAttendanceBoard(confirmedPlayer);
      setSelectedPlayerIfOpen(confirmedPlayer);
    } catch (error) {
      if (isLatestSelectedPlayerMutation(mutation)) {
        patchExistingPlayerInAttendanceBoard(previousPlayer);
        setSelectedPlayerIfOpen(previousPlayer);
        if (isCurrentSelectedPlayerMutation(mutation)) {
          setMessage(error.response?.data?.message || 'Unable to update attendance alert dot');
        }
      }
    } finally {
      finishSelectedPlayerMutation(mutation);
    }
  };

  const handleSetAttendanceDue = async (event) => {
    event?.preventDefault();
    if (!selectedPlayer?._id) return;
    if (pendingSelectedPlayerMutationRef.current) {
      setDueAdjustmentStatus({ kind: 'error', text: 'Please wait for the current save to finish.' });
      return;
    }
    let mutation;
    try {
      const targetDue = parseManualAttendanceDue(dueAdjustmentForm);
      mutation = beginSelectedPlayerMutation('attendance-due');
      setMessage('');
      setDueAdjustmentStatus(null);
      setIsSavingDueAdjustment(true);
      const savedPlayer = await updatePlayer(selectedPlayer._id, {
        __v: selectedPlayer.__v,
        previousDueBalance: targetDue,
        dueAdjustment: 0
      });
      if (!isLatestSelectedPlayerMutation(mutation)) return;
      const confirmedPlayer = mergeStablePlayerFields(savedPlayer, selectedPlayer);
      patchExistingPlayerInAttendanceBoard(confirmedPlayer);
      setSelectedPlayerIfOpen(confirmedPlayer);
      if (isCurrentSelectedPlayerMutation(mutation)) {
        setDueAdjustmentForm('');
        setDueAdjustmentStatus({ kind: 'success', text: 'Due saved.' });
        setMessage('Due updated');
      }
    } catch (error) {
      if (mutation && !isCurrentSelectedPlayerMutation(mutation)) return;
      const failure = error.response?.data?.message || error.message || 'Unable to update due. Please try again.';
      setDueAdjustmentStatus({ kind: 'error', text: failure });
      if (error.response?.status === 409) {
        // Refresh the version without automatically overwriting another user's
        // change. Keep the typed amount so the admin can review and submit again.
        try {
          const latestPlayer = await getPlayer(selectedPlayer._id, { force: true });
          if (!isLatestSelectedPlayerMutation(mutation)) return;
          const refreshedPlayer = mergeStablePlayerFields(latestPlayer, selectedPlayer);
          patchExistingPlayerInAttendanceBoard(refreshedPlayer);
          setSelectedPlayerIfOpen(refreshedPlayer);
          if (isCurrentSelectedPlayerMutation(mutation)) {
            setDueAdjustmentStatus({ kind: 'error', text: 'Player data changed. The current due is refreshed. Review your amount and press Edit due again.' });
          }
        } catch {
          if (isCurrentSelectedPlayerMutation(mutation)) {
            setDueAdjustmentStatus({ kind: 'error', text: 'Unable to refresh changed player data. Reopen the player card and try again.' });
          }
        }
      }
    } finally {
      if (mutation && isLatestSelectedPlayerMutation(mutation)) {
        setIsSavingDueAdjustment(false);
        finishSelectedPlayerMutation(mutation);
      }
    }
  };

  const handleAttendanceHistoryStatusChange = async (record, status) => {
    if (!selectedPlayer?._id || !record?._id || !['present', 'absent'].includes(status)) {
      return;
    }
    if (pendingAttendanceHistoryIdRef.current) {
      return;
    }

    const groupId = getEntityId(record.groupId) || getEntityId(selectedPlayer.groupId) || getEntityId(selectedPlayer.groupIds?.[0]);
    if (!groupId) {
      setMessage('Unable to edit attendance record without a group.');
      return;
    }

    const previousPlayer = selectedPlayer;
    const previousRecords = selectedPlayerAttendanceHistory;
    const optimisticRecord = {
      ...record,
      status,
      checkInTime: status === 'present' ? (record.checkInTime || new Date().toISOString()) : undefined
    };
    const optimisticRecords = previousRecords.map((item) => (
      item._id === record._id ? optimisticRecord : item
    ));
    const recordDate = getDateInputValue(record.date);
    const overrideKey = getLocalAttendanceOverrideKey(recordDate, selectedPlayer._id, groupId);
    const optimisticPlayer = withAttendancePresentCount(selectedPlayer, optimisticRecords, '', groupId);
    let attendanceSaved = false;

    try {
      setMessage('');
      setLocalAttendanceOverride(recordDate, selectedPlayer._id, groupId, optimisticRecord);
      setAttendanceHistoryPending(record._id);
      setSelectedPlayerAttendanceHistory(optimisticRecords);
      applyOptimisticSelectedPlayer(optimisticPlayer, optimisticRecords, groupId);
      setMessage('Attendance history updated');
      const savedAttendance = await updateTodayAttendance({
        playerId: selectedPlayer._id,
        groupId,
        status,
        date: recordDate
      });
      attendanceSaved = true;
      setLocalAttendanceOverride(recordDate, selectedPlayer._id, groupId, savedAttendance);

      const [refreshedPlayer, attendanceRecords] = await Promise.all([
        getPlayer(selectedPlayer._id, { force: true }),
        fetchAttendanceByPlayer(selectedPlayer._id)
      ]);

      const refreshedPlayerWithCount = withAttendancePresentCount(refreshedPlayer, attendanceRecords, '', groupId);

      syncPlayerInAttendanceBoard(refreshedPlayerWithCount, attendanceRecords, groupId);
      setSelectedPlayerIfOpen(refreshedPlayerWithCount);
      if (isSelectedPlayerOpen(refreshedPlayerWithCount._id)) {
        setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
      }
      setEditingAttendanceHistoryId(null);
    } catch (error) {
      if (attendanceSaved) {
        setEditingAttendanceHistoryId(null);
        setMessage('Attendance history updated');
      } else {
        localAttendanceOverridesRef.current.delete(overrideKey);
        setSelectedPlayerAttendanceHistory(previousRecords);
        applyOptimisticSelectedPlayer(previousPlayer, previousRecords, groupId);
        setMessage(error.response?.data?.message || 'Unable to update attendance history');
      }
    } finally {
      setAttendanceHistoryPending(null);
    }
  };

  const handleAttendanceHistoryCancel = async (record) => {
    if (!selectedPlayer?._id || !record?._id) {
      return;
    }
    if (pendingAttendanceHistoryIdRef.current) {
      return;
    }

    const groupId = getEntityId(record.groupId) || getEntityId(selectedPlayer.groupId) || getEntityId(selectedPlayer.groupIds?.[0]);
    const confirmed = window.confirm('Remove this attendance record?');
    if (!confirmed) {
      return;
    }

    const previousPlayer = selectedPlayer;
    const previousRecords = selectedPlayerAttendanceHistory;
    const optimisticRecords = previousRecords.filter((item) => item._id !== record._id);
    const optimisticPlayer = withAttendancePresentCount(selectedPlayer, optimisticRecords, '', groupId);
    const recordDate = getDateInputValue(record.date);
    const overrideKey = getLocalAttendanceOverrideKey(recordDate, selectedPlayer._id, groupId);
    let attendanceRemoved = false;

    try {
      setMessage('');
      setLocalAttendanceOverride(recordDate, selectedPlayer._id, groupId, null);
      setAttendanceHistoryPending(record._id);
      setSelectedPlayerAttendanceHistory(optimisticRecords);
      applyOptimisticSelectedPlayer(optimisticPlayer, optimisticRecords, groupId);
      setMessage('Attendance history record removed');
      await cancelTodayAttendance({
        playerId: selectedPlayer._id,
        groupId,
        date: recordDate
      });
      attendanceRemoved = true;

      const [refreshedPlayer, attendanceRecords] = await Promise.all([
        getPlayer(selectedPlayer._id, { force: true }),
        fetchAttendanceByPlayer(selectedPlayer._id)
      ]);

      const refreshedPlayerWithCount = withAttendancePresentCount(refreshedPlayer, attendanceRecords, '', groupId);

      syncPlayerInAttendanceBoard(refreshedPlayerWithCount, attendanceRecords, groupId);
      setSelectedPlayerIfOpen(refreshedPlayerWithCount);
      if (isSelectedPlayerOpen(refreshedPlayerWithCount._id)) {
        setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
      }
      setEditingAttendanceHistoryId(null);
    } catch (error) {
      if (attendanceRemoved) {
        setEditingAttendanceHistoryId(null);
        setMessage('Attendance history record removed');
      } else {
        localAttendanceOverridesRef.current.delete(overrideKey);
        setSelectedPlayerAttendanceHistory(previousRecords);
        applyOptimisticSelectedPlayer(previousPlayer, previousRecords, groupId);
        setMessage(error.response?.data?.message || 'Unable to remove attendance history record');
      }
    } finally {
      setAttendanceHistoryPending(null);
    }
  };

  const packageMove = usePackageMove(showSelectedPlayerAttendanceHistory && !isEditingSelectedPlayer && !editingAttendanceHistoryId && selectedPlayer?._id, async (record, cycle) => {
    if (!selectedPlayer || pendingAttendanceHistoryIdRef.current || pendingSelectedPlayerMutationRef.current) return;
    const groupId = getPlayerAttendanceGroupId(selectedPlayer);
    const mutation = beginSelectedPlayerMutation('move-attendance');
    const preview = previewPackageMove(selectedPlayer, record, cycle, getCurrentSubscriptionCycleStartValue());
    const showPlayer = player => {
      if (!isLatestSelectedPlayerMutation(mutation)) return;
      const updated = withAttendancePresentCount(player, selectedPlayerAttendanceHistory, '', groupId);
      rememberLocalPlayerOverride(updated);
      syncPlayerInAttendanceBoard(updated, selectedPlayerAttendanceHistory, groupId);
      setSelectedPlayerIfOpen(updated, { updateForm: false });
    };
    try {
      setAttendanceHistoryPending(record._id);
      showPlayer(preview);
      setOpenSubscriptionHistoryKey(cycle);
      const saved = await updatePlayer(selectedPlayer._id, {
        __v: selectedPlayer.__v,
        moveAttendance: { attendanceId: record._id, cycle }
      });
      showPlayer(mergeStablePlayerFields(saved, preview));
      setMessage('Attendance moved');
    } catch (error) {
      showPlayer(selectedPlayer);
      if (isCurrentSelectedPlayerMutation(mutation)) setOpenSubscriptionHistoryKey(openSubscriptionHistoryKey);
      window.alert(error.response?.data?.message || 'Unable to confirm the move. Refresh attendance to check.');
    } finally {
      setAttendanceHistoryPending(null);
      finishSelectedPlayerMutation(mutation);
    }
  });

  const handleCountAttendanceInCurrentSubscription = async (record) => {
    if (!selectedPlayer?._id || !record?._id) {
      return;
    }
    if (pendingAttendanceHistoryIdRef.current) {
      return;
    }

    const confirmed = window.confirm('Count this attendance record as part of the current subscription?');
    if (!confirmed) {
      return;
    }

    const previousPlayer = selectedPlayer;
    const previousRecords = selectedPlayerAttendanceHistory;
    const nextCurrentSubscriptionAttendanceIds = [
      ...getCurrentSubscriptionAttendanceIdSet(selectedPlayer),
      getEntityId(record._id)
    ];
    const nextCurrentSubscriptionExcludedAttendanceIds = [
      ...getCurrentSubscriptionExcludedAttendanceIdSet(selectedPlayer)
    ].filter((recordId) => recordId !== getEntityId(record._id));
    const groupId = getEntityId(record.groupId) || getPlayerAttendanceGroupId(selectedPlayer);
    const optimisticPlayer = withAttendancePresentCount({
      ...selectedPlayer,
      currentSubscriptionAttendanceIds: nextCurrentSubscriptionAttendanceIds,
      currentSubscriptionExcludedAttendanceIds: nextCurrentSubscriptionExcludedAttendanceIds
    }, previousRecords, '', groupId);

    try {
      setMessage('');
      setAttendanceHistoryPending(record._id);
      applyOptimisticSelectedPlayer(optimisticPlayer, previousRecords, groupId);
      setMessage('Attendance record counted in current subscription');
      const savedPlayer = await updatePlayer(selectedPlayer._id, {
        currentSubscriptionAttendanceIds: nextCurrentSubscriptionAttendanceIds,
        currentSubscriptionExcludedAttendanceIds: nextCurrentSubscriptionExcludedAttendanceIds
      });
      const confirmedPlayer = withAttendancePresentCount(
        mergeStablePlayerFields(savedPlayer, optimisticPlayer),
        previousRecords,
        '',
        groupId
      );

      syncPlayerInAttendanceBoard(confirmedPlayer, previousRecords, groupId);
      setSelectedPlayerIfOpen(confirmedPlayer);
      setEditingAttendanceHistoryId(null);
    } catch (error) {
      setSelectedPlayerAttendanceHistory(previousRecords);
      applyOptimisticSelectedPlayer(previousPlayer, previousRecords, groupId);
      setMessage(error.response?.data?.message || 'Unable to count this attendance in current subscription');
    } finally {
      setAttendanceHistoryPending(null);
    }
  };

  const handleRemoveAttendanceFromCurrentSubscription = async (record) => {
    if (!selectedPlayer?._id || !record?._id) {
      return;
    }
    if (pendingAttendanceHistoryIdRef.current) {
      return;
    }

    const confirmed = window.confirm('Remove this attendance record from the current subscription counter?');
    if (!confirmed) {
      return;
    }

    const previousPlayer = selectedPlayer;
    const previousRecords = selectedPlayerAttendanceHistory;
    const nextCurrentSubscriptionAttendanceIds = [...getCurrentSubscriptionAttendanceIdSet(selectedPlayer)]
      .filter((recordId) => recordId !== getEntityId(record._id));
    const nextCurrentSubscriptionExcludedAttendanceIds = [
      ...getCurrentSubscriptionExcludedAttendanceIdSet(selectedPlayer),
      getEntityId(record._id)
    ];
    const groupId = getEntityId(record.groupId) || getPlayerAttendanceGroupId(selectedPlayer);
    const optimisticPlayer = withAttendancePresentCount({
      ...selectedPlayer,
      currentSubscriptionAttendanceIds: nextCurrentSubscriptionAttendanceIds,
      currentSubscriptionExcludedAttendanceIds: nextCurrentSubscriptionExcludedAttendanceIds
    }, previousRecords, '', groupId);

    try {
      setMessage('');
      setAttendanceHistoryPending(record._id);
      applyOptimisticSelectedPlayer(optimisticPlayer, previousRecords, groupId);
      setMessage('Attendance record removed from current subscription');
      const savedPlayer = await updatePlayer(selectedPlayer._id, {
        currentSubscriptionAttendanceIds: nextCurrentSubscriptionAttendanceIds,
        currentSubscriptionExcludedAttendanceIds: nextCurrentSubscriptionExcludedAttendanceIds
      });
      const confirmedPlayer = withAttendancePresentCount(
        mergeStablePlayerFields(savedPlayer, optimisticPlayer),
        previousRecords,
        '',
        groupId
      );

      syncPlayerInAttendanceBoard(confirmedPlayer, previousRecords, groupId);
      setSelectedPlayerIfOpen(confirmedPlayer);
      setEditingAttendanceHistoryId(null);
    } catch (error) {
      setSelectedPlayerAttendanceHistory(previousRecords);
      applyOptimisticSelectedPlayer(previousPlayer, previousRecords, groupId);
      setMessage(error.response?.data?.message || 'Unable to remove this attendance from current subscription');
    } finally {
      setAttendanceHistoryPending(null);
    }
  };

  const handleRevertCurrentSubscription = async () => {
    if (!selectedPlayer?._id || pendingSelectedPlayerMutationRef.current) return;
    const currentKey = getDateInputValue(selectedPlayer.startDate);
    const currentIndex = selectedPlayerSubscriptionHistory.findIndex((cycle) => cycle.key === currentKey);
    const previousCycle = selectedPlayerSubscriptionHistory[(currentIndex >= 0 ? currentIndex : 0) + 1];

    if (!previousCycle) {
      setMessage('No previous subscription found.');
      return;
    }

    const confirmed = window.confirm('Revert this player to the previous subscription and remove the current subscription setup?');
    if (!confirmed) return;

    const mutation = beginSelectedPlayerMutation('revert-subscription');
    const previousPlayer = selectedPlayer;
    const payload = {
      startDate: getDateInputValue(previousCycle.startDate),
      endDate: getDateInputValue(previousCycle.endDate),
      packageName: previousCycle.packageName || '',
      packageClasses: Number(previousCycle.packageClasses || 0),
      packageHours: Number(previousCycle.packageHours || 0),
      payment: Number(previousCycle.payment || 0),
      currentSubscriptionStartedAt: getDateInputValue(previousCycle.startDate),
      currentSubscriptionAttendanceIds: [],
      currentSubscriptionExcludedAttendanceIds: []
    };
    const optimisticPlayer = {
      ...selectedPlayer,
      ...payload
    };
    let savedPlayer = null;

    try {
      setMessage('');
      applyOptimisticSelectedPlayer(optimisticPlayer);
      setMessage('Subscription reverted');
      savedPlayer = await updatePlayer(selectedPlayer._id, payload);
      const committedPlayer = withAttendancePresentCount(
        mergeStablePlayerFields(savedPlayer, optimisticPlayer),
        selectedPlayerAttendanceHistory,
        payload.currentSubscriptionStartedAt
      );
      syncPlayerInAttendanceBoard(committedPlayer, selectedPlayerAttendanceHistory);
      setSelectedPlayerIfOpen(committedPlayer);

      const [refreshedPlayer, attendanceRecords, playerHistory] = await Promise.all([
        getPlayer(selectedPlayer._id, { force: true }),
        fetchAttendanceByPlayer(selectedPlayer._id),
        fetchPlayerHistory(selectedPlayer._id)
      ]);

      if (!isLatestSelectedPlayerMutation(mutation)) return;

      const refreshedHistory = buildSubscriptionHistory(playerHistory.entries || [], refreshedPlayer)
        .filter((cycle) => getLocalDateOnly(cycle.startDate).getTime() <= getLocalDateOnly(attendanceCycleStart(refreshedPlayer)).getTime());
      const refreshedPlayerWithCount = withAttendancePresentCount(
        refreshedPlayer,
        attendanceRecords,
        getCurrentSubscriptionCycleStartValue(refreshedPlayer)
      );

      syncPlayerInAttendanceBoard(refreshedPlayerWithCount, attendanceRecords);
      setSelectedPlayerIfOpen(refreshedPlayerWithCount);
      setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
      setSelectedPlayerSubscriptionHistory(refreshedHistory);
      setOpenSubscriptionHistoryKey(getDateInputValue(refreshedHistory[0]?.startDate));
    } catch (error) {
      if (isLatestSelectedPlayerMutation(mutation)) {
        if (savedPlayer) {
          const committedPlayer = withAttendancePresentCount(
            mergeStablePlayerFields(savedPlayer, optimisticPlayer),
            selectedPlayerAttendanceHistory,
            payload.currentSubscriptionStartedAt
          );
          syncPlayerInAttendanceBoard(committedPlayer, selectedPlayerAttendanceHistory);
          setSelectedPlayerIfOpen(committedPlayer);
          setMessage('Subscription reverted');
        } else {
          applyOptimisticSelectedPlayer(previousPlayer);
          setMessage(error.response?.data?.message || 'Unable to revert subscription');
        }
      }
    } finally {
      finishSelectedPlayerMutation(mutation);
    }
  };

  const handleSaveSelectedPlayerEdit = async (event, options = {}) => {
    event?.preventDefault();
    if (!selectedPlayer?._id || !selectedPlayerForm) {
      return;
    }
    if (pendingSelectedPlayerMutationRef.current) {
      return;
    }
    if (selectedPlayerForm.subscriptionScheduleMode === 'custom' && !selectedPlayerForm.subscriptionCustomDays.length) {
      setMessage('Choose at least one custom attendance day.');
      return;
    }

    const shouldCloseAfterSave = Boolean(options.closeAfterSave);
    const previousPlayer = selectedPlayer;
    const selectedParent = editParents.find((parent) => getEntityId(parent._id) === getEntityId(selectedPlayerForm.parentId));
    const selectedGroupRefs = selectedPlayerForm.groupIds
      .map((groupId) => editGroups.find((group) => getEntityId(group._id) === getEntityId(groupId)) || { _id: groupId, name: '' });
    if (selectedPlayerForm.status === 'waiting-list') {
      selectedPlayerLoadRequestIdRef.current += 1;
      selectedPlayerEditRequestIdRef.current += 1;
      const mutation = beginSelectedPlayerMutation('move-to-waiting-list');
      const waitingPayload = {
        playerName: selectedPlayerForm.fullName || selectedPlayer.fullName || '',
        playerAge: '',
        parentName: selectedParent?.name || selectedPlayer.parentId?.name || '',
        parentPhone: selectedPlayerForm.parentPhone || selectedPlayer.parentPhone || '',
        desiredGroupIds: selectedPlayerForm.groupIds,
        listType: 'waiting',
        notes: selectedPlayerForm.note || ''
      };
      const removedPlayer = {
        ...selectedPlayer,
        status: 'left',
        isDeleted: true,
        groupIds: [],
        groupId: null
      };

      try {
        setMessage('');
        setShowUnsavedExitConfirm(false);
        patchPlayerInAttendanceBoard(removedPlayer);
        selectedPlayerFormDirtyRef.current = false;
        setIsEditingSelectedPlayer(false);
        await createWaitingListEntry(waitingPayload);
        await deletePlayer(selectedPlayer._id);
        if (!isLatestSelectedPlayerMutation(mutation)) return;
        closeSelectedPlayer({ force: true });
        setMessage('Moved to waiting list');
      } catch (err) {
        if (isLatestSelectedPlayerMutation(mutation)) {
          applyOptimisticSelectedPlayer(previousPlayer);
        }
        if (isCurrentSelectedPlayerMutation(mutation)) {
          setSelectedPlayerForm(selectedPlayerForm);
          setIsEditingSelectedPlayer(true);
          selectedPlayerFormDirtyRef.current = true;
        }
        setMessage(err.response?.data?.message || 'Unable to move player to waiting list');
      } finally {
        finishSelectedPlayerMutation(mutation);
      }
      return;
    }
    const becameFrozen = selectedPlayer.status !== 'frozen' && selectedPlayerForm.status === 'frozen';
    const leftFrozen = selectedPlayer.status === 'frozen' && selectedPlayerForm.status !== 'frozen';
    let showInAttendanceWhenFrozen = selectedPlayerForm.showInAttendanceWhenFrozen !== false;
    if (becameFrozen && typeof options.showInAttendanceWhenFrozen !== 'boolean') {
      setPendingFrozenVisibilitySave({ closeAfterSave: shouldCloseAfterSave });
      return;
    }
    if (becameFrozen) {
      showInAttendanceWhenFrozen = options.showInAttendanceWhenFrozen;
    }
    if (leftFrozen) {
      showInAttendanceWhenFrozen = true;
    }
    selectedPlayerLoadRequestIdRef.current += 1;
    selectedPlayerEditRequestIdRef.current += 1;
    const mutation = beginSelectedPlayerMutation('player-edit');
    const updatePayload = {
      ...selectedPlayerForm,
      groupId: selectedPlayerForm.groupIds[0] || '',
      groupIds: selectedPlayerForm.groupIds,
      packageClasses: parseLocalizedNumber(selectedPlayerForm.packageClasses),
      packageHours: parseLocalizedNumber(selectedPlayerForm.packageHours),
      payment: parseLocalizedNumber(selectedPlayerForm.payment),
      freezeNote: selectedPlayerForm.freezeNote,
      showInAttendanceWhenFrozen
    };
    // A compact board has no image yet; only an explicit image edit may replace it.
    if (!selectedPlayerImageDirtyRef.current) delete updatePayload.profileImage;
    const optimisticPlayer = {
      ...selectedPlayer,
      ...updatePayload,
      parentId: selectedParent
        ? {
          ...selectedParent,
          phone: selectedParent.phone || selectedPlayerForm.parentPhone || ''
        }
        : selectedPlayer.parentId,
      parentPhone: selectedPlayerForm.parentPhone,
      groupId: selectedGroupRefs[0] || null,
      groupIds: selectedGroupRefs,
      note: selectedPlayerForm.note,
      makeupClassesNote: selectedPlayerForm.makeupClassesNote,
      freezeNote: selectedPlayerForm.freezeNote
    };
    let savedPlayer = null;

    try {
      setMessage('');
      setShowUnsavedExitConfirm(false);
      setPendingFrozenVisibilitySave(null);
      applyOptimisticSelectedPlayer(optimisticPlayer);
      savedPlayer = await updatePlayer(selectedPlayer._id, updatePayload);

      if (!isLatestSelectedPlayerMutation(mutation)) {
        return;
      }
      selectedPlayerFormDirtyRef.current = false;
      setIsEditingSelectedPlayer(false);
      setMessage('Player updated successfully');
      if (shouldCloseAfterSave) closeSelectedPlayer({ force: true });

      const committedPlayer = mergeStablePlayerFields({
        ...savedPlayer,
        parentId: optimisticPlayer.parentId,
        groupId: optimisticPlayer.groupId,
        groupIds: optimisticPlayer.groupIds
      }, optimisticPlayer);
      syncPlayerInAttendanceBoard(committedPlayer);
      if (!shouldCloseAfterSave) {
        setSelectedPlayerIfOpen(committedPlayer);
      }

      const [attendanceRecords, playerHistory] = await Promise.all([
        fetchAttendanceByPlayer(selectedPlayer._id),
        fetchPlayerHistory(selectedPlayer._id)
      ]);
      const confirmedPlayer = {
        ...optimisticPlayer,
        ...savedPlayer,
        parentId: optimisticPlayer.parentId,
        groupId: optimisticPlayer.groupId,
        groupIds: optimisticPlayer.groupIds
      };
      const refreshedPlayerWithCount = withAttendancePresentCount(confirmedPlayer, attendanceRecords);
      const refreshedHistory = buildSubscriptionHistory(playerHistory.entries || [], confirmedPlayer)
        .filter((cycle) => !attendanceCycleStart(confirmedPlayer) || getLocalDateOnly(cycle.startDate).getTime() <= getLocalDateOnly(attendanceCycleStart(confirmedPlayer)).getTime());

      syncPlayerInAttendanceBoard(refreshedPlayerWithCount, attendanceRecords);
      if (!shouldCloseAfterSave) {
        setSelectedPlayerIfOpen(refreshedPlayerWithCount);
        setSelectedPlayerAttendanceHistory(getRecentAttendanceRecords(attendanceRecords));
        setSelectedPlayerSubscriptionHistory(refreshedHistory);
        setOpenSubscriptionHistoryKey(getDateInputValue(refreshedHistory[0]?.startDate) || getCurrentSubscriptionCycleStartValue(refreshedPlayerWithCount));
      }
    } catch (err) {
      if (isLatestSelectedPlayerMutation(mutation)) {
        if (savedPlayer) {
          const committedPlayer = mergeStablePlayerFields({
            ...savedPlayer,
            parentId: optimisticPlayer.parentId,
            groupId: optimisticPlayer.groupId,
            groupIds: optimisticPlayer.groupIds
          }, optimisticPlayer);
          syncPlayerInAttendanceBoard(committedPlayer);
          if (!shouldCloseAfterSave) {
            setSelectedPlayerIfOpen(committedPlayer);
          }
          setMessage('Player updated successfully');
        } else {
          applyOptimisticSelectedPlayer(previousPlayer);
          if (isCurrentSelectedPlayerMutation(mutation)) {
            setSelectedPlayerForm(selectedPlayerForm);
            setIsEditingSelectedPlayer(true);
            selectedPlayerFormDirtyRef.current = true;
          }
          setMessage(err.response?.data?.message || 'Unable to update player');
        }
      }
      setPendingFrozenVisibilitySave(null);
    } finally {
      finishSelectedPlayerMutation(mutation);
    }
  };

  const formatGroupTime = (group) => [group.startTime, group.endTime].filter(Boolean).join(' - ');
  const formatDate = (date) => date ? new Date(date).toLocaleDateString() : t('notSet');
  const formatNoteTimestamp = (date) => formatPlayerNoteTimestamp(date, language, t('oldNoteDateUnavailable'));
  const getRecentAttendanceRecords = (records) => records;
  const getSubscriptionStartValue = (snapshot, allowInitialFallback = false) => (
    attendanceCycleStart(snapshot)
    || (allowInitialFallback ? (snapshot?.createdAt || '') : '')
  );
  const getSubscriptionCycleStartDate = (snapshot, allowInitialFallback = false) => getDateInputValue(getSubscriptionStartValue(snapshot, allowInitialFallback));
  const getSubscriptionHistoryKey = (snapshot, allowInitialFallback = false) => getSubscriptionCycleStartDate(snapshot, allowInitialFallback);
  const upsertSubscriptionCycle = (cyclesByKey, snapshot, changedAt, allowInitialFallback = false) => {
    if (!snapshot) return;
    const key = getSubscriptionHistoryKey(snapshot, allowInitialFallback);
    if (!key) return;
    cyclesByKey.set(key, {
      key,
      changedAt,
      startDate: getSubscriptionStartValue(snapshot, allowInitialFallback),
      endDate: snapshot.endDate,
      packageName: snapshot.packageName || '',
      packageClasses: Number(snapshot.packageClasses || 0),
      packageHours: Number(snapshot.packageHours || 0),
      payment: Number(snapshot.payment || 0)
    });
  };
  const deleteSubscriptionCycle = (cyclesByKey, snapshot, allowInitialFallback = false) => {
    const key = getSubscriptionHistoryKey(snapshot, allowInitialFallback);
    if (key) {
      return cyclesByKey.delete(key);
    }
    return false;
  };
  const cycleHasPackageDetails = (cycle) => (
    Boolean(cycle.packageName)
    || Number(cycle.packageClasses || 0) > 0
    || Number(cycle.payment || 0) > 0
  );
  const getSubscriptionCycleIdentity = (cycle) => [
    getDateInputValue(cycle.startDate),
    getDateInputValue(cycle.endDate),
    cycle.packageName || '',
    Number(cycle.packageClasses || 0),
    Number(cycle.packageHours || 0),
    Number(cycle.payment || 0)
  ].join('|');
  const normalizeSubscriptionCycles = (cycles) => {
    const sortedAsc = [...cycles]
      .filter((cycle) => cycle.startDate)
      .sort((first, second) => new Date(first.startDate) - new Date(second.startDate));
    const meaningfulCycles = [];
    const seenCycleIdentities = new Set();

    sortedAsc.forEach((cycle) => {
      const identity = getSubscriptionCycleIdentity(cycle);
      if (seenCycleIdentities.has(identity)) {
        return;
      }
      seenCycleIdentities.add(identity);

      const previous = meaningfulCycles[meaningfulCycles.length - 1];
      const startsInsidePrevious = previous?.endDate
        && getLocalDateOnly(cycle.startDate).getTime() <= getLocalDateOnly(previous.endDate).getTime();

      if (startsInsidePrevious && !cycleHasPackageDetails(cycle)) {
        return;
      }

      meaningfulCycles.push(cycle);
    });

    const mergedByStart = new Map();
    meaningfulCycles.forEach((cycle) => {
      const startKey = getDateInputValue(cycle.startDate);
      const existing = mergedByStart.get(startKey);
      const existingChangedAt = new Date(existing?.changedAt || 0).getTime();
      const cycleChangedAt = new Date(cycle.changedAt || 0).getTime();
      if (!existing || cycleChangedAt >= existingChangedAt || (!cycleHasPackageDetails(existing) && cycleHasPackageDetails(cycle))) {
        mergedByStart.set(startKey, cycle);
      }
    });

    return [...mergedByStart.values()]
      .sort((first, second) => new Date(first.startDate) - new Date(second.startDate));
  };
  const buildSubscriptionHistory = (entries = [], player = null) => {
    const sortedEntries = [...entries].sort((first, second) => new Date(first.changedAt) - new Date(second.changedAt));
    const initialEntry = sortedEntries.find((entry) => entry.after && entry.action === 'create');
    const cycles = [];
    const makeCycle = (snapshot, changedAt, allowInitialFallback = false) => {
      const key = getSubscriptionHistoryKey(snapshot, allowInitialFallback);
      if (!snapshot || !key) return null;
      return {
        key,
        changedAt,
        startDate: getSubscriptionStartValue(snapshot, allowInitialFallback),
        subscriptionScheduleMode: snapshot.subscriptionScheduleMode,
        subscriptionCustomDays: snapshot.subscriptionCustomDays,
        endDate: snapshot.endDate,
        packageName: snapshot.packageName || '',
        packageClasses: Number(snapshot.packageClasses || 0),
        packageHours: Number(snapshot.packageHours || 0),
        payment: Number(snapshot.payment || 0)
      };
    };
    const initialSnapshot = initialEntry?.after || sortedEntries.find((entry) => entry.before)?.before || player;
    const initialCycle = makeCycle(initialSnapshot, initialEntry?.changedAt || sortedEntries[0]?.changedAt || new Date().toISOString(), true);
    if (initialCycle) {
      cycles.push(initialCycle);
    }

    sortedEntries.forEach((entry) => {
      if (entry.action === 'create') return;
      const changedFields = entry.changedFields || [];
      const subscriptionFields = ['currentSubscriptionStartedAt', 'startDate', 'endDate', 'packageName', 'packageClasses', 'packageHours', 'payment', 'subscriptionScheduleMode', 'subscriptionCustomDays'];
      const isSubscriptionSnapshot = entry.after?.startDate
        && changedFields.some((field) => subscriptionFields.includes(field));
      if (isSubscriptionSnapshot) {
        const startsNewSubscription = entry.source === 'new-subscription'
          || (!entry.source
            && changedFields.includes('currentSubscriptionStartedAt')
            && getSubscriptionHistoryKey(entry.before) !== getSubscriptionHistoryKey(entry.after));
        const nextCycle = makeCycle(entry.after, entry.changedAt);
        if (!nextCycle) return;

        if (startsNewSubscription) {
          const existingIndex = cycles.findIndex((cycle) => cycle.key === nextCycle.key);
          if (existingIndex >= 0) {
            cycles[existingIndex] = nextCycle;
          } else {
            cycles.push(nextCycle);
          }
          return;
        }

        const previousKey = getSubscriptionHistoryKey(entry.before);
        const editedCycleIndex = cycles.findIndex((cycle) => cycle.key === previousKey);
        if (editedCycleIndex >= 0) {
          cycles[editedCycleIndex] = nextCycle;
        } else if (cycles.length) {
          cycles[cycles.length - 1] = nextCycle;
        }
      }
    });

    const currentCycle = makeCycle(player, new Date().toISOString(), cycles.length === 0);
    if (currentCycle) {
      const existingIndex = cycles.findIndex((cycle) => cycle.key === currentCycle.key);
      if (existingIndex >= 0) {
        cycles[existingIndex] = currentCycle;
      } else {
        cycles.push(currentCycle);
      }
    }

    return normalizeSubscriptionCycles(cycles)
      .sort((first, second) => new Date(second.startDate) - new Date(first.startDate));
  };
  const getAttendanceRecordsForSubscription = (records, cycle, cycles) => {
    const sortedAsc = [...cycles].sort((first, second) => new Date(first.startDate) - new Date(second.startDate));
    const cycleIndex = sortedAsc.findIndex((item) => item.key === cycle.key);
    const nextCycle = sortedAsc[cycleIndex + 1];
    const startTime = getLocalDateOnly(cycle.startDate).getTime();
    const nextStartTime = nextCycle ? getLocalDateOnly(nextCycle.startDate).getTime() : null;
    const currentCycleKey = getCurrentSubscriptionCycleStartValue();
    const isCurrentCycle = cycle.key === currentCycleKey;
    return records.filter((record) => {
      const assigned = selectedPlayer?.attendancePackages?.find(item => item.attendanceId === record._id);
      if (assigned) return assigned.cycle === cycle.key;
      if (isRecordExplicitlyCountedInCurrentSubscription(record)) {
        return isCurrentCycle;
      }
      const recordTime = getLocalDateOnly(record.date).getTime();
      return recordTime >= startTime && (!nextStartTime || recordTime < nextStartTime);
    });
  };
  const isCurrentSubscriptionAttendanceRecord = (record) => {
    return isAttendanceRecordInSubscriptionCycle(record, selectedPlayer);
  };
  const unassignedAttendance = getUnassignedAttendance(selectedPlayerAttendanceHistory,
    selectedPlayerSubscriptionHistory.flatMap((cycle) => getAttendanceRecordsForSubscription(selectedPlayerAttendanceHistory, cycle, selectedPlayerSubscriptionHistory)));
  const attendanceHistoryCycles = unassignedAttendance.length
    ? [...selectedPlayerSubscriptionHistory, { key: 'unassigned-attendance', packageName: 'Attendance records', records: unassignedAttendance }]
    : selectedPlayerSubscriptionHistory;
  const getPlayerGroups = (player) => {
    const groups = player?.groupIds?.length ? player.groupIds : [player?.groupId].filter(Boolean);
    return groups.map((group) => group?.name).filter(Boolean).join(', ');
  };
  const selectedPlayerParentOptions = selectedPlayer?.parentId && typeof selectedPlayer.parentId === 'object' && !editParents.some((parent) => parent._id === selectedPlayer.parentId._id)
    ? [{ ...selectedPlayer.parentId, phone: selectedPlayer.parentPhone || selectedPlayer.parentId.phone || '' }, ...editParents]
    : editParents;
  const subscriptionGroupOptions = [...(editGroups.length ? editGroups : groupColumns)];
  (selectedPlayer?.groupIds?.length ? selectedPlayer.groupIds : [selectedPlayer?.groupId].filter(Boolean)).forEach((group) => {
    const groupId = getEntityId(group._id || group);
    if (groupId && !subscriptionGroupOptions.some((item) => getEntityId(item._id) === groupId)) {
      subscriptionGroupOptions.push(typeof group === 'object' ? group : { _id: groupId, name: 'Current group' });
    }
  });
  const filteredGroupColumns = groupColumns
    .map((group) => {
      const query = search.trim().toLowerCase();
      if (!query) return group;
      const groupMatches = [
        group.name,
        getCleanGroupDays(group).join(' '),
        group.startTime,
        group.endTime
      ].join(' ').toLowerCase().includes(query);
      const players = group.players.filter((player) => [
        player.fullName,
        player.parentId?.name
      ].join(' ').toLowerCase().includes(query));
      return groupMatches ? group : { ...group, players };
    })
    .filter((group) => !search.trim() || group.players.length || [
      group.name,
      getCleanGroupDays(group).join(' '),
      group.startTime,
      group.endTime
    ].join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const attendedGroups = groupColumns.filter((group) => group.markedCount > 0);
  const presentGroups = attendedGroups.filter((group) => group.presentCount > 0);
  const totalPresent = presentGroups.reduce((sum, group) => sum + group.presentCount, 0);
  const donutRadius = 46;
  const donutCenter = 60;
  const donutStrokeWidth = 14;
  const donutCircumference = 2 * Math.PI * donutRadius;
  let donutOffset = 0;
  const donutSegments = presentGroups.map((group) => {
    const segmentLength = totalPresent ? (group.presentCount / totalPresent) * donutCircumference : 0;
    const startOffset = donutOffset;
    const startAngle = (startOffset / donutCircumference) * Math.PI * 2;
    const segment = {
      ...group,
      dashLength: Math.max(0, segmentLength),
      dashOffset: -startOffset,
      capX: donutCenter + donutRadius * Math.cos(startAngle),
      capY: donutCenter + donutRadius * Math.sin(startAngle)
    };
    donutOffset += segmentLength;
    return segment;
  });

  return (
    <div className="dashboard-layout">
      <Sidebar />
      <main className="page-content" hidden={inChat}>
        <div className="page-header">
          <div>
            <h1>{t('attendance')}</h1>
            <p className="page-subtitle">{t('attendanceSubtitle')}</p>
          </div>
          <div className="attendance-summary-card" aria-label="Attendance summary">
            <div className="attendance-donut">
              <svg viewBox="0 0 120 120" role="img">
                <circle className="attendance-donut-track" cx="60" cy="60" r={donutRadius} />
                {donutSegments.map((group) => (
                  <circle
                    className="attendance-donut-segment"
                    cx="60"
                    cy="60"
                    key={group._id}
                    r={donutRadius}
                    stroke={group.color}
                    strokeDasharray={`${group.dashLength} ${donutCircumference}`}
                    strokeDashoffset={group.dashOffset}
                    onMouseEnter={() => setHoveredSummaryGroup(group)}
                    onMouseLeave={() => setHoveredSummaryGroup(null)}
                    onClick={() => setSelectedSummaryGroup(group)}
                  />
                ))}
                {donutSegments.map((group) => (
                  <circle
                    className="attendance-donut-cap"
                    cx={group.capX}
                    cy={group.capY}
                    fill={group.color}
                    key={`${group._id}-cap`}
                    r={donutStrokeWidth / 2}
                    onMouseEnter={() => setHoveredSummaryGroup(group)}
                    onMouseLeave={() => setHoveredSummaryGroup(null)}
                    onClick={() => setSelectedSummaryGroup(group)}
                  />
                ))}
              </svg>
              <div className="attendance-donut-center">
                <strong>{totalPresent}</strong>
                <span>{t('total')}</span>
              </div>
              {hoveredSummaryGroup && (
                <div className="attendance-donut-tooltip">
                  <strong>{hoveredSummaryGroup.name}</strong>
                  <span>{hoveredSummaryGroup.presentCount}/{hoveredSummaryGroup.players.length}</span>
                  <small>{t('clickForDetails')}</small>
                </div>
              )}
            </div>
            <div className="attendance-summary-legend">
              {attendedGroups.length ? attendedGroups.map((group) => (
                <span
                  key={group._id}
                  onClick={() => setSelectedSummaryGroup(group)}
                >
                  <i style={{ background: group.color }} />
                  {group.presentCount}/{group.players.length}
                </span>
              )) : <span><i />0/0</span>}
            </div>
          </div>
        </div>

        <div className="attendance-toolbar">
          {message && <p className="alert-info">{message}</p>}
          <div className="attendance-date-picker">
            <span>{selectedAttendanceDateLabel}</span>
            <button
              type="button"
              disabled={pendingAttendanceKeys.length > 0}
              aria-label="Choose attendance date"
              onClick={() => {
                const input = attendanceDateInputRef.current;
                if (!input) return;
                if (typeof input.showPicker === 'function') {
                  input.showPicker();
                } else {
                  input.click();
                }
              }}
            />
            <input
              ref={attendanceDateInputRef}
              disabled={pendingAttendanceKeys.length > 0}
              type="date"
              min={attendanceRangeStartValue}
              max={todayDateValue}
              value={selectedAttendanceDate}
              onChange={(event) => setSelectedAttendanceDate(event.target.value || todayDateValue)}
              aria-label="Attendance date"
            />
          </div>
          <label className="table-search attendance-search">
            <span>Search</span>
            <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search students or groups..." />
          </label>
          <button
            type="button"
            className="btn-secondary"
            onClick={() => loadAttendanceBoard({ force: true, date: selectedAttendanceDate })}
            disabled={isAttendanceBoardTransitioning || isRefreshing || pendingAttendanceKeys.length > 0}
          >
            {isRefreshing ? 'Refreshing...' : t('refresh')}
          </button>
        </div>

        {isAttendanceDateOutOfRange && (
          <div className="attendance-range-warning">
            Out of range <span>(maximum range is 3 months)</span>
          </div>
        )}

        <DataStatus state={{ loading: marksLoading && !isLoading, error: boardLoadError }} retry={() => loadAttendanceBoard({ force: true })} />
        {isAttendanceBoardTransitioning ? (
          <div className="attendance-board-loading" role="status" aria-live="polite">
            <span className="loading-spinner" />
            <strong>{t('loadingAttendanceBoard')}</strong>
          </div>
        ) : (
          <div className="attendance-board" ref={attendanceBoardRef}>
            {filteredGroupColumns.map((group) => (
              <section
                className={`attendance-group attendance-group-marked${draggedGroupId === group._id ? ' is-dragging' : ''}${dragOverGroupId === group._id && draggedGroupId !== group._id ? ' is-drag-target' : ''}`}
                key={group._id}
                data-group-id={group._id}
                style={getGroupStyle(group)}
                onDragOver={(event) => handleDragOver(event, group._id)}
                onDrop={(event) => handleDrop(event, group._id)}
              >
                <div
                  className="attendance-group-header"
                  draggable
                  onDragStart={(event) => handleDragStart(event, group._id)}
                  onDragEnd={handleDragEnd}
                  onPointerDown={(event) => handlePointerDown(event, group._id)}
                >
                  <div>
                    <h2>{group.name}</h2>
                    <p>
                      {getCleanGroupDays(group).join(', ') || t('noDaysSet')}
                      {formatGroupTime(group) && ` | ${formatGroupTime(group)}`}
                    </p>
                  </div>
                  <div className="attendance-group-header-meta">
                    <span>{group.players.length}/{group.maxCapacity || '-'}</span>
                    <small>Drag</small>
                  </div>
                </div>

                <div className="attendance-player-list">
                  {group.players.length ? group.players.map((player) => {
                    const isFrozen = isPlayerFrozen(player);
                    const isExpired = isPlayerSubscriptionExpired(player);
                    const packageCounter = getPlayerPackageCounter(player);
                    const moneyState = getAttendanceMoneyState(player.paymentRemainingAmount);
                    const adminStatusLabel = isExpired
                      ? (player.subscriptionNeedsAttention ? 'Review' : 'Expired')
                      : (isFrozen ? t('frozenStatus') : (player.status && player.status !== 'active' ? player.status : ''));
                    return (
                      <article className={`attendance-player-card${isFrozen ? ' is-frozen' : ''}${isExpired ? ' is-expired' : ''}${player.attendanceAlertEnabled ? ' is-attention-alert' : ''}`} key={player._id}>
                        {player.attendanceAlertEnabled && <span className="attendance-review-pulse" aria-hidden="true" />}
                        <button type="button" className="attendance-player-main" disabled={isAttendanceActionPending(player._id, group._id)} onClick={() => handleSelectPlayer(player)}>
                          <strong>{player.fullName}</strong>
                          <span>{player.parentId?.name || player.parentName || t('noParent')}</span>
                          <em className="attendance-package-counter">
                            {packageCounter.total > 0 ? `${packageCounter.used}/${packageCounter.total}` : packageCounter.used}
                          </em>
                          {moneyState && (
                            <em className={moneyState.className}>{moneyState.label}</em>
                          )}
                          {isExpired && isMakeupWeek(player) ? (
                            <span className="attendance-expiry-stack">
                              <em className="attendance-makeup-week">Makeup Week</em>
                              <em className="attendance-expired-badge">Expired</em>
                            </span>
                          ) : isExpired && (
                            <em className="attendance-expired-badge">{player.subscriptionNeedsAttention ? 'Review' : 'Expired'}</em>
                          )}
                          {isFrozen && (
                            <em className="attendance-frozen-badge">❄ {t('frozenStatus')}</em>
                          )}
                          {!isExpired && !isFrozen && adminStatusLabel && (
                            <em className="attendance-admin-status-badge">{adminStatusLabel}</em>
                          )}
                          {player.todayAttendance && (
                            <em className={`attendance-status-pill attendance-status-pill-${player.todayAttendance.status}`}>
                              {player.todayAttendance.status}
                            </em>
                          )}
                        </button>
                        <div className="attendance-actions">
                          <button
                            type="button"
                            className={`btn-present ${player.todayAttendance?.status === 'present' ? 'active' : ''}`}
                            onClick={() => handleAction(player, group._id, 'present')}
                            disabled={marksLoading || Boolean(boardLoadError) || isAttendanceActionPending(player._id, group._id)}
                          >
                            {t('present')}
                          </button>
                          <button
                            type="button"
                            className={`btn-absent ${player.todayAttendance?.status === 'absent' ? 'active' : ''}`}
                            onClick={() => handleAction(player, group._id, 'absent')}
                            disabled={marksLoading || Boolean(boardLoadError) || isAttendanceActionPending(player._id, group._id)}
                          >
                            {t('absent')}
                          </button>
                          {player.todayAttendance && (
                            <button
                              type="button"
                              className="btn-cancel-attendance"
                              onClick={() => handleCancelAttendance(player, group._id)}
                              disabled={marksLoading || Boolean(boardLoadError) || isAttendanceActionPending(player._id, group._id)}
                            >
                              {isAttendanceActionPending(player._id, group._id) ? 'Saving...' : 'Cancel'}
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  }) : <p className="empty-state">{t('noStudentsInGroup')}</p>}
                </div>
              </section>
            ))}
          </div>
        )}

        {selectedPlayer && (
          <div className={showPlayerMessageModal ? "student-modal-backdrop alongside-message" : "student-modal-backdrop"} role="presentation" onClick={(event) => showPlayerMessageModal ? closePlayerMessageModal() : closeSelectedPlayer({ force: Boolean(event.nativeEvent?.modalExitConfirmed) })}>
            <section className="student-modal player-details-modal" role="dialog" aria-modal="true" aria-label={t('studentDetails')} onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <h2>{selectedPlayer.fullName}</h2>
                  <p>{getPlayerGroups(selectedPlayer) || t('noGroupAssigned')}</p>
                </div>
                <div className="student-modal-header-actions">
                  {!isEditingSelectedPlayer && (
                    <>
                      <button type="button" className="new-subscription-button compact" onClick={openSubscriptionModal}>
                        <span>New Subscription</span>
                      </button>
                      <Link className="attendance-pay" to="/payments" state={{ payPlayerId: selectedPlayer._id }}>Pay</Link>
                      <button type="button" className="level-button compact" onClick={openLevelModal}>Level</button>
                      <button type="button" className="btn-primary" onClick={handleStartEditSelectedPlayer}>{t('edit')}</button>
                    </>
                  )}
                  <button type="button" className="btn-secondary" onClick={() => closeSelectedPlayer()}>{t('close')}</button>
                </div>
              </div>

              <DataStatus state={loadStates.selectedPlayer} />
              {isEditingSelectedPlayer && selectedPlayerForm ? (
                <form className="student-modal-edit-form" onSubmit={handleSaveSelectedPlayerEdit}>
                  <div className="student-modal-edit-grid">
                    <div className="student-modal-edit-grid-full player-form-photo-row">
                      {selectedPlayerForm.profileImage ? (
                        <button
                          type="button"
                          className="profile-image-open-button"
                          onClick={() => setPreviewProfileImage(selectedPlayerForm.profileImage)}
                        >
                          <span className="player-avatar is-large"><img src={selectedPlayerForm.profileImage} alt="" /></span>
                        </button>
                      ) : (
                        <div className="player-avatar is-large">
                          <span>{selectedPlayerForm.fullName?.charAt(0) || '?'}</span>
                        </div>
                      )}
                      <label>
                        <span>Profile picture</span>
                        <input type="file" accept="image/*" onChange={handleSelectedPlayerProfileImageChange} />
                      </label>
                      {selectedPlayerForm.profileImage && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={() => {
                            selectedPlayerFormDirtyRef.current = true;
                            selectedPlayerImageDirtyRef.current = true;
                            setSelectedPlayerForm((current) => ({ ...current, profileImage: '' }));
                          }}
                        >
                          Remove picture
                        </button>
                      )}
                    </div>
                    <label>
                      <span>{t('name')}</span>
                      <input name="fullName" value={selectedPlayerForm.fullName} onChange={handleSelectedPlayerFormChange} required />
                    </label>
                    <label>
                      <span>{t('dateOfBirth')}</span>
                      <input name="dateOfBirth" type="date" value={selectedPlayerForm.dateOfBirth} onChange={handleSelectedPlayerFormChange} />
                      {selectedPlayerForm.dateOfBirth && <small>Age: {getPlayerAge(selectedPlayerForm.dateOfBirth)}</small>}
                    </label>
                    <label>
                      <span>{t('parent')}</span>
                      <select name="parentId" value={selectedPlayerForm.parentId} onChange={handleSelectedPlayerFormChange} required>
                        <option value="">{t('selectParent')}</option>
                        {selectedPlayerParentOptions.map((parent) => (
                          <option key={parent._id} value={parent._id}>
                            {parent.phone ? `${parent.name} (${parent.phone})` : parent.name}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label>
                      <span>{t('parentPhone')}</span>
                      <input name="parentPhone" value={selectedPlayerForm.parentPhone} onChange={handleSelectedPlayerFormChange} />
                    </label>
                    <label>
                      <span>{t('status')}</span>
                      <select name="status" value={selectedPlayerForm.status} onChange={handleSelectedPlayerFormChange}>
                        <option value="active">{t('activeStatus')}</option>
                        <option value="expired">{t('expiredStatus')}</option>
                        <option value="frozen">{t('frozenStatus')}</option>
                        <option value="tryout">{t('tryoutStatus')}</option>
                        <option value="left">{t('leftStatus')}</option>
                        <option value="waiting-list">Waiting List</option>
                      </select>
                    </label>
                    <label>
                      <span>{t('makeupClasses')}</span>
                      <input name="makeupClassesNote" value={selectedPlayerForm.makeupClassesNote} onChange={handleSelectedPlayerFormChange} />
                    </label>
                    <div className="student-modal-date-row">
                      <label>
                        <span>{t('startDate')}</span>
                        <input name="startDate" type="date" value={selectedPlayerForm.startDate} onChange={handleSelectedPlayerFormChange} />
                      </label>
                      <label>
                        <span>{t('endDate')}</span>
                        <input name="endDate" type="date" value={selectedPlayerForm.endDate} onChange={handleSelectedPlayerFormChange} />
                      </label>
                    </div>
                    <label>
                      <span>{t('package')}</span>
                      <select name="packageName" value={selectedPlayerForm.packageName} onChange={handleSelectedPlayerFormChange}>
                        <option value="">{t('selectPackage')}</option>
                        {packageOptions.map((option) => (
                          <option key={option.label} value={option.label}>{option.label}</option>
                        ))}
                        <option value="custom">{t('customPackage')}</option>
                      </select>
                    </label>
                    <label>
                      <span>{t('payment')}</span>
                      <input name="payment" type="text" inputMode="decimal" value={selectedPlayerForm.payment} onChange={handleSelectedPlayerFormChange} />
                    </label>
                    <label>
                      <span>{t('classes')}</span>
                      <input name="packageClasses" type="text" inputMode="numeric" value={selectedPlayerForm.packageClasses} onChange={handleSelectedPlayerFormChange} />
                    </label>
                    <label>
                      <span>{t('hours')}</span>
                      <input name="packageHours" type="text" inputMode="decimal" value={selectedPlayerForm.packageHours} onChange={handleSelectedPlayerFormChange} />
                    </label>
                    <div className="student-modal-edit-grid-full subscription-schedule-box player-edit-schedule-box">
                      <div>
                        <strong>Attendance schedule</strong>
                        <small>Change the weekly days and calculated end date.</small>
                      </div>
                      <div className="subscription-schedule-toggle">
                        <button
                          type="button"
                          className={selectedPlayerForm.subscriptionScheduleMode === 'auto' ? 'is-active' : ''}
                          onClick={() => handleSelectedPlayerScheduleModeChange('auto')}
                        >
                          Auto from groups
                        </button>
                        <button
                          type="button"
                          className={selectedPlayerForm.subscriptionScheduleMode === 'custom' ? 'is-active' : ''}
                          onClick={() => handleSelectedPlayerScheduleModeChange('custom')}
                        >
                          Custom days
                        </button>
                      </div>
                      {selectedPlayerForm.subscriptionScheduleMode === 'custom' && (
                        <div className="subscription-day-picker" aria-label="Player subscription days">
                          {SUBSCRIPTION_DAY_OPTIONS.map(([label, dayIndex]) => (
                            <button
                              key={dayIndex}
                              type="button"
                              className={selectedPlayerForm.subscriptionCustomDays.includes(dayIndex) ? 'is-active' : ''}
                              onClick={() => handleSelectedPlayerCustomDayToggle(dayIndex)}
                            >
                              {label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                    <label className="student-modal-edit-grid-full">
                      <span>{t('note')}</span>
                      <textarea name="note" value={selectedPlayerForm.note} onChange={handleSelectedPlayerFormChange} placeholder={t('discountNotePlaceholder')} />
                      {decodeDisplayText(selectedPlayer.note) && (
                        <small className="player-note-timestamp">{t('lastEdit')}: {formatNoteTimestamp(selectedPlayer.noteUpdatedAt)}</small>
                      )}
                    </label>
                    {(selectedPlayerForm.status === 'frozen' || selectedPlayerForm.freezeNote) && (
                      <label className="student-modal-edit-grid-full">
                        <span>Freeze</span>
                        <textarea name="freezeNote" value={selectedPlayerForm.freezeNote} onChange={handleSelectedPlayerFormChange} />
                      </label>
                    )}
                  </div>

                  <div className="student-modal-edit-groups">
                    <span>{t('group')}</span>
                    <div className="multi-select-list">
                      {editGroups.length ? editGroups.map((group) => (
                        <label className="multi-select-option" key={group._id}>
                          <input
                            type="checkbox"
                            checked={selectedPlayerForm.groupIds.includes(group._id)}
                            onChange={() => handleSelectedPlayerGroupToggle(group._id)}
                          />
                          <span>
                            <strong>{group.name}</strong>
                            <small>{[getCleanGroupDays(group).join(', '), [group.startTime, group.endTime].filter(Boolean).join(' - ')].filter(Boolean).join(' | ')}</small>
                          </span>
                        </label>
                      )) : <p className="empty-state">{t('noGroupsFound')}</p>}
                    </div>
                  </div>

                  <div className="student-modal-edit-actions">
                    <button type="submit" className="btn-primary">{t('savePlayer')}</button>
                    <button type="button" className="btn-secondary" onClick={handleCancelSelectedPlayerEdit}>{t('cancel')}</button>
                  </div>
                </form>
              ) : (
                <>
                  <div className="student-info-grid">
                    <div className="student-info-name-card">
                      <span>{t('name')}</span>
                      <div>
                        <strong>{selectedPlayer.fullName || t('notSet')}</strong>
                        {selectedPlayer.profileImage && (
                          <button
                            type="button"
                            className="profile-image-open-button is-compact"
                            onClick={() => setPreviewProfileImage(selectedPlayer.profileImage)}
                            aria-label="Open profile picture"
                          >
                            <span className="player-avatar"><img src={selectedPlayer.profileImage} alt="" /></span>
                          </button>
                        )}
                      </div>
                    </div>
                    <div><span>{t('dateOfBirth')}</span><strong>{selectedPlayer.dateOfBirth ? `${formatDate(selectedPlayer.dateOfBirth)} (${getPlayerAge(selectedPlayer.dateOfBirth)} years)` : t('notSet')}</strong></div>
                    <div><span>{t('parent')}</span><strong>{selectedPlayer.parentId?.name || selectedPlayer.parentName || t('notSet')}</strong></div>
                    <div><span>{t('parentPhone')}</span><strong>{selectedPlayer.parentPhone || t('notSet')}</strong></div>
                    <div>
                      <span>{t('status')}</span>
                      <strong>{selectedPlayer.status || t('notSet')}</strong>
                    </div>
                    <div><span>{t('makeupClasses')}</span><strong>{decodeDisplayText(selectedPlayer.makeupClassesNote) || t('notSet')}</strong></div>
                    <div className="player-note-summary">
                      <span>{t('note')}</span>
                      <strong>{decodeDisplayText(selectedPlayer.note) || t('notSet')}</strong>
                      {decodeDisplayText(selectedPlayer.note) && (
                        <small className="player-note-timestamp">{t('lastEdit')}: {formatNoteTimestamp(selectedPlayer.noteUpdatedAt)}</small>
                      )}
                    </div>
                    <div className="player-direct-message-card">
                      <span>{t('directNotification')}</span>
                      <button type="button" className="player-direct-message-button" onClick={openPlayerMessageModal}>
                        <span aria-hidden="true">✉</span>
                        <strong>{t('sendMessage')}</strong>
                      </button>
                      {(selectedPlayer.parentId?.userId?._id || selectedPlayer.parentId?.userId) && (
                        <Link
                          className="notification-chat-button player-direct-chat-button"
                          ref={chatLinkRef}
                          state={{ fromAttendance: true }}
                          onClick={() => { pagePosition.current = { x: window.scrollX, y: window.scrollY }; }}
                          to={`/attendance/chat?parent=${encodeURIComponent(selectedPlayer.parentId.userId?._id || selectedPlayer.parentId.userId)}`}
                        >
                          <span aria-hidden="true">{String.fromCodePoint(0x1F4AC)}</span>
                          <strong>Chat</strong>
                        </Link>
                      )}
                      <small>{t('sendDirectlyToParent')}</small>
                    </div>
                    {selectedPlayer.freezeNote && (
                      <div className="student-info-grid-full freeze-note-panel">
                        <span>Freeze</span>
                        <strong>{decodeDisplayText(selectedPlayer.freezeNote)}</strong>
                      </div>
                    )}
                    <div className="student-info-date-row">
                      <div><span>{t('startDate')}</span><strong>{formatDate(selectedPlayer.startDate)}</strong></div>
                      <div><span>{t('endDate')}</span><strong>{formatDate(selectedPlayer.endDate)}</strong></div>
                    </div>
                    <div><span>{t('package')}</span><strong>{selectedPlayer.packageName ? (selectedPlayer.packageName === 'custom' ? t('customPackage') : selectedPlayer.packageName) : t('notSet')}</strong></div>
                    <div><span>{t('payment')}</span><strong>{selectedPlayer.payment ?? 0}</strong></div>
                    <div><span>{t('classes')}</span><strong>{selectedPlayer.packageClasses ?? 0}</strong></div>
                    <div><span>{t('hours')}</span><strong>{selectedPlayer.packageHours ?? 0}</strong></div>
                    <div className="student-info-grid-full due-adjustment-box">
                      <div>
                        <span>Attendance due</span>
                        <strong>{getAttendanceMoneyState(selectedPlayer.paymentRemainingAmount)?.label || 'Due 0'}</strong>
                      </div>
                      <form className="due-adjustment-actions" onSubmit={handleSetAttendanceDue}>
                        <input
                          type="text"
                          inputMode="decimal"
                          value={dueAdjustmentForm}
                          onChange={(event) => {
                            setDueAdjustmentForm(normalizeDigits(event.target.value));
                            setDueAdjustmentStatus(null);
                          }}
                          aria-label="Attendance due amount"
                          aria-invalid={dueAdjustmentStatus?.kind === 'error'}
                          placeholder="100 due / -100 credit"
                        />
                        <button
                          type="submit"
                          className="btn-secondary"
                          disabled={Boolean(pendingSelectedPlayerMutation) || isSavingDueAdjustment || dueAdjustmentForm === ''}
                        >
                          {isSavingDueAdjustment ? 'Saving...' : 'Edit due'}
                        </button>
                        {dueAdjustmentStatus && (
                          <small className="due-adjustment-status" role={dueAdjustmentStatus.kind === 'error' ? 'alert' : 'status'}>
                            {dueAdjustmentStatus.text}
                          </small>
                        )}
                        {pendingSelectedPlayerMutation && !isSavingDueAdjustment && <small role="status">Please wait for the current save to finish.</small>}
                      </form>
                    </div>
                    <div className={`student-info-grid-full subscription-attention-box${selectedPlayer.subscriptionNeedsAttention ? ' is-active' : ''}`}>
                      <span>Subscription highlight</span>
                      <strong>
                        {selectedPlayer.subscriptionNeedsAttention
                          ? 'This player is intentionally highlighted.'
                          : 'Mark this player red for admin review.'}
                      </strong>
                      {selectedPlayer.subscriptionNeedsAttention ? (
                        <button type="button" className="btn-secondary" onClick={handleClearSubscriptionAttention} disabled={Boolean(pendingSelectedPlayerMutation)}>Clear red highlight</button>
                      ) : (
                        <button type="button" className="btn-secondary" onClick={handleSetSubscriptionAttention} disabled={Boolean(pendingSelectedPlayerMutation)}>Set highlight</button>
                      )}
                    </div>
                    <div className={`student-info-grid-full subscription-attention-box${selectedPlayer.attendanceAlertEnabled ? ' is-active' : ''}`}>
                      <span>Attendance alert dot</span>
                      <strong>
                        {selectedPlayer.attendanceAlertEnabled
                          ? 'A pulsing red dot is visible on this attendance card.'
                          : 'Show a pulsing red dot on this attendance card.'}
                      </strong>
                      {selectedPlayer.attendanceAlertEnabled ? (
                        <button type="button" className="btn-secondary" onClick={() => handleAttendanceAlertToggle(false)} disabled={Boolean(pendingSelectedPlayerMutation)}>Clear alert dot</button>
                      ) : (
                        <button type="button" className="btn-secondary" onClick={() => handleAttendanceAlertToggle(true)} disabled={Boolean(pendingSelectedPlayerMutation)}>Enable alert dot</button>
                      )}
                    </div>
                  </div>
                  <div className="student-modal-history-panel">
                    <div className="subscription-history-toolbar">
                      <button
                        type="button"
                        className="btn-secondary"
                        onClick={() => setShowSelectedPlayerAttendanceHistory((current) => !current)}
                      >
                        Attendance History
                      </button>
                      {selectedPlayerSubscriptionHistory.length > 1 && (
                        <button
                          type="button"
                          className="btn-secondary"
                          onClick={handleRevertCurrentSubscription}
                          disabled={Boolean(pendingSelectedPlayerMutation)}
                        >
                          Revert to previous class
                        </button>
                      )}
                    </div>
                    {showSelectedPlayerAttendanceHistory && (
                      <div className="student-history-list">
                        <small role="status">{pendingSelectedPlayerMutation === 'move-attendance' ? 'Saving move…' : packageMove.held
                          ? 'Drop on a package or click its header. Esc to cancel.'
                          : 'Drag a session onto another package, or double-click to select it.'}</small>
                        <DataStatus state={loadStates.selectedAttendance} />
                        <DataStatus state={loadStates.selectedHistory} />
                        {loadStates.selectedAttendance?.loading || loadStates.selectedAttendance?.error || loadStates.selectedHistory?.loading || loadStates.selectedHistory?.error ? null : attendanceHistoryCycles.length ? attendanceHistoryCycles.map((cycle) => {
                          const records = cycle.records || getAttendanceRecordsForSubscription(selectedPlayerAttendanceHistory, cycle, selectedPlayerSubscriptionHistory);
                          const isOpen = openSubscriptionHistoryKey === cycle.key;
                          const isCurrentCycle = cycle.key === getCurrentSubscriptionCycleStartValue();
                          const presentCount = isCurrentCycle
                            ? countAttendanceForCycle(selectedPlayerAttendanceHistory, selectedPlayer)
                            : countAttendanceForCycle(records);
                          return (
                            <div className="subscription-history-group" key={cycle.key}>
                              <button type="button" {...packageMove.target(cycle)} className={`subscription-history-summary${isCurrentCycle ? ' is-current-subscription' : ''}`} onClick={() => { if (!packageMove.choose(cycle)) setOpenSubscriptionHistoryKey(isOpen ? '' : cycle.key); }}>
                                <span>
                                  <strong>{cycle.packageName || 'Subscription'}</strong>
                                  {!cycle.records && <small>{formatDate(cycle.startDate)} - {formatDate(cycle.endDate)}</small>}
                                </span>
                                <b>{cycle.records ? records.length : `${presentCount}/${cycle.packageClasses || 0}`}</b>
                              </button>
                              {isOpen && (
                                <div className="subscription-history-records">
                                  {records.length ? records.map((record) => {
                                    const isCurrentRecord = isCurrentSubscriptionAttendanceRecord(record);
                                    const outsideSchedule = isOutsideCustomSchedule(isCurrentCycle ? selectedPlayer : cycle, record.date);
                                    const scheduleHint = language === 'ar' ? 'خارج أيام الاشتراك المحددة' : 'Outside the scheduled subscription days';
                                    return (
                                      <div {...packageMove.row(record, cycle.key, Boolean(!record._id || pendingAttendanceHistoryId || pendingSelectedPlayerMutation || editingAttendanceHistoryId || loadStates.selectedPlayer?.loading))}
                                        className={`student-history-row${isCurrentCycle && isCurrentRecord && !isPlayerSubscriptionExpired(selectedPlayer) ? ' is-current-subscription' : ''} attendance-history-${record.status}`} key={record._id}>
                                        <span className="attendance-history-date">
                                          {new Date(record.date).toLocaleDateString(undefined, { timeZone: 'UTC' })}
                                          {outsideSchedule && <span className="off-schedule-dot" role="img" aria-label={scheduleHint} title={scheduleHint} />}
                                        </span>
                                        <strong>{record.status}</strong>
                                        <span>{record.checkInTime ? new Date(record.checkInTime).toLocaleTimeString() : '-'}</span>
                                        <div className="student-history-actions">
                                          {editingAttendanceHistoryId === record._id ? (
                                            <>
                                              <button type="button" className="btn-present compact" onClick={() => handleAttendanceHistoryStatusChange(record, 'present')} disabled={pendingAttendanceHistoryId === record._id}>{pendingAttendanceHistoryId === record._id ? 'Saving...' : 'Present'}</button>
                                              <button type="button" className="btn-absent compact" onClick={() => handleAttendanceHistoryStatusChange(record, 'absent')} disabled={pendingAttendanceHistoryId === record._id}>Absent</button>
                                              <button type="button" className="btn-secondary compact" onClick={() => handleAttendanceHistoryCancel(record)} disabled={pendingAttendanceHistoryId === record._id}>Delete</button>
                                              {isCurrentRecord ? (
                                                <button type="button" className="btn-secondary compact" onClick={() => handleRemoveAttendanceFromCurrentSubscription(record)} disabled={pendingAttendanceHistoryId === record._id}>Remove from current sub</button>
                                              ) : (
                                                <button type="button" className="btn-secondary compact" onClick={() => handleCountAttendanceInCurrentSubscription(record)} disabled={pendingAttendanceHistoryId === record._id}>Count in current sub</button>
                                              )}
                                              <button type="button" className="btn-secondary compact" onClick={() => setEditingAttendanceHistoryId(null)} disabled={pendingAttendanceHistoryId === record._id}>Cancel</button>
                                            </>
                                          ) : (
                                            <button type="button" className="btn-secondary compact" onClick={() => setEditingAttendanceHistoryId(record._id)} disabled={Boolean(pendingAttendanceHistoryId)}>Edit</button>
                                          )}
                                        </div>
                                      </div>
                                    );
                                  }) : <p className="empty-state">No attendance records in this subscription.</p>}
                                </div>
                              )}
                            </div>
                          );
                        }) : <p className="empty-state">No subscription history found.</p>}
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          </div>
        )}

        {previewProfileImage && (
          <div className="profile-image-preview-backdrop" role="presentation" onClick={() => setPreviewProfileImage('')}>
            <section className="profile-image-preview-dialog" role="dialog" aria-modal="true" aria-label="Profile picture preview" onClick={(event) => event.stopPropagation()}>
              <button type="button" className="btn-secondary" onClick={() => setPreviewProfileImage('')}>{t('close')}</button>
              <img src={previewProfileImage} alt="" />
            </section>
          </div>
        )}

        {showUnsavedExitConfirm && (
          <div className="student-modal-backdrop unsaved-exit-backdrop" role="presentation" onClick={() => setShowUnsavedExitConfirm(false)}>
            <section className="unsaved-exit-dialog" role="dialog" aria-modal="true" aria-label="Unsaved changes" onClick={(event) => event.stopPropagation()}>
              <div>
                <h2>Edit in progress</h2>
                <p>You are editing this player. Choose how you would like to continue.</p>
              </div>
              <div className="unsaved-exit-actions">
                <button type="button" className="btn-secondary" onClick={() => setShowUnsavedExitConfirm(false)}>Keep editing</button>
                <button type="button" className="btn-secondary" onClick={() => closeSelectedPlayer({ force: true })}>Exit without saving</button>
                <button type="button" className="btn-primary" onClick={() => handleSaveSelectedPlayerEdit(null, { closeAfterSave: true })}>Save and exit</button>
              </div>
            </section>
          </div>
        )}

        {pendingFrozenVisibilitySave && (
          <div className="student-modal-backdrop unsaved-exit-backdrop" role="presentation">
            <section className="frozen-visibility-dialog" role="dialog" aria-modal="true" aria-label="Frozen attendance visibility" onClick={(event) => event.stopPropagation()}>
              <div className="frozen-visibility-icon">Frozen</div>
              <div>
                <h2>Where should this frozen player appear?</h2>
                <p>Choose whether the player stays on the attendance board for quick check-in, or moves only to the Frozen list.</p>
              </div>
              <label className="frozen-note-field">
                <span>Freeze note</span>
                <textarea
                  value={selectedPlayerForm?.freezeNote || ''}
                  onChange={(event) => {
                    selectedPlayerFormDirtyRef.current = true;
                    setSelectedPlayerForm((current) => ({ ...current, freezeNote: event.target.value }));
                  }}
                  placeholder="Write a private note for this freeze..."
                />
              </label>
              <div className="frozen-visibility-options">
                <button
                  type="button"
                  className="frozen-visibility-option keep-visible"
                  onClick={() => handleSaveSelectedPlayerEdit(null, {
                    closeAfterSave: pendingFrozenVisibilitySave.closeAfterSave,
                    showInAttendanceWhenFrozen: true
                  })}
                >
                  <span>Keep on attendance</span>
                  <small>Visible in the group board with a frozen badge.</small>
                </button>
                <button
                  type="button"
                  className="frozen-visibility-option frozen-only"
                  onClick={() => handleSaveSelectedPlayerEdit(null, {
                    closeAfterSave: pendingFrozenVisibilitySave.closeAfterSave,
                    showInAttendanceWhenFrozen: false
                  })}
                >
                  <span>Frozen list only</span>
                  <small>Hide from attendance and keep under Frozen.</small>
                </button>
              </div>
              <div className="unsaved-exit-actions">
                <button type="button" className="btn-secondary" onClick={() => setPendingFrozenVisibilitySave(null)}>Back to edit</button>
              </div>
            </section>
          </div>
        )}

        {showSubscriptionModal && selectedPlayer && (
          <div className="student-modal-backdrop" role="presentation" onClick={(event) => {
            if (event.nativeEvent?.modalExitConfirmed) setShowSubscriptionModal(false);
            else closeSubscriptionModal();
          }}>
            <div className="student-modal new-subscription-modal" role="dialog" aria-modal="true" onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <h2>New Subscription</h2>
                  <p>{selectedPlayer.fullName} - choose the new subscription dates.</p>
                </div>
                <button className="btn-secondary" type="button" onClick={closeSubscriptionModal}>Close</button>
              </div>
              <p className="new-subscription-warning">Warning: this starts a fresh subscription counter for this player.</p>
              {subscriptionMessage && <p className="alert-error">{subscriptionMessage}</p>}
              <form className="student-modal-edit-form" onSubmit={(event) => handleSubscriptionSave(event, false)}>
                <div className="student-modal-edit-grid">
                  <label>
                    <span>{t('startDate')}</span>
                    <input
                      type="date"
                      value={subscriptionForm.startDate}
                      onChange={(event) => handleSubscriptionStartDateChange(event.target.value)}
                      required
                    />
                  </label>
                  <label>
                    <span>{t('endDate')}</span>
                    <input
                      type="date"
                      value={subscriptionForm.endDate}
                      onChange={(event) => setSubscriptionForm({ ...subscriptionForm, endDate: event.target.value })}
                      required
                    />
                  </label>
                </div>
                <div className="subscription-schedule-box">
                  <div className="subscription-group-picker">
                    <div>
                      <strong>Attendance days</strong>
                      <small>Choose the group schedule for this new subscription.</small>
                    </div>
                    <button
                      type="button"
                      className="waiting-picker-trigger"
                      onClick={() => setIsSubscriptionGroupPickerOpen((current) => !current)}
                    >
                      <span className="subscription-group-trigger-row">
                        <b>{subscriptionForm.groupIds.length ? `${subscriptionForm.groupIds.length} selected` : 'Choose groups'}</b>
                        <em>{isSubscriptionGroupPickerOpen ? 'Close list' : 'Change groups'}</em>
                      </span>
                      <small>
                        {subscriptionGroupOptions
                          .filter((group) => subscriptionForm.groupIds.includes(getEntityId(group._id)))
                          .map((group) => group.name)
                          .join(', ') || 'Tap to show options'}
                      </small>
                    </button>
                    {isSubscriptionGroupPickerOpen && (
                      <div className="waiting-picker-menu">
                        {subscriptionGroupOptions.map((group) => {
                          const groupId = getEntityId(group._id);
                          return (
                            <label key={groupId}>
                              <input
                                type="checkbox"
                                checked={subscriptionForm.groupIds.includes(groupId)}
                                onChange={() => handleSubscriptionGroupToggle(groupId)}
                              />
                              <b>{group.name}</b>
                              <small>{getCleanGroupDays(group).join(', ')} {group.startTime} - {group.endTime}</small>
                            </label>
                          );
                        })}
                      </div>
                    )}
                  </div>
                  <div className="subscription-schedule-toggle">
                    <button
                      type="button"
                      className={subscriptionForm.scheduleMode === 'auto' ? 'is-active' : ''}
                      onClick={() => handleSubscriptionScheduleModeChange('auto')}
                    >
                      Auto from groups
                    </button>
                    <button
                      type="button"
                      className={subscriptionForm.scheduleMode === 'custom' ? 'is-active' : ''}
                      onClick={() => handleSubscriptionScheduleModeChange('custom')}
                    >
                      Custom days
                    </button>
                  </div>
                  {subscriptionForm.scheduleMode === 'custom' && (
                    <div className="subscription-custom-schedule">
                      <label>
                        <span>Classes</span>
                        <input
                          type="text"
                          inputMode="numeric"
                          value={subscriptionForm.customClasses}
                          onChange={(event) => handleSubscriptionCustomClassesChange(event.target.value)}
                          placeholder="8"
                        />
                      </label>
                      <div className="subscription-day-picker" aria-label="Subscription days">
                        {SUBSCRIPTION_DAY_OPTIONS.map(([label, dayIndex]) => (
                          <button
                            key={dayIndex}
                            type="button"
                            className={subscriptionForm.customDays.includes(dayIndex) ? 'is-active' : ''}
                            onClick={() => handleSubscriptionCustomDayToggle(dayIndex)}
                          >
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
                <div className="student-modal-edit-actions">
                  <button className="btn-primary" type="submit" disabled={isSavingSubscription}>
                    {isSavingSubscription ? 'Saving...' : 'Start normally'}
                  </button>
                  <button
                    className="new-subscription-button compact"
                    type="button"
                    disabled={isSavingSubscription}
                    onClick={(event) => handleSubscriptionSave(event, true)}
                  >
                    <span>{isSavingSubscription ? 'Saving...' : 'Start and keep warning'}</span>
                  </button>
                  <button className="btn-secondary" type="button" onClick={closeSubscriptionModal}>Cancel</button>
                </div>
              </form>
            </div>
          </div>
        )}

        {showPlayerMessageModal && selectedPlayer && (
          <div className="student-modal-backdrop player-message-modal-backdrop" role="presentation" onClick={closePlayerMessageModal}>
            <section
              className="student-modal player-message-modal"
              role="dialog"
              aria-modal="true"
              aria-labelledby="player-message-title"
              onClick={(event) => event.stopPropagation()}
            >
              <div className="student-modal-header">
                <div>
                  <h2 id="player-message-title">{t('sendMessage')}</h2>
                  <p>{selectedPlayer.fullName} — {t('sendDirectlyToParent')}</p>
                </div>
                <button type="button" className="btn-secondary" onClick={closePlayerMessageModal} disabled={isSendingPlayerMessage}>{t('close')}</button>
              </div>
              <form className="player-message-form" onSubmit={handleSendPlayerMessage}>
                <label>
                  <span>{t('savedMessage')}</span>
                  <select defaultValue="" onChange={handlePlayerSavedMessageChange} disabled={isLoadingPlayerMessages || isSendingPlayerMessage}>
                    <option value="">{isLoadingPlayerMessages ? t('loadingSavedMessages') : t('chooseSavedMessage')}</option>
                    {playerMessageSavedMessages.map((item) => (
                      <option key={item.id} value={item.id}>{item.title}</option>
                    ))}
                  </select>
                </label>
                <label>
                  <span>{t('title')}</span>
                  <input
                    value={playerMessageForm.title}
                    onChange={(event) => setPlayerMessageForm((current) => ({ ...current, title: event.target.value }))}
                    maxLength={160}
                    disabled={isSendingPlayerMessage}
                    required
                  />
                </label>
                <label>
                  <span>{t('message')}</span>
                  <textarea
                    value={playerMessageForm.message}
                    onChange={(event) => setPlayerMessageForm((current) => ({ ...current, message: event.target.value }))}
                    maxLength={2000}
                    disabled={isSendingPlayerMessage}
                    required
                  />
                </label>
                {playerMessageStatus && <p className="alert-error" role="alert">{playerMessageStatus}</p>}
                <div className="player-message-form-actions">
                  <button
                    type="submit"
                    className="player-direct-message-button is-submit"
                    disabled={isSendingPlayerMessage || !playerMessageForm.title.trim() || !playerMessageForm.message.trim()}
                  >
                    <span aria-hidden="true">✉</span>
                    <strong>{isSendingPlayerMessage ? 'Sending...' : t('sendMessage')}</strong>
                  </button>
                  <button type="button" className="btn-secondary" onClick={closePlayerMessageModal} disabled={isSendingPlayerMessage}>{t('cancel')}</button>
                </div>
              </form>
            </section>
          </div>
        )}

        {showLevelModal && selectedPlayer && (
          <div className="student-modal-backdrop level-modal-backdrop" role="presentation" onClick={closeLevelModal}>
            <section className="student-modal level-modal" role="dialog" aria-modal="true" aria-labelledby="player-level-title" onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <h2 id="player-level-title">Level</h2>
                  <p>{selectedPlayer.fullName}</p>
                </div>
                <button type="button" className="btn-secondary" onClick={closeLevelModal} disabled={isSavingLevel}>Close</button>
              </div>
              <form className="level-form" onSubmit={handleLevelSave}>
                {PLAYER_SKILL_LEVELS.map(({ key, label }) => (
                  <label key={key}>
                    <span>{label}</span>
                    <input value={levelForm[key]} maxLength={120} disabled={isSavingLevel}
                      onChange={(event) => setLevelForm((current) => ({ ...current, [key]: event.target.value }))} />
                  </label>
                ))}
                {levelMessage && <p className="alert-error" role="alert">{levelMessage}</p>}
                <div className="level-form-actions">
                  <button type="submit" className="btn-primary" disabled={isSavingLevel}>{isSavingLevel ? 'Saving...' : 'Save'}</button>
                  <button type="button" className="btn-secondary" onClick={closeLevelModal} disabled={isSavingLevel}>Cancel</button>
                </div>
              </form>
            </section>
          </div>
        )}

        {selectedSummaryGroup && (
          <div className="student-modal-backdrop" role="presentation" onClick={() => setSelectedSummaryGroup(null)}>
            <section className="student-modal group-details-modal" role="dialog" aria-modal="true" aria-label={t('groupDetails')} onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <h2>{selectedSummaryGroup.name}</h2>
                  <p>{t('schedule')}: {getCleanGroupDays(selectedSummaryGroup).join(', ') || t('noDaysSet')} {formatGroupTime(selectedSummaryGroup) && `| ${formatGroupTime(selectedSummaryGroup)}`}</p>
                </div>
                <button type="button" className="btn-secondary" onClick={() => setSelectedSummaryGroup(null)}>{t('close')}</button>
              </div>
              <div className="group-details-summary">
                <span><i style={{ background: selectedSummaryGroup.color }} />{selectedSummaryGroup.presentCount}/{selectedSummaryGroup.players.length}</span>
              </div>
              <div className="student-history-list">
                {selectedSummaryGroup.players.length ? selectedSummaryGroup.players.map((player) => (
                  <div className="student-history-row" key={player._id}>
                    <span>{player.fullName}</span>
                    <strong>{player.todayAttendance?.status || t('notSet')}</strong>
                    <span>{player.parentId?.name || player.parentName || t('noParent')}</span>
                  </div>
                )) : <p className="empty-state">{t('noStudentsInGroup')}</p>}
              </div>
            </section>
          </div>
        )}
      </main>
      {inChat && <Suspense fallback={<div className="route-loading">Loading…</div>}>{chat}</Suspense>}
    </div>
  );
};

export default AttendancePage;
