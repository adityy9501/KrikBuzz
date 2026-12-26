import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
} from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '../lib/api';
import { useChatHistory } from '../lib/useLiveMatch';
import { friendlyError, validateChatText } from '../lib/validation';
import { useAuth } from '../lib/auth';
import type { ChatMessage } from '../lib/types';

interface Props {
  matchId: string;
  onRequireAuth?: () => void;
}

export function ChatPanel({ matchId, onRequireAuth }: Props) {
  const { user } = useAuth();
  const queryClient = useQueryClient();
  const { data, isLoading, isError, refetch } = useChatHistory(matchId);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [olderMessages, setOlderMessages] = useState<ChatMessage[]>([]);
  const [hasMoreOlder, setHasMoreOlder] = useState<boolean | undefined>(undefined);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  const stickToBottom = useRef(true);
  const scrollAnchor = useRef<{ height: number; top: number } | null>(null);

  const liveMessages = data?.messages ?? [];
  const messages = useMemo(() => {
    const byId = new Map<string, ChatMessage>();
    for (const message of olderMessages) byId.set(message.id, message);
    for (const message of liveMessages) byId.set(message.id, message);
    return [...byId.values()].sort(
      (a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
    );
  }, [olderMessages, liveMessages]);
  const hasMore = hasMoreOlder ?? data?.hasMore ?? false;

  useEffect(() => {
    setOlderMessages([]);
    setHasMoreOlder(undefined);
  }, [matchId]);

  useEffect(() => {
    if (stickToBottom.current) bottomRef.current?.scrollIntoView({ block: 'end' });
  }, [messages.length]);

  useLayoutEffect(() => {
    const el = listRef.current;
    const anchor = scrollAnchor.current;
    if (!el || !anchor) return;
    scrollAnchor.current = null;
    el.scrollTop = el.scrollHeight - anchor.height + anchor.top;
  }, [olderMessages.length]);

  function onScroll() {
    const el = listRef.current;
    if (!el) return;
    stickToBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
  }

  async function loadOlderMessages(): Promise<void> {
    const first = messages[0];
    if (!first || loadingOlder) return;
    const el = listRef.current;
    if (el) {
      scrollAnchor.current = { height: el.scrollHeight, top: el.scrollTop };
      stickToBottom.current = false;
    }
    setLoadingOlder(true);
    try {
      const page = await api.chat(matchId, { before: first.id, limit: 30 });
      setOlderMessages((previous) => {
        const seen = new Set(previous.map((message) => message.id));
        return [...page.messages.filter((message) => !seen.has(message.id)), ...previous];
      });
      setHasMoreOlder(Boolean(page.hasMore));
    } catch {
      scrollAnchor.current = null;
      // Keep the current view; the user can tap "Load older messages" again.
    } finally {
      setLoadingOlder(false);
    }
  }

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (!user) return;
    const validation = validateChatText(text);
    if (validation) {
      setError(validation);
      return;
    }
    setError(null);
    setSending(true);
    try {
      const { message } = await api.sendChat(matchId, text.trim());
      queryClient.setQueryData<{ messages: ChatMessage[]; hasMore?: boolean }>(
        ['chat', matchId],
        (prev) => {
          if (!prev) return prev;
          if (prev.messages.some((m) => m.id === message.id)) return prev;
          return { ...prev, messages: [...prev.messages, message] };
        },
      );
      setText('');
      stickToBottom.current = true;
    } catch (err) {
      const code = (err as { code?: string }).code;
      setError(
        code === 'rate_limited'
          ? 'Slow down — max 5 messages per 10 seconds.'
          : code === 'moderation_blocked'
            ? 'That message was blocked by moderation.'
            : friendlyError(err),
      );
      if (code === 'moderation_blocked') setText('');
    } finally {
      setSending(false);
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    // Enter sends; Shift+Enter would add a newline (single-line input anyway).
    if (event.key === 'Enter' && !event.shiftKey) {
      // Form submit handles it; prevent IME composition submits.
      if (event.nativeEvent.isComposing) event.preventDefault();
    }
  }

  return (
    <section className="flex h-full min-h-0 flex-col rounded-2xl border border-white/10 bg-pitch-900" aria-label="Fan chat">
      <header className="border-b border-white/10 px-4 py-3">
        <h2 className="text-sm font-bold tracking-wide uppercase text-flame-400">Fan chat</h2>
      </header>

      <div
        ref={listRef}
        onScroll={onScroll}
        className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-3"
        aria-live="polite"
        aria-relevant="additions"
      >
        {isLoading && <p className="text-sm text-white/50">Loading chat…</p>}
        {isError && (
          <div className="text-sm text-red-300" role="alert">
            Chat failed to load.{' '}
            <button type="button" className="tab-focus underline" onClick={() => void refetch()}>
              Retry
            </button>
          </div>
        )}
        {!isLoading && !isError && messages.length === 0 && (
          <p className="text-sm text-white/45">
            {user
              ? 'No messages yet — say hello to the pavilion.'
              : 'No messages yet — log in to start the conversation.'}
          </p>
        )}
        {!isLoading && !isError && hasMore && (
          <div className="text-center">
            <button
              type="button"
              onClick={() => void loadOlderMessages()}
              disabled={loadingOlder}
              className="tab-focus rounded-full border border-white/15 px-3 py-1 text-xs font-semibold text-white/60 hover:border-white/40 disabled:opacity-50"
            >
              {loadingOlder ? 'Loading older…' : 'Load older messages'}
            </button>
          </div>
        )}
        {messages.map((message) => {
          const mine = message.userId === user?.id;
          return (
            <div key={message.id} className={`flex ${mine ? 'justify-end' : 'justify-start'}`}>
              <div
                className={`max-w-[80%] rounded-2xl px-3 py-2 text-sm ${
                  mine ? 'bg-flame-500 text-pitch-950' : 'bg-pitch-700 text-white/90'
                }`}
              >
                {!mine && <p className="mb-0.5 text-[11px] font-bold opacity-70">{message.name}</p>}
                <p className="break-words whitespace-pre-wrap">{message.text}</p>
              </div>
            </div>
          );
        })}
        <div ref={bottomRef} />
      </div>

      {user ? (
        <form onSubmit={onSubmit} className="border-t border-white/10 p-3 safe-bottom">
          <label htmlFor="chat-input" className="sr-only">
            Chat message
          </label>
          {error && (
            <p className="mb-2 rounded-lg bg-red-500/15 px-3 py-1.5 text-xs text-red-300" role="alert">
              {error}
            </p>
          )}
          <div className="flex gap-2">
            <input
              id="chat-input"
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={onKeyDown}
              maxLength={280}
              placeholder="Message the crowd…"
              autoComplete="off"
              className="tab-focus min-w-0 flex-1 rounded-full border border-white/15 bg-pitch-800 px-4 py-2.5 text-sm text-white placeholder-white/40 focus:border-flame-400"
            />
            <button
              type="submit"
              disabled={sending || text.trim().length === 0}
              className="tab-focus rounded-full bg-flame-500 px-4 py-2.5 text-sm font-bold text-pitch-950 disabled:opacity-50"
            >
              {sending ? '…' : 'Send'}
            </button>
          </div>
        </form>
      ) : (
        <div className="border-t border-white/10 p-3 safe-bottom">
          <div className="flex items-center justify-between gap-3 rounded-2xl border border-white/10 bg-pitch-800/80 px-4 py-2.5">
            <p className="text-xs text-white/55">Log in to join the fan chat.</p>
            <button
              type="button"
              onClick={() => onRequireAuth?.()}
              className="tab-focus shrink-0 rounded-full bg-flame-500 px-4 py-2 text-xs font-bold text-pitch-950 transition hover:brightness-105"
            >
              Log in to chat
            </button>
          </div>
        </div>
      )}
    </section>
  );
}
