import { useEffect, useState } from 'react';
import { useParams, useNavigate, useLocation } from 'react-router-dom';
import Sidebar from '../components/Sidebar.jsx';
import DataStatus from '../components/DataStatus.jsx';
import { fetchNotificationById } from '../services/notifications.js';
import { useLanguage } from '../context/LanguageContext.jsx';
import warriorsLogo from '../assets/warriors-logo.png';
import ParentNotificationResponse from '../components/ParentNotificationResponse.jsx';

const NotificationDetailPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  const [notification, setNotification] = useState(null);
  const [error, setError] = useState('');
  const { t, language } = useLanguage();

  const backPath = location.pathname.startsWith('/parent') ? '/parent/notifications' : '/notifications';

  useEffect(() => {
    let active = true;
    setNotification(null);
    setError('');
    const loadNotification = async () => {
      try {
        const note = await fetchNotificationById(id);
        if (!active) return;
        setNotification(note);
        window.dispatchEvent(new Event('notifications:changed'));
      } catch (err) {
        if (!active) return;
        setError(err.response?.data?.message || 'Unable to load notification.');
      }
    };

    loadNotification();
    return () => { active = false; };
  }, [id]);

  const isParentArea = location.pathname.startsWith('/parent');

  return (
    <div className={`dashboard-layout${isParentArea ? ' parent-app-layout' : ''}`}>
      <Sidebar />
      <main className={`page-content${isParentArea ? ' parent-portal-page' : ''}`}>
        <div className="page-header">
          <h1>{t('notification')}</h1>
          <button className={isParentArea ? 'parent-back-button' : 'btn-secondary'} type="button" onClick={() => navigate(backPath)} aria-label={t('back')}>
            {isParentArea ? <span aria-hidden="true">‹</span> : t('back')}
          </button>
        </div>
        {error && <p className="alert-error">{error}</p>}
        {notification ? (
          <div className="details-card">
            {isParentArea && notification.deletedAt ? (
              <>
                <h2>{language === 'ar' ? 'حذف الأدمن الرسالة' : 'The admin deleted this message'}</h2>
                <p>{language === 'ar' ? 'لم يعد محتوى هذه الرسالة متاحًا.' : 'This message is no longer available.'}</p>
              </>
            ) : (
              <>
                <h2>{notification.title}</h2>
                <p>{notification.message}</p>
                {notification.attachment?.kind === 'image' && (
                  <figure className="notification-attachment-view">
                    <img src={notification.attachment.dataUrl} alt={notification.attachment.fileName || 'Notification attachment'} />
                  </figure>
                )}
              </>
            )}
            <div style={{ marginTop: '16px', color: '#6b7280' }}>
              {!(isParentArea && notification.deletedAt) && <p>{t('type')}: {notification.type || t('general')}</p>}
              <p>{t('received')}: {new Date(notification.createdAt).toLocaleString()}</p>
              {notification.viewedAt && <p>{t('userSawMessageAt')} {new Date(notification.viewedAt).toLocaleString()}</p>}
            </div>
            {isParentArea && !notification.deletedAt ? (
              <ParentNotificationResponse
                notification={notification}
                onSaved={(response) => setNotification((current) => ({ ...current, response }))}
              />
            ) : notification.response && (
              <section className="admin-notification-response-summary">
                <h3>Parent response</h3>
                {notification.response.reaction && <strong>{notification.response.reaction}</strong>}
                {notification.response.reply && <p>{notification.response.reply}</p>}
                <small>{new Date(notification.response.updatedAt).toLocaleString()}</small>
              </section>
            )}
          </div>
        ) : !error ? (
          isParentArea ? (
            <div className="parent-loading-panel">
              <img src={warriorsLogo} alt="" />
              <span className="parent-loading-spinner" />
              <strong>{t('loadingNotification')}</strong>
            </div>
          ) : <DataStatus state={{ loading: true }} />
        ) : null}
      </main>
    </div>
  );
};

export default NotificationDetailPage;
