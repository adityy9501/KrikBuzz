import { useEffect, useRef, useState } from 'react';
import { api, getToken } from '../lib/api';
import { useAuth } from '../lib/auth';
import { localAlertsEnabled, setLocalAlertsEnabled, showBrowserNotification } from '../lib/alerts';

type State = 'unsupported' | 'off' | 'on' | 'local' | 'loading' | 'denied';

const PUSH_HINT =
  'Browser push service failed. Real background push needs the OS push service: try Chrome/Firefox, or check Windows Settings → System → Notifications → allow Microsoft Edge. In-tab alerts work while this tab stays open.';

const READY_TIMEOUT_MS = 8_000;

function supported(): boolean {
  return (
    typeof window !== 'undefined' &&
    'serviceWorker' in navigator &&
    'PushManager' in window &&
    'Notification' in window
  );
}

/** `navigator.serviceWorker.ready` never resolves if registration failed. */
function serviceWorkerReady(): Promise<ServiceWorkerRegistration> {
  return Promise.race([
    navigator.serviceWorker.ready,
    new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error('Service worker is not ready')), READY_TIMEOUT_MS);
    }),
  ]);
}

/**
 * Bell button + small status panel for wicket push notifications.
 * Clicking the bell opens the panel; enabling subscribes this browser's push
 * endpoint with our API; the server sends a push on every wicket.
 */
interface Props {
  onRequireAuth?: () => void;
}

export function PushToggle({ onRequireAuth }: Props = {}) {
  const { user } = useAuth();
  const isGuest = !user;
  const [state, setState] = useState<State>('loading');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const containerRef = useRef<HTMLDivElement | null>(null);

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
        const registration = await serviceWorkerReady();
        const existing = await registration.pushManager.getSubscription();
        if (cancelled) return;
        if (existing) setState('on');
        else if (localAlertsEnabled()) setState('local');
        else setState('off');
      } catch {
        if (!cancelled) setState(localAlertsEnabled() ? 'local' : 'off');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: MouseEvent | TouchEvent) => {
      if (containerRef.current && !containerRef.current.contains(event.target as Node)) {
        setOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onPointer);
    document.addEventListener('touchstart', onPointer);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onPointer);
      document.removeEventListener('touchstart', onPointer);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  async function enable(): Promise<void> {
    if (!user || !getToken()) {
      setOpen(false);
      if (onRequireAuth) onRequireAuth();
      else setMessage('Log in first to enable wicket alerts.');
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== 'granted') {
        setState(permission === 'denied' ? 'denied' : 'off');
        setMessage(
          permission === 'denied'
            ? 'Notifications are blocked for this site.'
            : 'Permission was not granted — click Enable again to retry.',
        );
        return;
      }
      const { publicKey } = await api.pushPublicKey();
      if (!publicKey) {
        setMessage('Push is not configured on the server.');
        return;
      }
      const registration = await serviceWorkerReady();
      const subscription = await registration.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(publicKey),
      });
      await api.pushSubscribe(subscription.toJSON());
      setLocalAlertsEnabled(false);
      setState('on');
      setMessage('Alerts enabled on this device. You will get a notification on every wicket.');
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (
        Notification.permission === 'granted' &&
        /push service|registration failed|abort|network/i.test(reason)
      ) {
        setLocalAlertsEnabled(true);
        setState('local');
        const shown = showBrowserNotification('Krikbuzz Live — in-tab alerts on', {
          body: 'Browser push is unavailable here, so wickets will notify you while this tab is open.',
          tag: 'krikbuzz-alerts-test',
        });
        setMessage(shown ? PUSH_HINT : 'Could not show a notification — check OS notification settings.');
      } else {
        setMessage(reason ? `Could not enable alerts: ${reason}` : 'Could not enable alerts.');
      }
    } finally {
      setBusy(false);
    }
  }

  async function disable(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      if (state !== 'local') {
        const registration = await serviceWorkerReady();
        const subscription = await registration.pushManager.getSubscription();
        if (subscription) {
          await api.pushUnsubscribe(subscription.endpoint);
          await subscription.unsubscribe();
        }
      }
      setLocalAlertsEnabled(false);
      setState('off');
      setMessage('Alerts turned off for this device.');
    } catch (error) {
      setMessage(error instanceof Error && error.message ? error.message : 'Could not turn off alerts.');
    } finally {
      setBusy(false);
    }
  }

  async function sendTest(): Promise<void> {
    setBusy(true);
    setMessage(null);
    try {
      if (state === 'local') {
        const shown = showBrowserNotification('Krikbuzz Live — alerts are on', {
          body: 'You will get a notification like this every time a wicket falls while this tab is open.',
          tag: 'krikbuzz-alerts-test',
        });
        setMessage(shown ? 'Test notification shown by this tab.' : 'Could not show a notification — check OS settings.');
        return;
      }
      const result = await api.pushTest();
      setMessage(`Test notification sent (${result.delivered} device${result.delivered === 1 ? '' : 's'}).`);
    } catch (error) {
      setMessage(error instanceof Error && error.message ? error.message : 'Test notification failed.');
      if (String(error).toLowerCase().includes('not found') || String(error).toLowerCase().includes('no_subscription')) {
        setState('off');
      }
    } finally {
      setBusy(false);
    }
  }

  const label =
    state === 'on'
      ? 'Wicket alerts on'
      : state === 'local'
        ? 'In-tab wicket alerts on'
        : state === 'loading'
          ? 'Checking wicket alerts'
          : state === 'denied'
            ? 'Wicket alerts blocked'
            : state === 'unsupported'
              ? 'Wicket alerts unsupported'
              : 'Enable wicket alerts';

  return (
    <div ref={containerRef} className="relative">
      <button
        type="button"
        onClick={() => setOpen((value) => !value)}
        aria-expanded={open}
        aria-haspopup="dialog"
        aria-pressed={state === 'on' || state === 'local'}
        aria-label={label}
        title={label}
        className={`tab-focus rounded-full border px-2.5 py-1.5 text-sm ${
          state === 'on'
            ? 'border-flame-500 bg-flame-500/20 text-flame-400'
            : state === 'local'
              ? 'border-flame-500/60 bg-flame-500/10 text-flame-300'
              : 'border-white/15 text-white/70 hover:border-white/40'
        }`}
      >
        <span aria-hidden="true">{state === 'on' || state === 'local' ? '🔔' : '🔕'}</span>
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Wicket push notifications"
          className="absolute right-0 z-30 mt-2 w-72 rounded-xl border border-white/15 bg-pitch-900 p-3 text-left shadow-xl"
        >
          <p className="text-[11px] font-bold uppercase tracking-wide text-white/60">
            Wicket alerts
          </p>
          {state === 'loading' && (
            <p className="mt-1.5 text-xs text-white/70">Checking this device…</p>
          )}
          {state === 'unsupported' && (
            <p className="mt-1.5 text-xs text-white/70">
              This browser does not support push notifications.
            </p>
          )}
          {state === 'denied' && (
            <p className="mt-1.5 text-xs text-white/70">
              Notifications are blocked for this site. Allow them in your browser&apos;s site
              settings, then reload.
            </p>
          )}
          {(state === 'off' || state === 'on' || state === 'local') && (
            <p className="mt-1.5 text-xs text-white/70">
              {state === 'on'
                ? 'Alerts are ON for this device. You get a system notification on every wicket.'
                : state === 'local'
                  ? 'In-tab alerts are ON this device. Wickets notify you while this tab stays open.'
                  : 'Get a system notification on this device whenever a wicket falls.'}
            </p>
          )}
          {state === 'local' && (
            <p className="mt-1.5 text-[11px] leading-snug text-white/50">{PUSH_HINT}</p>
          )}
          {isGuest && state !== 'unsupported' && (
            <div className="mt-2.5">
              <p className="text-xs leading-relaxed text-white/70">
                Log in to turn on wicket alerts for this device.
              </p>
              <button
                type="button"
                onClick={() => {
                  setOpen(false);
                  if (onRequireAuth) onRequireAuth();
                  else setMessage('Log in first to enable wicket alerts.');
                }}
                className="tab-focus mt-2 rounded-lg bg-flame-500 px-3 py-1.5 text-xs font-bold text-white transition hover:brightness-105"
              >
                Log in to enable alerts
              </button>
            </div>
          )}
          {!isGuest && (state === 'off' || state === 'on' || state === 'local') && (
            <div className="mt-2.5 flex flex-wrap gap-2">
              {state === 'off' ? (
                <button
                  type="button"
                  onClick={() => void enable()}
                  disabled={busy}
                  className="tab-focus rounded-lg bg-flame-500 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
                >
                  {busy ? 'Enabling…' : 'Enable alerts'}
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => void sendTest()}
                    disabled={busy}
                    className="tab-focus rounded-lg bg-flame-500 px-3 py-1.5 text-xs font-bold text-white disabled:opacity-50"
                  >
                    {busy ? 'Sending…' : 'Send test'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void disable()}
                    disabled={busy}
                    className="tab-focus rounded-lg border border-white/15 px-3 py-1.5 text-xs font-semibold text-white/70 disabled:opacity-50"
                  >
                    Turn off
                  </button>
                </>
              )}
            </div>
          )}
          {message && (
            <p
              role="status"
              className="mt-2 rounded-lg bg-white/10 px-2 py-1.5 text-[11px] text-white/80"
            >
              {message}
            </p>
          )}
        </div>
      )}
    </div>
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
