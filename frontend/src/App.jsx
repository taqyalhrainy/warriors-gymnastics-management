import { lazy, Suspense, useEffect, useState } from 'react';
import { Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './context/AuthContext.jsx';
import ProtectedRoute from './components/ProtectedRoute.jsx';
import ParentMessageNotifier from './components/ParentMessageNotifier.jsx';
import ParentNotificationPermissionPrompt from './components/ParentNotificationPermissionPrompt.jsx';
import warriorsLogo from './assets/warriors-logo.png';
import { isNativeAndroidApp, setupNativePushListeners } from './utils/nativePushNotifications.js';
import NativeAppLifecycle from './components/NativeAppLifecycle.jsx';
import AdminModalExitGuard from './components/AdminModalExitGuard.jsx';

const LoginPage = lazy(() => import('./pages/Login.jsx'));
const AdminPasswordRecovery = lazy(() => import('./pages/AdminPasswordRecovery.jsx'));
const AdminDashboard = lazy(() => import('./pages/AdminDashboard.jsx'));
const PlayersPage = lazy(() => import('./pages/Players.jsx'));
const PlayerFormPage = lazy(() => import('./pages/PlayerForm.jsx'));
const PlayerProfilePage = lazy(() => import('./pages/PlayerProfile.jsx'));
const GroupsPage = lazy(() => import('./pages/Groups.jsx'));
const AttendancePage = lazy(() => import('./pages/Attendance.jsx'));
const CoachesPage = lazy(() => import('./pages/Coaches.jsx'));
const CoachProfilePage = lazy(() => import('./pages/CoachProfile.jsx'));
const PaymentsPage = lazy(() => import('./pages/Payments.jsx'));
const OwnerDashboardPage = lazy(() => import('./pages/OwnerDashboard.jsx'));
const NotificationsPage = lazy(() => import('./pages/Notifications.jsx'));
const ClubChatPage = lazy(() => import('./pages/ClubChat.jsx'));
const ParentChatPage = lazy(() => import('./pages/ParentChat.jsx'));
const ReportsPage = lazy(() => import('./pages/Reports.jsx'));
const HistoryPage = lazy(() => import('./pages/History.jsx'));
const AuditLogsPage = lazy(() => import('./pages/AuditLogs.jsx'));
const ParentsPage = lazy(() => import('./pages/Parents.jsx'));
const PublicHomePage = lazy(() => import('./pages/PublicHome.jsx'));
const ClubMediaPage = lazy(() => import('./pages/ClubMedia.jsx'));
const ParentDashboard = lazy(() => import('./pages/ParentDashboard.jsx'));
const ParentAttendancePage = lazy(() => import('./pages/ParentAttendance.jsx'));
const ParentPaymentsPage = lazy(() => import('./pages/ParentPayments.jsx'));
const ParentNotificationsPage = lazy(() => import('./pages/ParentNotifications.jsx'));
const ParentSettingsPage = lazy(() => import('./pages/ParentSettings.jsx'));
const ParentChildrenPage = lazy(() => import('./pages/ParentChildren.jsx'));
const ParentSubscriptionSummaryPage = lazy(() => import('./pages/ParentSubscriptionSummary.jsx'));
const NotificationDetailPage = lazy(() => import('./pages/NotificationDetail.jsx'));
const PrivacyPolicyPage = lazy(() => import('./pages/PrivacyPolicy.jsx'));
const adminRoles = ['admin', 'coach', 'receptionist'];
const parentRoles = ['parent'];

function App() {
  const { user } = useAuth();
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') || 'dark');

  useEffect(() => {
    if (isNativeAndroidApp()) setupNativePushListeners().catch(console.error);
  }, []);

  useEffect(() => {
    localStorage.setItem('theme', theme);
    document.body.classList.toggle('theme-light', theme === 'light');
    document.body.classList.toggle('theme-dark', theme === 'dark');
  }, [theme]);

  useEffect(() => {
    const viewport = document.querySelector('meta[name="viewport"]');
    const originalViewport = viewport?.getAttribute('content') || 'width=device-width, initial-scale=1.0';
    const isParentApp = user?.role === 'parent';

    if (viewport) {
      viewport.setAttribute(
        'content',
        isParentApp
          ? 'width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no'
          : originalViewport
      );
    }

    if (!isParentApp) {
      return undefined;
    }

    const preventZoomKeys = (event) => {
      if ((event.ctrlKey || event.metaKey) && ['+', '-', '=', '0'].includes(event.key)) {
        event.preventDefault();
      }
    };
    const preventCtrlWheelZoom = (event) => {
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
      }
    };
    const preventPinchZoom = (event) => {
      if (event.touches?.length > 1) {
        event.preventDefault();
      }
    };
    const preventGestureZoom = (event) => event.preventDefault();

    window.addEventListener('keydown', preventZoomKeys);
    window.addEventListener('wheel', preventCtrlWheelZoom, { passive: false });
    document.addEventListener('touchmove', preventPinchZoom, { passive: false });
    document.addEventListener('gesturestart', preventGestureZoom);
    document.addEventListener('gesturechange', preventGestureZoom);

    return () => {
      if (viewport) {
        viewport.setAttribute('content', originalViewport);
      }
      window.removeEventListener('keydown', preventZoomKeys);
      window.removeEventListener('wheel', preventCtrlWheelZoom);
      document.removeEventListener('touchmove', preventPinchZoom);
      document.removeEventListener('gesturestart', preventGestureZoom);
      document.removeEventListener('gesturechange', preventGestureZoom);
    };
  }, [user?.role]);

  const toggleTheme = () => {
    setTheme((current) => (current === 'dark' ? 'light' : 'dark'));
  };

  const changeTheme = (nextTheme) => {
    if (nextTheme === 'light' || nextTheme === 'dark') setTheme(nextTheme);
  };

  return (
    <div className={`app-shell${user?.role === 'parent' ? ' parent-app-shell' : ''}`}>
      <ParentMessageNotifier />
      <ParentNotificationPermissionPrompt user={user} />
      {adminRoles.includes(user?.role) && <AdminModalExitGuard />}
      <Suspense fallback={<div className="route-loading"><img src={warriorsLogo} alt="" /><span className="loading-spinner" />Loading...</div>}>
        <NativeAppLifecycle />
        <Routes>
          <Route path="/privacy-policy" element={<PrivacyPolicyPage />} />
          <Route path="/login" element={<LoginPage />} />
          <Route path="/parent/login" element={<LoginPage />} />
          <Route path="/admin/login" element={<LoginPage initialRole="admin" />} />
          <Route path="/admin/forgot-password" element={<AdminPasswordRecovery />} />
          <Route path="/admin-login" element={<Navigate to="/admin/login" replace />} />
          <Route element={<ProtectedRoute />}>
            <Route element={<ProtectedRoute roles={adminRoles} />}>
              <Route path="/admin" element={<AdminDashboard />} />
              <Route path="/players" element={<PlayersPage />} />
              <Route path="/players/new" element={<PlayerFormPage />} />
              <Route path="/players/:id/edit" element={<PlayerFormPage />} />
              <Route path="/players/:id" element={<PlayerProfilePage />} />
              <Route path="/groups" element={<GroupsPage />} />
              <Route path="/attendance" element={<AttendancePage />}>
                <Route path="chat" element={<ClubChatPage fromAttendance />} />
              </Route>
              <Route path="/coaches" element={<CoachesPage />} />
              <Route path="/coaches/:id" element={<CoachProfilePage />} />
              <Route path="/payments" element={<PaymentsPage />} />
              <Route path="/notifications" element={<NotificationsPage />} />
              <Route path="/chat" element={<ClubChatPage />} />
              <Route path="/notifications/:id" element={<NotificationDetailPage />} />
              <Route path="/parents" element={<ParentsPage />} />
              <Route path="/reports" element={<ReportsPage />} />
              <Route path="/history" element={<HistoryPage />} />
              <Route path="/settings" element={<AuditLogsPage theme={theme} changeTheme={changeTheme} />} />
              <Route path="/security" element={<Navigate to="/settings" replace />} />
              <Route path="/audit-logs" element={<Navigate to="/settings" replace />} />
            </Route>
            <Route element={<ProtectedRoute roles={['admin']} />}>
              <Route path="/owner-summary" element={<OwnerDashboardPage />} />
              <Route path="/media-gallery" element={<ClubMediaPage />} />
            </Route>
            <Route element={<ProtectedRoute roles={parentRoles} />}>
              <Route path="/parent" element={<ParentDashboard />} />
              <Route path="/parent/attendance" element={<ParentAttendancePage />} />
              <Route path="/parent/payments" element={<ParentPaymentsPage />} />
              <Route path="/parent/notifications" element={<ParentNotificationsPage />} />
              <Route path="/parent/chat" element={<ParentChatPage />} />
              <Route path="/parent/settings" element={<ParentSettingsPage theme={theme} toggleTheme={toggleTheme} />} />
              <Route path="/parent/children" element={<ParentChildrenPage />} />
              <Route path="/parent/subscriptions" element={<ParentSubscriptionSummaryPage />} />
              <Route path="/parent/notifications/:id" element={<NotificationDetailPage />} />
            </Route>
          </Route>
          <Route path="/" element={isNativeAndroidApp() ? <Navigate to="/parent/login" replace /> : <PublicHomePage />} />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </div>
  );
}

export default App;
