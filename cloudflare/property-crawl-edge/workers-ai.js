// Hard-budgeted Cloudflare Workers AI helper for Workers Paid ($5/mo, 10,000 neurons/day included).
// Zero runtime npm dependencies so worker.js remains directly testable in Node.js (`node --test`).

export const DEFAULT_WORKERS_AI_MODEL = '@cf/meta/llama-3.1-8b-instruct-fast';
export const DAILY_WORKERS_AI_CALL_LIMIT = 50;
export const MAX_AI_INPUT_CHARS = 8_000;

export async function summarizeNoticeWithWorkersAi(env, { text, listingContext = {} } = {}) {
  const rawText = typeof text === 'string' ? text.trim() : '';
  if (!rawText) {
    return { ok: false, status: 400, error: 'Notice text is required' };
  }
  if (!env?.AI || typeof env.AI.run !== 'function') {
    return { ok: false, status: 503, error: 'workers_ai_binding_unavailable' };
  }

  const clippedText = rawText.slice(0, MAX_AI_INPUT_CHARS);
  const contextLine = listingContext && typeof listingContext === 'object' && Object.keys(listingContext).length > 0
    ? `Context: ${JSON.stringify(listingContext).slice(0, 600)}\n`
    : '';

  const startedAt = Date.now();
  try {
    const response = await env.AI.run(DEFAULT_WORKERS_AI_MODEL, {
      messages: [
        {
          role: 'system',
          content:
            'You are a strict distressed-real-estate fine-print extractor. Extract ONLY facts explicitly stated in the notice: '
            + 'auctionDate, openingBidOrJudgment, liensOrEncumbrances, occupancyOrRedemptionWarnings, and keyCatch. '
            + 'NEVER invent or estimate ARV, market value, rent, or unstated numbers. Respond in compact JSON.',
        },
        {
          role: 'user',
          content: `${contextLine}Notice text:\n${clippedText}`,
        },
      ],
      max_tokens: 400,
    });

    const outputText = typeof response === 'string'
      ? response
      : String(response?.response ?? response?.text ?? JSON.stringify(response ?? ''));
    let summary = null;
    try {
      const jsonMatch = outputText.match(/\{[\s\S]*\}/);
      if (jsonMatch) summary = JSON.parse(jsonMatch[0]);
    } catch {}

    return {
      ok: true,
      status: 200,
      model: DEFAULT_WORKERS_AI_MODEL,
      summary,
      rawText: outputText.slice(0, 2_000),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  } catch (err) {
    return {
      ok: false,
      status: 502,
      model: DEFAULT_WORKERS_AI_MODEL,
      error: err instanceof Error ? err.message : String(err),
      durationMs: Math.max(0, Date.now() - startedAt),
    };
  }
}
