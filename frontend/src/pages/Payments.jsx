import { useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router-dom';
import Sidebar from '../components/Sidebar.jsx';
import DataStatus from '../components/DataStatus.jsx';
import { useSectionLoader, canShowEmpty } from '../hooks/useSectionLoader.js';
import { fetchPayments, createPayment, updatePayment, deletePayment } from '../services/payments.js';
import { fetchSavedNotificationMessages, sendPlayerNotification } from '../services/notifications.js';
import { fetchPlayers } from '../services/players.js';
import { verifyPaymentPassword } from '../services/security.js';
import { confirmAction } from '../utils/confirmAction.js';
import { useLanguage } from '../context/LanguageContext.jsx';
import { normalizeDigits, parseLocalizedNumber } from '../utils/numberInput.js';
import { attendanceCycleStart } from '../utils/attendanceRecords.js';
import { getRemainingAmount, sumRemainingByPlayer } from '../utils/manualRemaining.js';
import { PAYMENT_TIME_ZONE, getPaymentDayKey, getPaymentMonthKey, mergePaymentRows, mergeConfirmedPaymentRows, rollPaymentDayForward } from '../utils/paymentDates.js';
import { PAYMENT_PLAYER_MODES, getPaymentPlayerMode, playerMatchesPaymentMode } from '../utils/paymentPlayerModes.js';

const formatDate = (date) => {
  if (!date) return '-';
  return new Date(date).toLocaleDateString('en-GB', {
    timeZone: PAYMENT_TIME_ZONE,
    year: 'numeric',
    month: 'short',
    day: 'numeric'
  });
};

const formatTime = (date) => {
  if (!date) return '-';
  return new Date(date).toLocaleTimeString('en-GB', {
    timeZone: PAYMENT_TIME_ZONE,
    hour: '2-digit',
    minute: '2-digit'
  });
};

const formatMoney = (value) => Number(value || 0).toLocaleString('en-US');
const PAYMENT_PAGE_SIZE = 20;

const getDateInputValue = getPaymentDayKey;

const getTransactionLabel = (payment) => {
  if (payment.transactionType) return payment.transactionType;
  if (Number(payment.remainingAmount || 0) <= 0) return 'Full payment';
  return 'Partial payment';
};

const getMethodClass = (method) => {
  const normalized = String(method || '').toLowerCase();
  if (normalized.includes('cash')) return 'cash';
  if (normalized.includes('bank')) return 'bank';
  return 'click';
};

const isPendingPayment = (payment) => String(payment._id || '').startsWith('temp-payment-');

const sortPaymentsNewestFirst = (items) => [...items].sort((first, second) => {
  const firstIsPending = isPendingPayment(first);
  const secondIsPending = isPendingPayment(second);
  if (firstIsPending !== secondIsPending) return firstIsPending ? -1 : 1;
  const firstDate = new Date(first.paymentDate || 0).getTime();
  const secondDate = new Date(second.paymentDate || 0).getTime();
  if (secondDate !== firstDate) return secondDate - firstDate;
  return String(second._id || '').localeCompare(String(first._id || ''));
});

const getMemberName = (payment) => payment.playerId?.fullName || payment.playerNameSnapshot || '-';
const getParentName = (payment) => payment.playerId?.parentId?.name || payment.parentNameSnapshot || '-';
const getParentPhone = (payment) => payment.playerId?.parentId?.phone || payment.playerId?.parentPhone || payment.parentPhoneSnapshot || '-';
const getPaymentPlayerKey = (payment) => String(payment.playerId?._id || payment.playerId || payment.playerNameSnapshot || payment._id || '');
const isDeletedPlayerPayment = (payment) => Boolean(payment.playerId?.isDeleted);
const isPaymentInCurrentSubscription = (payment, player) => {
  const cycleStart = attendanceCycleStart(player);
  if (!cycleStart) return true;
  return (payment.createdAt && new Date(payment.createdAt) >= new Date(cycleStart))
    || new Date(payment.paymentDate || 0) >= new Date(cycleStart);
};
const isSubscriptionPaymentType = (value) => ['full payment', 'partial payment'].includes(String(value || '').trim().toLowerCase());
const getPlayerSubscriptionTotal = (player) => Math.max(0, Number(player?.payment || 0));
const getPackageName = (payment) => {
  const classes = payment.playerId?.packageClasses || payment.packageClassesSnapshot;
  const hours = payment.playerId?.packageHours || payment.packageHoursSnapshot;
  const name = payment.playerId?.packageName || payment.packageNameSnapshot;
  if (classes && hours) return `${classes} classes (${hours} hours)`;
  if (classes) return `${classes} classes`;
  return name && name !== 'custom' ? name : '-';
};

const getPaymentSubscriptionDetails = (payment) => {
  const player = payment.playerId && typeof payment.playerId === 'object' ? payment.playerId : null;
  return {
    playerId: player?._id || '',
    parentUserId: player?.parentId?.userId?._id || player?.parentId?.userId || '',
    memberName: getMemberName(payment),
    packageName: getPackageName(payment),
    startDate: player?.startDate || null,
    endDate: player?.endDate || null,
    classes: player?.packageClasses ?? payment.packageClassesSnapshot ?? 0,
    hours: player?.packageHours ?? payment.packageHoursSnapshot ?? 0,
    usedClasses: player?.attendancePresentCount ?? player?.subscriptionId?.usedSessions ?? 0,
    paidAmount: payment.paidAmount ?? 0,
    remainingAmount: payment.remainingAmount ?? 0
  };
};

const getPlayerGroups = (player) => {
  const groups = player?.groupIds?.length ? player.groupIds : [player?.groupId].filter(Boolean);
  return groups.map((group) => group?.name).filter(Boolean).join(', ');
};

const createInitialPaymentForm = () => ({
  payerMode: PAYMENT_PLAYER_MODES.ACTIVE,
  playerId: '',
  customPlayerName: '',
  paidAmount: 0,
  transactionType: 'Partial payment',
  customTransactionType: '',
  paymentMethod: 'Cash',
  paymentDate: getDateInputValue(),
  notes: ''
});

const PaymentsPage = () => {
  const { states: loadStates, load: loadSection } = useSectionLoader(["payments","players"]);
  const [payments, setPayments] = useState([]);
  const [players, setPlayers] = useState([]);
  const [form, setForm] = useState(createInitialPaymentForm);
  const location = useLocation();
  const navigate = useNavigate();
  useEffect(() => {
    const player = players.find(item => item._id === location.state?.payPlayerId);
    if (!player) return;
    setForm(current => ({ ...current, payerMode: getPaymentPlayerMode(player), playerId: player._id }));
    navigate(location.pathname + location.search, { replace: true, state: null });
  }, [players, location, navigate]);
  const [isPaymentUnlocked, setIsPaymentUnlocked] = useState(false);
  const [showPaymentUnlock, setShowPaymentUnlock] = useState(false);
  const [pendingPaymentView, setPendingPaymentView] = useState('');
  const [paymentAccessPassword, setPaymentAccessPassword] = useState('');
  const [isUnlockingPayment, setIsUnlockingPayment] = useState(false);
  const [editingPaymentId, setEditingPaymentId] = useState('');
  const [error, setError] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [activeView, setActiveView] = useState('day');
  const [selectedMonth, setSelectedMonth] = useState(getPaymentMonthKey(new Date()));
  const [selectedDay, setSelectedDay] = useState(getDateInputValue());
  const [searchQuery, setSearchQuery] = useState('');
  const [debouncedSearch, setDebouncedSearch] = useState('');
  const [playerSearch, setPlayerSearch] = useState('');
  const [viewingPayment, setViewingPayment] = useState(null);
  const [showPlayerMessageModal, setShowPlayerMessageModal] = useState(false);
  const [playerMessageForm, setPlayerMessageForm] = useState({ title: '', message: '' });
  const [playerMessageSavedMessages, setPlayerMessageSavedMessages] = useState([]);
  const [playerMessageStatus, setPlayerMessageStatus] = useState('');
  const [isLoadingPlayerMessages, setIsLoadingPlayerMessages] = useState(false);
  const [isSendingPlayerMessage, setIsSendingPlayerMessage] = useState(false);
  const [paymentsPage, setPaymentsPage] = useState(1);
  const [paymentsTotal, setPaymentsTotal] = useState(0);
  const [paymentTotals, setPaymentTotals] = useState(null);
  const [paymentsHasMore, setPaymentsHasMore] = useState(false);
  const paymentsLoadRequestIdRef = useRef(0);
  const paymentsRevisionRef = useRef(0);
  const confirmedPaymentRowsRef = useRef(new Map());
  const submittingRef = useRef(false);
  const currentPaymentDayRef = useRef(getDateInputValue());
  const paymentDateWasChosenRef = useRef(false);
  const selectedDayWasChosenRef = useRef(false);
  const [saveMessage, setSaveMessage] = useState('');
  const { t } = useLanguage();

  const loadPayments = async (options = {}) => {
    const requestId = paymentsLoadRequestIdRef.current + 1;
    paymentsLoadRequestIdRef.current = requestId;
    const startedRevision = paymentsRevisionRef.current;
    try {
      const forceAll = Boolean(options.forceAll);
      const page = options.page || 1;
      const append = Boolean(options.append);
      const view = options.view || activeView;
      const query = options.search ?? debouncedSearch;
      let params = { day: options.day || selectedDay || getDateInputValue(), fresh: Date.now() };
      if ((isPaymentUnlocked || forceAll) && view === 'thisMonth') {
        params = { month: getPaymentMonthKey(new Date()), fresh: Date.now(), page, limit: PAYMENT_PAGE_SIZE };
      } else if ((isPaymentUnlocked || forceAll) && view === 'month') {
        params = { month: selectedMonth, fresh: Date.now(), page, limit: PAYMENT_PAGE_SIZE };
      } else if ((isPaymentUnlocked || forceAll) && view === 'all') {
        params = { fresh: Date.now(), page, limit: PAYMENT_PAGE_SIZE };
      } else if ((isPaymentUnlocked || forceAll) && view === 'pending') {
        params = { fresh: Date.now() };
      }
      if (view !== 'pending' && query.trim()) params.search = query.trim();
      await loadSection('payments', () => fetchPayments(params), (data) => {
        const rows = Array.isArray(data) ? data : (data?.items || []);
        const paymentRows = sortPaymentsNewestFirst(rows);
        paymentRows.forEach((payment) => {
          const id = String(payment._id || '');
          if (confirmedPaymentRowsRef.current.has(id)) confirmedPaymentRowsRef.current.set(id, payment);
        });
        const protectedRows = sortPaymentsNewestFirst(mergeConfirmedPaymentRows(
          paymentRows,
          [...confirmedPaymentRowsRef.current.values()],
          {
            view,
            day: params.day,
            month: params.month || (view === 'thisMonth' ? getPaymentMonthKey(new Date()) : selectedMonth),
            search: query
          }
        ));
        if (requestId === paymentsLoadRequestIdRef.current && startedRevision === paymentsRevisionRef.current) {
          setPayments((current) => (append ? sortPaymentsNewestFirst(mergePaymentRows(current, protectedRows)) : protectedRows));
          setPaymentsPage(Array.isArray(data) ? 1 : (data?.page || page));
          setPaymentsTotal(Array.isArray(data) ? rows.length : (data?.total || rows.length));
          setPaymentTotals(Array.isArray(data) ? null : (data?.totals || null));
          setPaymentsHasMore(!Array.isArray(data) && Boolean(data?.hasMore));
        }
      });
    } catch (err) {
      console.error(err);
    }
  };

  const refreshPaymentsInBackground = () => {
    loadPayments().catch(console.error);
  };

  useEffect(() => {
    loadSection('players', () => fetchPlayers({ compact: true }), setPlayers);
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => setDebouncedSearch(searchQuery), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  useEffect(() => {
    loadPayments({ forceAll: isPaymentUnlocked, page: 1 });
  }, [selectedDay, selectedMonth, activeView, isPaymentUnlocked, debouncedSearch]);

  useEffect(() => {
    const synchronizePaymentDay = () => {
      const previousToday = currentPaymentDayRef.current;
      const next = rollPaymentDayForward({
        previousToday,
        formDay: form.paymentDate,
        selectedDay,
        preserveFormDay: paymentDateWasChosenRef.current
      });
      if (!next.today || next.today === previousToday) return;
      currentPaymentDayRef.current = next.today;
      setForm((current) => current.paymentDate === next.formDay
        ? current
        : { ...current, paymentDate: next.formDay });
      if (!selectedDayWasChosenRef.current) {
        setSelectedDay((current) => current === next.selectedDay ? current : next.selectedDay);
      }
    };

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') synchronizePaymentDay();
    };
    const timer = window.setInterval(synchronizePaymentDay, 60 * 1000);
    window.addEventListener('focus', synchronizePaymentDay);
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', synchronizePaymentDay);
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [form.paymentDate, selectedDay]);

  const handlePaymentUnlock = async (event) => {
    event.preventDefault();
    setError('');

    try {
      setIsUnlockingPayment(true);
      await verifyPaymentPassword(paymentAccessPassword);
      setIsPaymentUnlocked(true);
      if (pendingPaymentView) {
        setActiveView(pendingPaymentView);
      }
      setPendingPaymentView('');
      setShowPaymentUnlock(false);
      setPaymentAccessPassword('');
    } catch (err) {
      setError(err.response?.data?.message || 'Unable to unlock payments.');
    } finally {
      setIsUnlockingPayment(false);
    }
  };

  const handlePaymentViewClick = (viewId) => {
    if (viewId !== 'day' && !isPaymentUnlocked) {
      setPendingPaymentView(viewId);
      setShowPaymentUnlock(true);
      setError('');
      return;
    }
    setActiveView(viewId);
  };

  const getAutoTransactionType = (playerId, paidAmount) => {
    if (form.payerMode === 'custom') return form.transactionType || 'Partial payment';
    const player = players.find((item) => item._id === playerId);
    if (!player) return 'Partial payment';
    const totalAmount = getPlayerSubscriptionTotal(player);
    const currentPaidAmount = parseLocalizedNumber(paidAmount);
    if (totalAmount && currentPaidAmount >= totalAmount) return 'Full payment';
    const paidBefore = payments
      .filter((payment) => (
        String(payment.playerId?._id || payment.playerId) === String(playerId)
        && payment._id !== editingPaymentId
        && isPaymentInCurrentSubscription(payment, player)
        && isSubscriptionPaymentType(getTransactionLabel(payment))
      ))
      .reduce((sum, payment) => sum + Number(payment.paidAmount || 0), 0);
    const remainingBefore = totalAmount ? Math.max(0, totalAmount - paidBefore) : 0;
    return remainingBefore && currentPaidAmount < remainingBefore ? 'Partial payment' : 'Full payment';
  };

  const buildOptimisticPayment = (payload, id) => {
    const player = players.find((item) => item._id === payload.playerId);
    const subscriptionTotal = getPlayerSubscriptionTotal(player);
    const paidAmount = Number(payload.paidAmount || 0);
    const subscriptionPayment = isSubscriptionPaymentType(payload.transactionType);
    const isCustomPayer = payload.payerMode === 'custom';
    const remainingAmount = !isCustomPayer && subscriptionPayment
      ? getRemainingAmount(player)
      : 0;

    return {
      ...(editingPaymentId ? payments.find((payment) => payment._id === editingPaymentId) : {}),
      _id: id,
      playerId: isCustomPayer ? null : (player || payload.playerId),
      playerNameSnapshot: isCustomPayer ? payload.customPlayerName : (player?.fullName || ''),
      parentNameSnapshot: player?.parentId?.name || '',
      parentPhoneSnapshot: player?.parentId?.phone || player?.parentPhone || '',
      packageNameSnapshot: isCustomPayer ? 'Custom' : (player?.packageName || ''),
      packageClassesSnapshot: Number(player?.packageClasses || 0),
      packageHoursSnapshot: Number(player?.packageHours || 0),
      totalAmount: !isCustomPayer && subscriptionPayment ? subscriptionTotal : 0,
      paidAmount,
      remainingAmount,
      transactionType: payload.transactionType,
      paymentMethod: payload.paymentMethod,
      paymentDate: new Date(payload.paymentDate).toISOString(),
      notes: payload.notes || '',
      updatedAt: editingPaymentId ? new Date().toISOString() : undefined
    };
  };

  useEffect(() => {
    if (form.payerMode === 'custom') return;
    setForm((current) => ({
      ...current,
      transactionType: getAutoTransactionType(current.playerId, current.paidAmount)
    }));
  }, [form.payerMode, form.playerId, form.paidAmount, players, payments, editingPaymentId]);

  const totals = useMemo(() => {
    const paid = payments.reduce((sum, payment) => sum + Number(payment.paidAmount || 0), 0);
    const latestPaymentsByPlayer = new Map();
    sortPaymentsNewestFirst(payments).forEach((payment) => {
      const player = payment.playerId && typeof payment.playerId === 'object' ? payment.playerId : null;
      if (player && !isPaymentInCurrentSubscription(payment, player)) return;
      const playerKey = getPaymentPlayerKey(payment);
      if (!latestPaymentsByPlayer.has(playerKey)) {
        latestPaymentsByPlayer.set(playerKey, payment);
      }
    });
    const remaining = [...latestPaymentsByPlayer.values()].reduce((sum, payment) => sum + Number(payment.remainingAmount || 0), 0);
    const fullPayments = payments.filter((payment) => Number(payment.remainingAmount || 0) <= 0).length;
    return { paid, remaining, fullPayments };
  }, [payments]);

  const pendingAmountRows = useMemo(() => players
    .map((player) => {
      const currentTotalAmount = getPlayerSubscriptionTotal(player);
      const paidAmount = payments
        .filter((payment) => (
          String(payment.playerId?._id || payment.playerId) === String(player._id)
          && isPaymentInCurrentSubscription(payment, player)
          && isSubscriptionPaymentType(getTransactionLabel(payment))
        ))
        .reduce((sum, payment) => sum + Number(payment.paidAmount || 0), 0);
      const remainingAmount = getRemainingAmount(player);
      if (!remainingAmount) return null;
      return {
        _id: `pending-${player._id}`,
        playerId: player,
        playerNameSnapshot: player.fullName,
        parentNameSnapshot: player.parentId?.name || '',
        parentPhoneSnapshot: player.parentId?.phone || player.parentPhone || '',
        packageNameSnapshot: player.packageName || '',
        packageClassesSnapshot: Number(player.packageClasses || 0),
        packageHoursSnapshot: Number(player.packageHours || 0),
        totalAmount: currentTotalAmount,
        paidAmount,
        remainingAmount,
        transactionType: 'Pending amount',
        paymentMethod: '-',
        paymentDate: player.startDate || '',
        notes: ''
      };
    })
    .filter(Boolean)
    .sort((first, second) => second.remainingAmount - first.remainingAmount), [players, payments]);

  const filteredPlayers = useMemo(() => {
    const query = playerSearch.trim().toLowerCase();
    return players
      .filter((player) => playerMatchesPaymentMode(player, form.payerMode) || player._id === form.playerId)
      .filter((player) => {
        if (!query) return true;
        return [
          player.fullName,
          player.parentId?.name,
          player.status,
          getPlayerGroups(player)
        ].join(' ').toLowerCase().includes(query);
      });
  }, [players, playerSearch, form.payerMode, form.playerId]);

  const visiblePayments = useMemo(() => {
    if (activeView === 'pending') {
      return pendingAmountRows;
    }
    if (activeView === 'thisMonth') {
      const thisMonth = getPaymentMonthKey(new Date());
      return payments.filter((payment) => getPaymentMonthKey(payment.paymentDate) === thisMonth);
    }
    if (activeView === 'month') {
      return payments.filter((payment) => getPaymentMonthKey(payment.paymentDate) === selectedMonth);
    }
    if (activeView === 'day') {
      return payments.filter((payment) => getPaymentDayKey(payment.paymentDate) === selectedDay);
    }
    return payments;
  }, [payments, activeView, selectedMonth, selectedDay, pendingAmountRows]);

  const searchedPayments = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query || activeView !== 'pending') return visiblePayments;

    return visiblePayments.filter((payment) => {
      const searchable = [
        getMemberName(payment),
        getParentName(payment),
        getParentPhone(payment),
        getPackageName(payment),
        payment.paymentMethod,
        getTransactionLabel(payment),
        payment.createdBy?.name,
        payment.createdBy?.email,
        payment.paidAmount,
        payment.remainingAmount,
        formatDate(payment.paymentDate),
        formatTime(payment.paymentDate),
        payment.receiptImage
      ].join(' ').toLowerCase();

      return searchable.includes(query);
    });
  }, [visiblePayments, searchQuery, activeView]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submittingRef.current) return;
    submittingRef.current = true;
    setIsSubmitting(true);
    setError('');
    setSaveMessage('');

    try {
      const payload = {
        ...form,
        paidAmount: parseLocalizedNumber(form.paidAmount),
        transactionType: form.transactionType === 'custom' ? form.customTransactionType : form.transactionType
      };
      if (payload.payerMode === 'custom') {
        payload.playerId = '';
        payload.customPlayerName = payload.customPlayerName.trim();
      } else {
        payload.customPlayerName = '';
      }
      delete payload.customTransactionType;
      const savedPayment = editingPaymentId
        ? await updatePayment(editingPaymentId, payload)
        : await createPayment(payload);
      paymentsRevisionRef.current += 1;
      confirmedPaymentRowsRef.current.set(String(savedPayment._id), savedPayment);
      setPayments((current) => sortPaymentsNewestFirst(
        [savedPayment, ...current.filter((payment) => payment._id !== savedPayment._id)]
      ));
      setForm(createInitialPaymentForm());
      paymentDateWasChosenRef.current = false;
      setEditingPaymentId('');
      setPlayerSearch('');
      const savedDay = getPaymentDayKey(savedPayment.paymentDate);
      setSaveMessage(`Payment saved - ${getMemberName(savedPayment)} / ${formatMoney(savedPayment.paidAmount)} / ${savedDay}`);
      setActiveView('day');
      setSelectedDay(savedDay);
      setSearchQuery('');
      setDebouncedSearch('');
      loadPayments({ view: 'day', day: savedDay, search: '' });
    } catch (err) {
      setError(err.response?.data?.message || 'Unable to save payment.');
    } finally {
      submittingRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleEditPayment = (payment) => {
    const paymentPlayerId = payment.playerId?._id || payment.playerId || '';
    const paymentPlayer = players.find((player) => String(player._id) === String(paymentPlayerId))
      || (payment.playerId && typeof payment.playerId === 'object' ? payment.playerId : null);
    paymentDateWasChosenRef.current = true;
    setEditingPaymentId(payment._id);
    setForm({
      payerMode: payment.playerId ? getPaymentPlayerMode(paymentPlayer) : PAYMENT_PLAYER_MODES.CUSTOM,
      playerId: paymentPlayerId,
      customPlayerName: payment.playerId ? '' : getMemberName(payment),
      paidAmount: String(payment.paidAmount ?? 0),
      transactionType: ['Full payment', 'Partial payment'].includes(getTransactionLabel(payment)) ? getTransactionLabel(payment) : 'custom',
      customTransactionType: ['Full payment', 'Partial payment'].includes(getTransactionLabel(payment)) ? '' : getTransactionLabel(payment),
      paymentMethod: payment.paymentMethod || 'Cash',
      paymentDate: getDateInputValue(payment.paymentDate),
      notes: payment.notes || ''
    });
    setPlayerSearch(payment.playerId?.fullName || '');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  };

  const handleCancelEdit = () => {
    setEditingPaymentId('');
    setForm(createInitialPaymentForm());
    paymentDateWasChosenRef.current = false;
    setPlayerSearch('');
  };

  const handleDeletePayment = async (payment) => {
    const confirmed = confirmAction('Delete payment');
    if (!confirmed) return;

    setError('');
    const previousPayments = payments;
    const previousConfirmedPayment = confirmedPaymentRowsRef.current.get(String(payment._id));
    paymentsRevisionRef.current += 1;
    confirmedPaymentRowsRef.current.delete(String(payment._id));
    setPayments((current) => current.filter((item) => item._id !== payment._id));
    try {
      await deletePayment(payment._id);
      paymentsRevisionRef.current += 1;
      if (editingPaymentId === payment._id) {
        handleCancelEdit();
      }
      refreshPaymentsInBackground();
    } catch (err) {
      paymentsRevisionRef.current += 1;
      if (previousConfirmedPayment) {
        confirmedPaymentRowsRef.current.set(String(payment._id), previousConfirmedPayment);
      }
      setPayments(previousPayments);
      setError(err.response?.data?.message || 'Unable to delete payment.');
    }
  };

  const viewTabs = [
    { id: 'day', label: 'By Day' },
    { id: 'thisMonth', label: 'This Month' },
    { id: 'month', label: 'By Month' },
    { id: 'pending', label: 'Pending Amounts' },
    { id: 'all', label: 'All Payments' }
  ];
  const activeViewLabel = viewTabs.find((tab) => tab.id === activeView)?.label || 'payments';
  const activeRecordCount = searchedPayments.length;
  const viewTotals = useMemo(() => ({
    paid: activeView !== 'pending' && paymentTotals ? paymentTotals.paid : searchedPayments.reduce((sum, payment) => sum + Number(payment.paidAmount || 0), 0),
    remaining: activeView !== 'pending' && paymentTotals ? paymentTotals.remaining : sumRemainingByPlayer(searchedPayments),
    fullPayments: searchedPayments.filter((payment) => Number(payment.remainingAmount || 0) <= 0).length
  }), [searchedPayments, paymentTotals, activeView]);
  const viewingPaymentDetails = viewingPayment ? getPaymentSubscriptionDetails(viewingPayment) : null;

  const openPlayerMessageModal = async () => {
    if (!viewingPaymentDetails?.playerId || !viewingPaymentDetails.parentUserId) return;
    setPlayerMessageForm({ title: '', message: '' });
    setPlayerMessageSavedMessages([]);
    setPlayerMessageStatus('');
    setShowPlayerMessageModal(true);
    setIsLoadingPlayerMessages(true);
    try {
      const items = await fetchSavedNotificationMessages({ force: true });
      setPlayerMessageSavedMessages((items || []).map((item) => ({ ...item, id: item._id || item.id })));
    } catch (requestError) {
      setPlayerMessageStatus(requestError.response?.data?.message || 'Unable to load saved messages.');
    } finally {
      setIsLoadingPlayerMessages(false);
    }
  };

  const handleSendPlayerMessage = async (event) => {
    event.preventDefault();
    if (!viewingPaymentDetails?.playerId || isSendingPlayerMessage) return;
    setIsSendingPlayerMessage(true);
    setPlayerMessageStatus('');
    try {
      await sendPlayerNotification(viewingPaymentDetails.playerId, {
        title: playerMessageForm.title,
        message: playerMessageForm.message,
        type: 'announcement'
      });
      setSaveMessage(`Message sent to ${viewingPaymentDetails.memberName}'s parent.`);
      setShowPlayerMessageModal(false);
    } catch (requestError) {
      setPlayerMessageStatus(requestError.response?.data?.message || 'Unable to send message.');
    } finally {
      setIsSendingPlayerMessage(false);
    }
  };

  return (
    <div className="dashboard-layout payments-admin-layout">
      <Sidebar />
      <main className="page-content payments-admin-page">
        <section className="payments-workspace">
          <div className="payments-topbar">
            <div>
              <p className="payments-kicker">Warriors Gymnastics</p>
              <h1>{t('payments')}</h1>
            </div>
            <div className="payments-brand">DSR</div>
          </div>

          <div className="payments-tabs">
            {viewTabs.map((tab) => (
              <button
                type="button"
                className={activeView === tab.id ? 'active' : ''}
                key={tab.id}
                onClick={() => handlePaymentViewClick(tab.id)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <div className="payment-metrics">
            <div>
              <span>{activeViewLabel} Paid</span>
              <strong>{loadStates.payments.ready ? formatMoney(viewTotals.paid) : <DataStatus state={loadStates.payments} />}</strong>
            </div>
            <div>
              <span>{activeViewLabel} Remaining</span>
              <strong>{loadStates.payments.ready ? formatMoney(viewTotals.remaining) : <DataStatus state={loadStates.payments} />}</strong>
            </div>
            <div>
              <span>{activeViewLabel} Records</span>
              <strong>{loadStates.payments.ready ? (activeView === 'pending' ? searchedPayments.length : paymentsTotal) : <DataStatus state={loadStates.payments} />}</strong>
            </div>
          </div>

          <form className="payment-entry-panel" onSubmit={handleSubmit}>
            <fieldset disabled={isSubmitting} style={{ border: 0, padding: 0, margin: 0, minWidth: 0, display: 'grid', gap: 12 }}>
                <div className="payment-entry-heading">
                  <h2>{editingPaymentId ? 'Edit Payment' : t('addPayment')}</h2>
                  <p>{editingPaymentId ? 'Update the selected payment record.' : 'Record a payment without leaving the table.'}</p>
                </div>
                {error && <p className="alert-error">{error}</p>}
                <div className="payment-entry-grid">
                  <label>
                    <span>Payment for</span>
                    {!editingPaymentId && (
                      <select
                        value={form.payerMode}
                        onChange={(event) => {
                          setForm({
                            ...form,
                            payerMode: event.target.value,
                            playerId: '',
                            customPlayerName: ''
                          });
                          setPlayerSearch('');
                        }}
                      >
                        <option value={PAYMENT_PLAYER_MODES.ACTIVE}>Active Player</option>
                        <option value={PAYMENT_PLAYER_MODES.FROZEN}>Freeze Player</option>
                        <option value={PAYMENT_PLAYER_MODES.CUSTOM}>Custom name</option>
                      </select>
                    )}
                    {form.payerMode === 'custom' ? (
                      <input
                        value={form.customPlayerName}
                        onChange={(event) => setForm({ ...form, customPlayerName: event.target.value })}
                        placeholder="Write member name..."
                        required
                        disabled={Boolean(editingPaymentId && form.playerId)}
                      />
                    ) : (
                      <>
                        <input
                          className="select-search-input"
                          value={playerSearch}
                          onChange={(event) => setPlayerSearch(event.target.value)}
                          placeholder={form.payerMode === PAYMENT_PLAYER_MODES.FROZEN ? 'Search freeze player...' : 'Search active player...'}
                          type="search"
                        />
                        <select
                          value={form.playerId}
                          onChange={(e) => {
                            setForm({ ...form, playerId: e.target.value });
                          }}
                          required
                          disabled={Boolean(editingPaymentId)}
                        >
                          <option value="">{form.payerMode === PAYMENT_PLAYER_MODES.FROZEN ? 'Select Freeze Player' : 'Select Active Player'}</option>
                          {filteredPlayers.map((player) => <option key={player._id} value={player._id}>{player.fullName}</option>)}
                        </select>
                      </>
                    )}
                  </label>

                  <label>
                    <span>{t('paidAmount')}</span>
                    <input
                      type="text"
                      inputMode="decimal"
                      value={form.paidAmount}
                      onChange={(e) => {
                        setForm({ ...form, paidAmount: normalizeDigits(e.target.value) });
                      }}
                      required
                    />
                  </label>

                  <label>
                    <span>Transaction</span>
                    <select
                      value={form.transactionType}
                      onChange={(e) => {
                        setForm({ ...form, transactionType: e.target.value, customTransactionType: e.target.value === 'custom' ? form.customTransactionType : '' });
                      }}
                    >
                      <option>Full payment</option>
                      <option>Partial payment</option>
                      <option value="custom">Custom</option>
                    </select>
                    {form.transactionType === 'custom' && (
                      <input
                        value={form.customTransactionType}
                        onChange={(e) => setForm({ ...form, customTransactionType: e.target.value })}
                        placeholder="Write transaction..."
                        required
                      />
                    )}
                  </label>

                  <label>
                    <span>{t('paymentMethod')}</span>
                    <select value={form.paymentMethod} onChange={(e) => setForm({ ...form, paymentMethod: e.target.value })}>
                      <option>Cash</option>
                      <option>Click</option>
                      <option>Bank Transfer</option>
                    </select>
                  </label>

                  <label>
                    <span>Payment Date</span>
                    <input
                      type="date"
                      value={form.paymentDate}
                      onChange={(e) => {
                        paymentDateWasChosenRef.current = Boolean(e.target.value);
                        setForm({ ...form, paymentDate: e.target.value || getDateInputValue() });
                      }}
                      required
                    />
                  </label>

                  <label>
                    <span>{t('notes')}</span>
                    <input value={form.notes} onChange={(e) => setForm({ ...form, notes: e.target.value })} />
                  </label>
                </div>

                <div className="payment-entry-footer">
                  <span>{form.payerMode === 'custom'
                    ? 'Custom payment: not linked to a player subscription.'
                    : form.playerId
                      ? `Package: ${getPackageName({ playerId: players.find((player) => player._id === form.playerId) })}`
                      : 'Select a player to see the package.'}</span>
                  <div className="payment-entry-actions">
                    {editingPaymentId && <button className="btn-secondary" type="button" onClick={handleCancelEdit}>Cancel Edit</button>}
                    <button className="btn-primary" type="submit" disabled={isSubmitting}>{isSubmitting ? 'Saving...' : (editingPaymentId ? 'Update Payment' : t('recordPayment'))}</button>
                  </div>
                </div>
            {saveMessage && <p role="status">{saveMessage}</p>}
            </fieldset>
          </form>

          <DataStatus state={loadStates.players} />
          <DataStatus state={loadStates.payments} retry={loadPayments} />
          <div className="payment-database-card">
            <div className="payment-table-tools">
              <div className="payment-tool-icons">
                <span>{activeViewLabel}</span>
                <span>{activeRecordCount} of {paymentsTotal || activeRecordCount} records</span>
                <label className="payment-search">
                  <span>Search</span>
                  <input
                    type="search"
                    value={searchQuery}
                    onChange={(event) => setSearchQuery(event.target.value)}
                    placeholder={`Search ${activeViewLabel}`}
                  />
                </label>
                {activeView === 'month' && (
                  <input type="month" aria-label="Payment month" value={selectedMonth} onChange={(event) => setSelectedMonth(event.target.value || getPaymentMonthKey())} />
                )}
                {activeView === 'day' && (
                  <input
                    className="payment-date-filter"
                    type="date"
                    value={selectedDay}
                    onChange={(event) => {
                      selectedDayWasChosenRef.current = Boolean(event.target.value);
                      setSelectedDay(event.target.value || getDateInputValue());
                    }}
                  />
                )}
              </div>
              <strong>{t('paymentHistory')}</strong>
            </div>

            <div className="payment-view-panel payment-month-banner">
              <span>{activeView === 'pending' ? 'Players with remaining amounts' : activeView === 'all' ? 'All Payments' : activeView === 'thisMonth' ? 'Showing this month' : activeView === 'day' ? `Showing ${selectedDay}` : `Showing ${selectedMonth}`}</span>
              <strong>{activeView === 'pending'
                ? `${searchedPayments.length} players / ${formatMoney(searchedPayments.reduce((sum, payment) => sum + Number(payment.remainingAmount || 0), 0))} remaining`
                : `${paymentsTotal} records / ${formatMoney(viewTotals.paid)}`}
              </strong>
            </div>

            <div className="payment-table-wrap">
              <table className="payment-database-table">
                <thead>
                  {activeView === 'pending' ? (
                    <tr>
                      <th>Receipt no</th>
                      <th>Member</th>
                      <th>Phone</th>
                      <th>Transaction</th>
                      <th>Package</th>
                      <th>Remaining</th>
                    </tr>
                  ) : (
                    <tr>
                      <th>Receipt no</th>
                      <th>Member</th>
                      <th>Phone</th>
                      <th>Transaction</th>
                      <th>Package</th>
                      <th>Payment Date</th>
                      <th>Payment Method</th>
                      <th>Payment Amount</th>
                      <th>Remaining Amount</th>
                      <th>Last edited time</th>
                      <th>Notes</th>
                      <th>Actions</th>
                    </tr>
                  )}
                </thead>
                <tbody>
                  {searchedPayments.length ? searchedPayments.map((payment, index) => {
                    const memberName = getMemberName(payment);
                    const parentPhone = getParentPhone(payment);
                    const packageName = getPackageName(payment);
                    const methodClass = getMethodClass(payment.paymentMethod);
                    const deletedPlayer = isDeletedPlayerPayment(payment);
                    return (
                      <tr key={payment._id}>
                        {activeView === 'pending' ? (
                          <>
                            <td>{index + 1}</td>
                            <td className={`payment-member-cell${deletedPlayer ? ' payment-member-deleted' : ''}`}>{memberName}</td>
                            <td>{parentPhone || '-'}</td>
                            <td><span className="payment-pill transaction-pill">{getTransactionLabel(payment)}</span></td>
                            <td><span className="payment-pill package-pill">{packageName}</span></td>
                            <td className="payment-amount-cell">{formatMoney(payment.remainingAmount)}</td>
                          </>
                        ) : (
                          <>
                            <td>{payment.receiptImage ? <a href={payment.receiptImage} target="_blank" rel="noreferrer">1</a> : index + 1}</td>
                            <td className={`payment-member-cell${deletedPlayer ? ' payment-member-deleted' : ''}`}>{memberName}</td>
                            <td>{parentPhone || '-'}</td>
                            <td><span className="payment-pill transaction-pill">{getTransactionLabel(payment)}</span></td>
                            <td><span className="payment-pill package-pill">{packageName}</span></td>
                            <td>{formatDate(payment.paymentDate)}</td>
                            <td><span className={`payment-pill method-${methodClass}`}>{payment.paymentMethod || '-'}</span></td>
                            <td className="payment-amount-cell">{formatMoney(payment.paidAmount)}</td>
                            <td className="payment-amount-cell">{formatMoney(payment.remainingAmount)}</td>
                            <td>{payment.updatedAt ? `${formatDate(payment.updatedAt)} ${formatTime(payment.updatedAt)}` : '-'}</td>
                            <td>{payment.notes ? payment.notes : '-'}</td>
                            <td>
                              <div className="payment-row-actions">
                                <button type="button" onClick={() => setViewingPayment(payment)}>View</button>
                                <button type="button" onClick={() => handleEditPayment(payment)}>Edit</button>
                                <button type="button" className="is-danger" onClick={() => handleDeletePayment(payment)}>Delete</button>
                              </div>
                            </td>
                          </>
                        )}
                      </tr>
                    );
                  }) : (
                    canShowEmpty(loadStates.payments) && <tr><td colSpan={activeView === 'pending' ? 6 : 12} className="payment-empty-row">{t('noPaymentsRecorded')}</td></tr>
                  )}
                </tbody>
              </table>
            </div>
            {paymentsHasMore && activeView !== 'pending' && (
              <div className="show-more-row">
                <button
                  type="button"
                  className="btn-secondary"
                  disabled={loadStates.payments?.loading}
                  onClick={() => loadPayments({ forceAll: isPaymentUnlocked, page: paymentsPage + 1, append: true })}
                >
                  Show more
                </button>
              </div>
            )}
          </div>
        </section>
        {showPaymentUnlock && (
          <div className="student-modal-backdrop" role="presentation" onClick={() => setShowPaymentUnlock(false)}>
            <section className="payment-lock-card payment-lock-modal" role="dialog" aria-modal="true" aria-label="Unlock payment data" onClick={(event) => event.stopPropagation()}>
              <div>
                <p className="payments-kicker">Protected payment data</p>
                <h1>{viewTabs.find((tab) => tab.id === pendingPaymentView)?.label || 'Payments'}</h1>
                <span>Enter the payment password to view this payment data.</span>
              </div>
              {error && <p className="alert-error">{error}</p>}
              <form onSubmit={handlePaymentUnlock}>
                <label>
                  <span>Payment Password</span>
                  <input
                    type="password"
                    value={paymentAccessPassword}
                    onChange={(event) => setPaymentAccessPassword(event.target.value)}
                    autoFocus
                    required
                  />
                </label>
                <div className="payment-entry-actions">
                  <button className="btn-primary" type="submit" disabled={isUnlockingPayment}>
                    {isUnlockingPayment ? 'Checking...' : 'Unlock'}
                  </button>
                  <button className="btn-secondary" type="button" onClick={() => setShowPaymentUnlock(false)}>Cancel</button>
                </div>
              </form>
            </section>
          </div>
        )}
        {viewingPaymentDetails && (
          <div className={showPlayerMessageModal ? "student-modal-backdrop alongside-message" : "student-modal-backdrop"} role="presentation" onClick={() => showPlayerMessageModal ? !isSendingPlayerMessage && setShowPlayerMessageModal(false) : setViewingPayment(null)}>
            <section className="payment-detail-modal" role="dialog" aria-modal="true" aria-label="Payment subscription details" onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <p className="payments-kicker">Subscription details</p>
                  <h2>{viewingPaymentDetails.memberName}</h2>
                </div>
                <button type="button" className="btn-secondary" onClick={() => setViewingPayment(null)}>Close</button>
              </div>
              <div className="payment-detail-grid">
                <div>
                  <span>Start Date</span>
                  <strong>{formatDate(viewingPaymentDetails.startDate)}</strong>
                </div>
                <div>
                  <span>End Date</span>
                  <strong>{formatDate(viewingPaymentDetails.endDate)}</strong>
                </div>
                <div>
                  <span>Classes</span>
                  <strong>{viewingPaymentDetails.classes || 0}</strong>
                </div>
                <div>
                  <span>Attended From Package</span>
                  <strong>{viewingPaymentDetails.usedClasses || 0}/{viewingPaymentDetails.classes || 0}</strong>
                </div>
                <div>
                  <span>Package</span>
                  <strong>{viewingPaymentDetails.packageName}</strong>
                </div>
                <div>
                  <span>Paid Amount</span>
                  <strong>{formatMoney(viewingPaymentDetails.paidAmount)}</strong>
                </div>
                <div>
                  <span>Remaining Amount</span>
                  <strong>{formatMoney(viewingPaymentDetails.remainingAmount)}</strong>
                </div>
                {viewingPaymentDetails.playerId && viewingPaymentDetails.parentUserId && (
                  <div className="payment-detail-remaining-message">
                    <span>Send Message</span>
                    <strong>{viewingPaymentDetails.memberName}</strong>
                    <button type="button" className="player-direct-message-button" onClick={openPlayerMessageModal}>
                      <span aria-hidden="true">✉</span>
                      <strong>Send Message</strong>
                    </button>
                  </div>
                )}
              </div>
            </section>
          </div>
        )}
        {showPlayerMessageModal && viewingPaymentDetails && (
          <div className="student-modal-backdrop player-message-modal-backdrop" role="presentation" onClick={() => !isSendingPlayerMessage && setShowPlayerMessageModal(false)}>
            <section className="student-modal player-message-modal" role="dialog" aria-modal="true" aria-labelledby="payment-player-message-title" onClick={(event) => event.stopPropagation()}>
              <div className="student-modal-header">
                <div>
                  <h2 id="payment-player-message-title">Send Message</h2>
                  <p>{viewingPaymentDetails.memberName} — send directly to the parent.</p>
                </div>
                <button type="button" className="btn-secondary" onClick={() => setShowPlayerMessageModal(false)} disabled={isSendingPlayerMessage}>Close</button>
              </div>
              <form className="player-message-form" onSubmit={handleSendPlayerMessage}>
                <label>
                  <span>{t('savedMessage')}</span>
                  <select
                    defaultValue=""
                    onChange={(event) => {
                      const saved = playerMessageSavedMessages.find((item) => item.id === event.target.value);
                      if (saved) {
                        setPlayerMessageForm({ title: saved.title || '', message: saved.message || '' });
                        setPlayerMessageStatus('');
                      }
                    }}
                    disabled={isLoadingPlayerMessages || isSendingPlayerMessage}
                  >
                    <option value="">{isLoadingPlayerMessages ? t('loadingSavedMessages') : t('chooseSavedMessage')}</option>
                    {playerMessageSavedMessages.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
                  </select>
                </label>
                <label>
                  <span>{t('title')}</span>
                  <input value={playerMessageForm.title} onChange={(event) => setPlayerMessageForm((current) => ({ ...current, title: event.target.value }))} maxLength={160} disabled={isSendingPlayerMessage} required />
                </label>
                <label>
                  <span>{t('message')}</span>
                  <textarea value={playerMessageForm.message} onChange={(event) => setPlayerMessageForm((current) => ({ ...current, message: event.target.value }))} maxLength={2000} disabled={isSendingPlayerMessage} required />
                </label>
                {playerMessageStatus && <p className="alert-error" role="alert">{playerMessageStatus}</p>}
                <div className="player-message-form-actions">
                  <button type="submit" className="player-direct-message-button is-submit" disabled={isSendingPlayerMessage || !playerMessageForm.title.trim() || !playerMessageForm.message.trim()}>
                    <span aria-hidden="true">✉</span>
                    <strong>{isSendingPlayerMessage ? 'Sending...' : 'Send Message'}</strong>
                  </button>
                  <button type="button" className="btn-secondary" onClick={() => setShowPlayerMessageModal(false)} disabled={isSendingPlayerMessage}>{t('cancel')}</button>
                </div>
              </form>
            </section>
          </div>
        )}
      </main>
    </div>
  );
};

export default PaymentsPage;
