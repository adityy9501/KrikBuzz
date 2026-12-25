const LOCAL_ALERTS_KEY = 'krikbuzz.localAlerts';

export function localAlertsEnabled(): boolean {
  try {
    return (
      localStorage.getItem(LOCAL_ALERTS_KEY) === '1' &&
      typeof Notification !== 'undefined' &&
      Notification.permission === 'granted'
    );
  } catch {
    return false;
  }
}

export function setLocalAlertsEnabled(enabled: boolean): void {
  try {
    if (enabled) localStorage.setItem(LOCAL_ALERTS_KEY, '1');
    else localStorage.removeItem(LOCAL_ALERTS_KEY);
  } catch {
    // Storage unavailable: in-tab alerts still work for this session.
  }
}

/** Shows an OS notification from the open tab (works without Web Push). */
export function showBrowserNotification(title: string, options: NotificationOptions = {}): boolean {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return false;
  try {
    new Notification(title, { icon: '/icon.svg', badge: '/icon.svg', ...options });
    return true;
  } catch {
    return false;
  }
}
