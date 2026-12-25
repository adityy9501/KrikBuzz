import type { AppConfig } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

/** Error carrying provider metadata so callers can schedule retries wisely. */
export class LlmError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly retryAfterMs: number | null,
  ) {
    super(message);
    this.name = 'LlmError';
  }
}

/**
 * Parse Groq-style rate-limit messages:
 *   "... Please try again in 14m24s ..." / "... in 6s ..."
 */
export function parseRetryAfter(message: string): number | null {
  const minutes = message.match(/try again in (\d+)m(\d+)s/);
  if (minutes) return Number(minutes[1]) * 60_000 + Number(minutes[2]) * 1_000;
  const seconds = message.match(/try again in (\d+)s/);
  if (seconds) return Number(seconds[1]) * 1_000;
  return null;
}

export interface LlmClient {
  complete(messages: ChatMessage[], opts?: { json?: boolean; model?: string }): Promise<string>;
  enabled: boolean;
  model: string;
  moderationModel: string;
}

/**
 * Minimal OpenAI-compatible chat client. Works with Groq, OpenRouter,
 * OpenAI-compatible Gemini endpoints, etc. Every call has a hard timeout and
 * failures surface as errors — callers decide the deterministic fallback.
 */
export function createLlmClient(config: AppConfig): LlmClient {
  const { llm } = config;
  return {
    enabled: llm.enabled,
    model: llm.model,
    moderationModel: llm.moderationModel,
    async complete(messages, opts = {}) {
      if (!llm.enabled) throw new LlmError('LLM is not configured (LLM_API_KEY missing)', 0, null);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), llm.timeoutMs);
      try {
        const response = await fetch(`${llm.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${llm.apiKey}`,
          },
          body: JSON.stringify({
            model: opts.model ?? llm.model,
            messages,
            temperature: 0.2,
            // Headroom for reasoning models: their hidden reasoning tokens
            // count against max_tokens, so too small a budget yields an
            // empty completion (observed with gpt-oss on Groq).
            max_tokens: 800,
            ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          const text = await response.text().catch(() => '');
          throw new LlmError(
            `LLM HTTP ${response.status}: ${text.slice(0, 300)}`,
            response.status,
            response.status === 429 ? parseRetryAfter(text) : null,
          );
        }
        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content;
        if (!content) throw new LlmError('LLM returned no content', 502, null);
        return content;
      } catch (error) {
        if (error instanceof LlmError) throw error;
        // Abort/timeout/network — short retry delay, caller falls back meanwhile.
        const timedOut = error instanceof Error && error.name === 'AbortError';
        throw new LlmError(
          timedOut ? 'LLM timeout' : `LLM request failed: ${String(error)}`,
          504,
          timedOut ? 5_000 : 10_000,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
