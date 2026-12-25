import type {
  BallEvent,
  ChatMessage,
  LeaderboardRow,
  Match,
  PredictionWindow,
  User,
} from './types';

const TOKEN_KEY = 'krikbuzz.token';

export function getToken(): string | null {
  return localStorage.getItem(TOKEN_KEY);
}

export function setToken(token: string | null): void {
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

export class ApiError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message);
  }
}

async function request<T>(path: string, options: RequestInit = {}): Promise<T> {
  const token = getToken();
  const res = await fetch(path, {
    ...options,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...options.headers,
    },
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch {
    // empty body
  }
  if (!res.ok) {
    const err = body as { error?: string; message?: string } | null;
    throw new ApiError(res.status, err?.error ?? 'error', err?.message ?? `Request failed (${res.status})`);
  }
  return body as T;
}

export const api = {
  health: () => request<{ status: string }>('/api/health'),

  signup: (email: string, password: string, name: string) =>
    request<{ token: string; user: User }>('/api/auth/signup', {
      method: 'POST',
      body: JSON.stringify({ email, password, name }),
    }),

  login: (email: string, password: string) =>
    request<{ token: string; user: User }>('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ email, password }),
    }),

  matches: () => request<{ matches: Match[] }>('/api/matches'),

  match: (id: string) => request<{ match: Match }>(`/api/matches/${id}`),

  balls: (id: string, opts: { since?: number; before?: number; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.since !== undefined) params.set('since', String(opts.since));
    if (opts.before !== undefined) params.set('before', String(opts.before));
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const query = params.toString();
    return request<{ balls: BallEvent[]; hasMore?: boolean }>(
      `/api/matches/${id}/balls${query ? `?${query}` : ''}`,
    );
  },

  predict: (id: string, body: { innings: number; over: number; bucket: '0-5' | '6-10' | '11+' }) =>
    request<{ points: null; bucket: string; innings: number; over: number }>(
      `/api/matches/${id}/predictions`,
      { method: 'POST', body: JSON.stringify(body) },
    ),

  myPredictions: (id: string) =>
    request<{ predictions: Array<{ innings: number; over: number; bucket: string; points: number | null; is_exact: boolean | null }> }>(
      `/api/matches/${id}/predictions`,
    ),

  leaderboard: (id: string) => request<{ leaderboard: LeaderboardRow[] }>(`/api/matches/${id}/leaderboard`),

  chat: (id: string, opts: { before?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.before) params.set('before', opts.before);
    if (opts.limit !== undefined) params.set('limit', String(opts.limit));
    const query = params.toString();
    return request<{ messages: ChatMessage[]; hasMore?: boolean }>(
      `/api/matches/${id}/chat${query ? `?${query}` : ''}`,
    );
  },

  sendChat: (id: string, text: string) =>
    request<{ message: ChatMessage }>(`/api/matches/${id}/chat`, {
      method: 'POST',
      body: JSON.stringify({ text }),
    }),

  ask: (id: string, question: string) =>
    request<{ answer: string; source?: 'llm' | 'template' | 'refusal' }>(`/api/matches/${id}/ask`, {
      method: 'POST',
      body: JSON.stringify({ question }),
    }),

  summaries: (id: string) =>
    request<{
      summaries: Array<{ loop: number; innings: number; summary: string; highlights: string[]; source: string }>;
    }>(`/api/matches/${id}/summaries`),

  pushPublicKey: () => request<{ publicKey: string | null }>('/api/push/public-key'),

  pushSubscribe: (subscription: PushSubscriptionJSON) =>
    request<{ ok: boolean }>('/api/push/subscribe', {
      method: 'POST',
      body: JSON.stringify(subscription),
    }),

  pushUnsubscribe: (endpoint: string) =>
    request<{ ok: boolean }>('/api/push/unsubscribe', {
      method: 'POST',
      body: JSON.stringify({ endpoint }),
    }),

  pushTest: () =>
    request<{ ok: boolean; delivered: number }>('/api/push/test', {
      method: 'POST',
      body: JSON.stringify({}),
    }),
};

export function oversFromLegalBalls(legalBalls: number): string {
  return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`;
}

export function runRate(runs: number, legalBalls: number): number {
  if (legalBalls === 0) return 0;
  return Number(((runs * 6) / legalBalls).toFixed(2));
}

export type { PredictionWindow };
