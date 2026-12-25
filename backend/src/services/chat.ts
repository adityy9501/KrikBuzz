import type { DbPool } from '../db.js';
import { HttpError, type PublicUser } from './auth.js';

export interface ChatMessage {
  id: string;
  matchId: string;
  userId: string;
  name: string;
  text: string;
  createdAt: string;
}

/**
 * Deterministic abuse rules. Always run first — they guarantee a 422 for
 * unambiguous abuse even when the LLM is unavailable.
 */
const BLOCKED_PATTERNS: RegExp[] = [
  /\b(kill|murder|rape|hang\s+yourself|go\s+die|commit\s+suicide)\b/i,
  /\b(fuck|fucker|fucking|shit|bitch|asshole|cunt|nigger|retard)\w*/i,
  // Censored/leetspeak variants: f***ing, f*ck, sh*t, a**hole, ni**er, ...
  /\bf\*+ing\b/i,
  /\bf\*+ck/i,
  /\bsh\*+t\b/i,
  /\ba\*+hole\b/i,
  /\bbi\*+ch\b/i,
  /\bc\*+t\b/i,
  /\bni\*+/i,
  /\br\*+ard\b/i,
  /\b(scam|fraudster)\b.*\b(scam|fraudster)\b/i,
];

export function ruleCheck(text: string): { blocked: boolean; reason?: string } {
  const normalised = text.replace(/\s+/g, ' ').trim();
  for (const pattern of BLOCKED_PATTERNS) {
    if (pattern.test(normalised)) {
      return { blocked: true, reason: 'abusive language' };
    }
  }
  return { blocked: false };
}

export async function postChat(
  pool: DbPool,
  matchId: string,
  user: PublicUser,
  text: string,
  moderate: (text: string) => Promise<{ blocked: boolean; reason?: string }>,
): Promise<ChatMessage> {
  const match = await pool.query('SELECT id FROM matches WHERE id = $1', [matchId]);
  if (!match.rows[0]) throw new HttpError(404, 'not_found', 'Match not found');

  const rules = ruleCheck(text);
  if (rules.blocked) throw new HttpError(422, 'moderation_blocked', `Message blocked: ${rules.reason}`);

  const ai = await moderate(text);
  if (ai.blocked) throw new HttpError(422, 'moderation_blocked', `Message blocked: ${ai.reason}`);

  const result = await pool.query<ChatMessageRow>(
    `INSERT INTO chat_messages (match_id, user_id, text)
     VALUES ($1, $2, $3)
     RETURNING id, match_id, user_id, text, created_at`,
    [matchId, user.id, text],
  );
  const row = result.rows[0];
  if (!row) throw new HttpError(500, 'internal_error', 'Failed to store message');
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    name: user.name,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

interface ChatMessageRow {
  id: string;
  match_id: string;
  user_id: string;
  text: string;
  created_at: Date;
}

export interface ChatPage {
  messages: ChatMessage[];
  hasMore: boolean;
}

function serialiseMessage(row: ChatMessageRow & { name: string }): ChatMessage {
  return {
    id: row.id,
    matchId: row.match_id,
    userId: row.user_id,
    name: row.name,
    text: row.text,
    createdAt: row.created_at.toISOString(),
  };
}

export async function recentChat(
  pool: DbPool,
  matchId: string,
  options: { limit?: number; before?: string } = {},
): Promise<ChatPage> {
  const limit = Math.min(100, Math.max(1, options.limit ?? 50));
  const before = options.before;

  if (before) {
    // Keyset cursor on (created_at, id) so same-millisecond messages never
    // get skipped or duplicated across pages.
    const anchor = (
      await pool.query<{ id: string; created_at: Date }>(
        'SELECT id, created_at FROM chat_messages WHERE id = $1 AND match_id = $2',
        [before, matchId],
      )
    ).rows[0];
    if (!anchor) return { messages: [], hasMore: false };
    const result = await pool.query<ChatMessageRow & { name: string }>(
      `SELECT c.id, c.match_id, c.user_id, c.text, c.created_at, u.name
         FROM chat_messages c JOIN users u ON u.id = c.user_id
        WHERE c.match_id = $1
          AND (c.created_at, c.id) < ($2, $3)
        ORDER BY c.created_at DESC, c.id DESC
        LIMIT $4`,
      [matchId, anchor.created_at, anchor.id, limit + 1],
    );
    const hasMore = result.rows.length > limit;
    return {
      messages: result.rows.slice(0, limit).map(serialiseMessage).reverse(),
      hasMore,
    };
  }

  const result = await pool.query<ChatMessageRow & { name: string }>(
    `SELECT c.id, c.match_id, c.user_id, c.text, c.created_at, u.name
       FROM chat_messages c JOIN users u ON u.id = c.user_id
      WHERE c.match_id = $1
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT $2`,
    [matchId, limit + 1],
  );
  const hasMore = result.rows.length > limit;
  return {
    messages: result.rows.slice(0, limit).map(serialiseMessage).reverse(),
    hasMore,
  };
}
