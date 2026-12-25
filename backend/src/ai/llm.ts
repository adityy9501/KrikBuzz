import type { AppConfig } from '../config.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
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
      if (!llm.enabled) throw new Error('LLM is not configured (LLM_API_KEY missing)');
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
            max_tokens: 400,
            ...(opts.json ? { response_format: { type: 'json_object' } } : {}),
          }),
          signal: controller.signal,
        });
        if (!response.ok) {
          throw new Error(`LLM HTTP ${response.status}: ${await response.text().catch(() => '')}`);
        }
        const data = (await response.json()) as {
          choices?: Array<{ message?: { content?: string } }>;
        };
        const content = data.choices?.[0]?.message?.content;
        if (!content) throw new Error('LLM returned no content');
        return content;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
