/** The context window a /models entry reports, in tokens, under the names
 *  OpenAI-compatible hosts use (OpenRouter, Groq, Mistral, vLLM, Together,
 *  Fireworks, Anthropic). 0 when it reports none. */
export function reportedContext(m: Record<string, unknown>): number {
  const top = m.top_provider as Record<string, unknown> | undefined;
  const candidates = [m.context_length, m.context_window, m.max_context_length, m.max_model_len,
    m.max_input_tokens, m.inputTokenLimit, m.input_token_limit, top?.context_length];
  for (const v of candidates) {
    const n = typeof v === "string" ? Number(v) : v;
    if (typeof n === "number" && Number.isFinite(n) && n >= 1024 && n <= 20_000_000) return Math.floor(n);
  }
  return 0;
}
