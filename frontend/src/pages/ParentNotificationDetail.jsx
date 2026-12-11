import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import ParentSidebar from '../components/ParentSidebar.jsx';
import { fetchNotificationById } from '../services/notifications.js';
import { useLanguage } from '../context/LanguageContext.jsx';
import warriorsLogo from '../assets/warriors-logo.png';
import ParentNotificationResponse from '../components/ParentNotificationResponse.jsx';

const ParentNotificationDetailPage = () => {
  const { id } = useParams();
  const navigate = useNavigate();
  const [notification, setNotification] = useState(null);
  const [error, setError] = useState('');
  const { t, language } = useLanguage();

  useEffect(() => {
    let active = true;
    setNotification(null);
    setError('');
    fetchNotificationById(id)
      .then((note) => {
        if (!active) return;
        setNotification(note);
        window.dispatchEvent(new Event('notifications:changed'));
      })
      .catch((requestError) => {
        if (active) setError(requestError.response?.data?.message || 'Unable to load notification.');
      });
    return () => { active = false; };
  }, [id]);

  return (
    <div className="dashboard-layout parent-app-layout">
      <ParentSidebar />
      <main className="page-content parent-portal-page">
        <div className="page-header">
          <h1>{t('notification')}</h1>
          <button className="parent-back-button" type="button" onClick={() => navigate('/parent/notifications')} aria-label={t('back')}>
            <span aria-hidden="true">&lsaquo;</span>
          </button>
        </div>
        {error && <p className="alert-error">{error}</p>}
        {notification ? (
          <div className="details-card">
            {notification.deletedAt ? (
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
              {!notification.deletedAt && <p>{t('type')}: {notification.type || t('general')}</p>}
              <p>{t('received')}: {new Date(notification.createdAt).toLocaleString()}</p>
              {notification.viewedAt && <p>{t('userSawMessageAt')} {new Date(notification.viewedAt).toLocaleString()}</p>}
            </div>
            {!notification.deletedAt && <ParentNotificationResponse
              notification={notification}
              onSaved={(response) => setNotification((current) => ({ ...current, response }))}
            />}
          </div>
        ) : !error ? (
          <div className="parent-loading-panel">
            <img src={warriorsLogo} alt="" />
            <span className="parent-loading-spinner" />
            <strong>{t('loadingNotification')}</strong>
          </div>
        ) : null}
      </main>
    </div>
  );
};

export default ParentNotificationDetailPage;
