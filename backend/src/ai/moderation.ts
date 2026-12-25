import type { LlmClient } from './llm.js';

export interface ModerationResult {
  blocked: boolean;
  reason?: string;
}

const MODERATION_PROMPT = `You are a chat moderation classifier for a public cricket fan chat.
Decide if the message VIOLATES the policy. Violations: abuse, hate, slurs, threats, sexual content, spam/scams, personal attacks.
Normal banter about teams or players ("this bowler is rubbish", "what a joke of an innings") is ALLOWED.
Reply JSON only: {"blocked":true|false,"reason":"short reason"}.`;

/**
 * LLM moderation with a hard failure mode: if the classifier is unavailable
 * the caller fails closed (503) rather than letting unmoderated text through.
 */
export async function moderateWithLlm(
  llm: LlmClient,
  text: string,
): Promise<ModerationResult> {
  if (!llm.enabled) return { blocked: false };
  const raw = await llm.complete(
    [
      { role: 'system', content: MODERATION_PROMPT },
      { role: 'user', content: text },
    ],
    { json: true, model: llm.moderationModel },
  );
  const parsed = JSON.parse(raw) as { blocked?: boolean; reason?: string };
  return {
    blocked: Boolean(parsed.blocked),
    reason: parsed.reason ?? 'policy violation',
  };
}
