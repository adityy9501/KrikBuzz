export type TabId = 'live' | 'predict' | 'chat' | 'ask';

const TABS: Array<{ id: TabId; label: string; icon: string }> = [
  { id: 'live', label: 'Live', icon: '🏏' },
  { id: 'predict', label: 'Predict', icon: '🎯' },
  { id: 'chat', label: 'Chat', icon: '💬' },
  { id: 'ask', label: 'Ask', icon: '✨' },
];

interface Props {
  active: TabId;
  onChange: (tab: TabId) => void;
  chatBadge?: number;
}

export function TabBar({ active, onChange, chatBadge = 0 }: Props) {
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-30 border-t border-white/10 bg-pitch-900/95 backdrop-blur safe-bottom"
      aria-label="Match sections"
    >
      <ul className="mx-auto flex max-w-lg">
        {TABS.map((tab) => {
          const isActive = tab.id === active;
          return (
            <li key={tab.id} className="flex-1">
              <button
                type="button"
                onClick={() => onChange(tab.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`tab-focus relative flex w-full flex-col items-center gap-0.5 py-2.5 text-[11px] font-semibold ${
                  isActive ? 'text-flame-400' : 'text-white/55 hover:text-white/80'
                }`}
              >
                <span className="text-lg leading-none" aria-hidden="true">
                  {tab.icon}
                </span>
                {tab.label}
                {tab.id === 'chat' && chatBadge > 0 && (
                  <span
                    className="absolute top-1.5 right-1/4 flex h-4 min-w-4 items-center justify-center rounded-full bg-flame-500 px-1 text-[10px] font-black text-pitch-950"
                    aria-label={`${chatBadge} new messages`}
                  >
                    {chatBadge > 9 ? '9+' : chatBadge}
                  </span>
                )}
              </button>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
