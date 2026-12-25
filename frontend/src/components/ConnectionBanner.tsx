import type { SocketStatus } from '../lib/socket';

const MESSAGES: Record<SocketStatus, { text: string; className: string; role: 'status' | 'alert' }> = {
  connecting: { text: 'Connecting to the live feed…', className: 'bg-pitch-700 text-white/80', role: 'status' },
  live: { text: 'Live', className: 'bg-emerald-600/90 text-white', role: 'status' },
  reconnecting: { text: 'Reconnecting — catching up missed balls…', className: 'bg-gold-400 text-pitch-950', role: 'status' },
  offline: { text: 'You are offline — showing the last known score', className: 'bg-red-700 text-white', role: 'alert' },
};

export function ConnectionBanner({ status }: { status: SocketStatus }) {
  const message = MESSAGES[status];
  // "Live" is constant noise; only show the banner when something needs attention.
  if (status === 'live') return null;
  return (
    <div
      className={`sticky top-0 z-20 px-4 py-1.5 text-center text-xs font-bold ${message.className}`}
      role={message.role}
      aria-live={status === 'offline' ? 'assertive' : 'polite'}
    >
      {message.text}
    </div>
  );
}
