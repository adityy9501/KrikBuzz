import { useEffect, useState } from 'react';
import { api, getToken } from '../lib/api';

type State = 'unsupported' | 'off' | 'on' | 'loading' | 'denied';

function supported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/**
 * Bell toggle for wicket push notifications. Subscribes the browser's push
 * endpoint to our API; the server sends a push on every wicket.
 */
export function PushToggle() {
  const [state, setState] = useState<State>('loading');

  useEffect(() => {
    if (!supported()) {
      setState('unsupported');
      return;
    }
    if (Notification.permission === 'denied') {
      setState('denied');
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const registration = await navigator.serviceWorker.ready;
        const existing = await registration.pushManager.getSubscription();
        if (!cancelled) setState(existing ? 'on' : 'off');
      } catch {
        if (!cancelled) setState('off');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  async function toggle() {
    if (state === 'on') {
      setState('loading');
      try {
        const registration = await navigator.serviceWorker.ready;
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) {
          await api.pushUnsubscribe(subscription.endpoint);
          await subscription.unsubscribe();
        }
        setState('off');
      } catch {
        setState('on');
      }
      return;
    }
    if (state !== 'off') return;
    if (!getToken()) return; // login required; API enforces auth anyway
    setState('loading');
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'denied' : 'off');
        return;
      }
      const { publicKey } = await api.pushPublicKey();
      if (!publicKey) {
        setState('unsupported');
        return;
      }
      const registration = await navigator.serviceWorker.ready;
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      await api.pushSubscribe(subscription.toJSON());
      setState('on');
    } catch {
      setState('off');
    }
  }

  if (state === 'unsupported' || state === 'denied') return null;

  const label =
    state === 'on' ? 'Wicket alerts on' : state === 'loading' ? '…' : 'Enable wicket alerts';

  return (
    <button
      type="button"
      onClick={() => void toggle()}
      disabled={state === 'loading'}
      aria-pressed={state === 'on'}
      title={label}
      className={`tab-focus rounded-full border px-2.5 py-1.5 text-sm ${
        state === 'on'
          ? 'border-flame-500 bg-flame-500/20 text-flame-400'
          : 'border-white/15 text-white/70 hover:border-white/40'
      }`}
    >
      <span aria-hidden="true">{state === 'on' ? '🔔' : '🔕'}</span>
      <span className="sr-only">{label}</span>
    </button>
  );
}

/** VAPID public keys are base64url; PushManager wants Uint8Array. */
function urlBase64ToUint8Array(base64String: string): Uint8Array<ArrayBuffer> {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const raw = atob(base64);
  const output = new Uint8Array(new ArrayBuffer(raw.length));
  for (let i = 0; i < raw.length; i += 1) output[i] = raw.charCodeAt(i);
  return output;
}
