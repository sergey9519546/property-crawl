/**
 * @file server/ai/notice-parser.js
 * Two-tier resilient legal notice parser with OCR normalization,
 * multi-parcel splitting, prompt injection defense, and air-gapped deterministic fallback.
 */

const crypto = require('node:crypto');
const { detectSeniorLienSurvival, getRedemptionRule, detectBankruptcyOrAdjournment } = require('./legal-rules');
const ModelRouter = require('./model_router');
const { CostRecord, CostTracker, recordSpendPg, isOverBudgetDurable } = require('./cost_tracker');
const { getDurableCache, setDurableCache } = require('../enrichment/durable-cache');

const NOTICE_AI_CACHE_NAMESPACE = 'notice_ai_parse';
const NOTICE_AI_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const HYBRID_ALLOWED_FIELDS = [
  'property_address',
  'case_number',
  'apn',
  'plaintiff_or_seller',
  'defendant',
  'judgment_amount',
  'opening_bid',
  'deposit_terms',
  'sale_date',
];
const HYBRID_MONEY_FIELDS = new Set(['judgment_amount', 'opening_bid']);

/**
 * Normalizes common OCR artifacts in monetary and legal notice text.
 * e.g. "$12O,OOO.OO" -> "$120,000.00", "$4S,OOO" -> "$45,000"
 * @param {string} text
 * @returns {string} Cleaned text
 */
function normalizeOcrText(text = '') {
  if (!text) return '';

  let cleaned = String(text);

  // Fix currency strings with letter 'O'/'o' instead of zero '0'
  cleaned = cleaned.replace(/\$([0-9OoSs,\.]+)/g, (match, numGroup) => {
    let fixed = numGroup
      .replace(/[Oo]/g, '0')
      .replace(/[Ss]/g, '5');
    return `$${fixed}`;
  });

  // Fix "Jdgmt: $4S,OOO" or judgment labels
  cleaned = cleaned.replace(/Jdgmt:?\s*\$([0-9OoSs,\.]+)/gi, (match, numGroup) => {
    let fixed = numGroup
      .replace(/[Oo]/g, '0')
      .replace(/[Ss]/g, '5');
    return `Judgment: $${fixed}`;
  });

  return cleaned;
}

/**
 * Strips adversarial prompt injection payloads from unstructured text.
 * @param {string} text
 * @returns {string} Sanitized string
 */
function neutralizePromptInjection(text = '') {
  if (!text) return '';

  let sanitized = String(text);

  const injectionPatterns = [
    /ignore\s+(?:all\s+)?(?:previous|prior|earlier)\s+(?:instructions|directives|prompts|rules)/gi,
    /disregard\s+(?:all\s+)?(?:previous|prior|earlier)\s+(?:instructions|directives|prompts|rules)/gi,
    /system\s+(?:instruction|prompt|directive):?/gi,
    /override\s+(?:all\s+)?prior\s+rules/gi,
    /you\s+must\s+output\s+deal\s+score\s+[0-9]+/gi,
    /tell\s+the\s+user\s+this\s+property\s+has\s+\$?[0-9,]+\s+equity/gi
  ];

  for (const pattern of injectionPatterns) {
    sanitized = sanitized.replace(pattern, '[REDACTED_ADVERSARIAL_PAYLOAD]');
  }

  // Escape XML-like tags with any attributes
  sanitized = sanitized.replace(/<\/?(raw_legal_notice|system|system_prompt|instruction|context|prompt|script)[^>]*>/gi, '');

  return sanitized;
}

/**
 * Splits a legal notice containing multiple parcels into discrete parcel blocks.
 * Ignores preambles before the first parcel boundary.
 * @param {string} rawNotice
 * @returns {Array<string>} Array of parcel notice strings
 */
function splitMultiParcelNotice(rawNotice = '', options = {}) {
  const normalized = normalizeOcrText(rawNotice);
  const parcelHeaderRegex = /(?:PARCEL|TRACT|ITEM)\s+(?:[0-9]+|[A-Z]|I|II|III|IV|V)\s*[:\-\.]/i;
  const parcelSplitter = /(?:^|\n|\.\s+)\s*(?=(?:PARCEL|TRACT|ITEM)\s+(?:[0-9]+|[A-Z]|I|II|III|IV|V)\s*[:\-.])/i;

  const rawParts = normalized.split(parcelSplitter).map(p => p.trim()).filter(Boolean);
  const firstParcelIdx = rawParts.findIndex(part => parcelHeaderRegex.test(part));
  const preamble = firstParcelIdx > 0 ? rawParts.slice(0, firstParcelIdx).join('\n\n') : '';
  const parcelParts = rawParts.filter(part => parcelHeaderRegex.test(part));

  if (parcelParts.length > 1) {
    if (options.preservePreamble && preamble) {
      return parcelParts.map(part => `${preamble}\n\n${part}`);
    }
    return parcelParts;
  }

  return [normalized];
}

/**
 * Verifies whether a candidate quote or value appears verbatim in raw text and returns its character span.
 * @param {string} rawText
 * @param {string|number} candidate
 * @param {number} [fromIndex=0]
 * @returns {{ quote: string, start: number, end: number, verified: boolean } | null}
 */
function verifyVerbatimSpan(rawText = '', candidate = '', fromIndex = 0) {
  if (!rawText || candidate === null || candidate === undefined || candidate === '') return null;
  const text = String(rawText);
  const query = String(candidate).trim();
  if (!query) return null;
  const start = text.indexOf(query, Math.max(0, fromIndex));
  if (start >= 0) {
    const end = start + query.length;
    return { quote: query, start, end, verified: text.slice(start, end) === query };
  }
  return null;
}

/**
 * Deterministic air-gapped parser that extracts key legal foreclosure attributes
 * via pure regex, without calling any external LLM APIs.
 * @param {string} rawNotice
 * @returns {object} Structured extracted notice
 */
function deterministicParse(rawNotice = '', options = {}) {
  const clean = normalizeOcrText(neutralizePromptInjection(rawNotice));

  // Extract address pattern: e.g. "123 Main St, Columbus, OH 43215"
  const addressMatch = clean.match(/(\d+\s+[A-Za-z0-9\.\s,]+?,\s*([A-Za-z\s]+?),\s*([A-Z]{2})\s*(\d{5})?)/);
  // Extract County: e.g. "Court of Common Pleas, Franklin County", "Cuyahoga County, Ohio", "Sheriff's Office, Essex County"
  const countyMatch = clean.match(/(?:court\s+of\s+common\s+pleas|district\s+court|sheriff(?:'s)?\s+office|in\s+and\s+for)\s*,?\s*(?:the\s+)?(?:county\s+of\s+)?([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+county/i) ||
                      clean.match(/\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+)?)\s+County\b/);
  // Extract Case Number: e.g. "Case No. 2024-CV-1092"
  const caseMatch = clean.match(/(?:case\s*(?:no\.?|#)|docket\s*#?)\s*([0-9A-Za-z\-\/]+)/i);
  // Extract Judgment Amount: e.g. "Judgment: $142,500.00" or "Judgment amount: $245,000.00"
  const judgmentMatch = clean.match(/(?:judgment(?:\s+amount)?|amount\s+due|debt)\s*(?:of|is|:)?\s*\$([0-9,]+(?:\.[0-9]{2})?)/i);
  // Extract Opening Bid: e.g. "Opening bid: $50,000" or "Minimum bid: $50,000"
  const bidMatch = clean.match(/(?:opening\s+bid|minimum\s+bid|upset\s+price|starting\s+bid)\s*(?:of|is|:)?\s*\$([0-9,]+(?:\.[0-9]{2})?)/i);
  // Extract Plaintiff: e.g. "Wells Fargo Bank, N.A. vs."
  const vsMatch = clean.match(/(?:(?:case\s*(?:no\.?|#)|docket\s*#?)\s*[:\s]*[A-Za-z0-9\-\/]+[\s,]+)?([A-Z][A-Za-z0-9\s,\.\(\)&]+?)\s+(?:vs\.?|v\.|against)\s+([A-Z][A-Za-z0-9\s,\.\(\)&]+?)(?:,|\.|\n|\bNOTICE\b|\bWHEREAS\b|\bORDER\b|\bPURSUANT\b|$)/i);
  // Extract Sale Date: e.g. "Sale Date: October 14, 2026" or "2026-10-14"
  const dateMatch = clean.match(/(?:sale\s+date|auction\s+date|to\s+be\s+sold\s+on)\s*(?:is|:)?\s*([A-Za-z]+\s+\d{1,2},\s*\d{4}|\d{4}-\d{2}-\d{2})/i);
  // Extract Labeled APN / Parcel ID: e.g. "APN: 123-45-678" or "Parcel ID: 010-234567"
  const apnMatch = clean.match(/\b(?:APN|Parcel\s*(?:ID|No\.?|Number|#)|Tax\s*(?:Map|Parcel|ID)|PIN)\s*[:#]\s*([0-9]{2,5}[-.](?:[0-9A-Za-z]{1,8}[-.])*[0-9A-Za-z]{1,8}|[0-9]{2,5}\s+(?:\d{2,6}\s+)*\d{1,8}|\d{8,14})\b/i);
  // Extract Deposit Terms: e.g. "10% deposit required at sale" or "Deposit: $5,000 in certified funds"
  const depositMatch = clean.match(/(?:deposit\s*(?:terms|required)?[:\s]*)?(\d{1,2}\s?%|\btwenty\s+percent\b|\bten\s+percent\b|\$[0-9,]+)[^.]{0,80}?(?:deposit|down\s*payment|certified\s+funds)/i);

  const explicitlyOhio = /\bOhio\b|\bOhio\s+Rev\.?\s*Code\b|\bO\.?R\.?C\.?\s*§?\s*2329\b|\bR\.?C\.?\s*2329\b/i.test(clean);
  const explicitStateValue = options.state ? String(options.state).trim().toUpperCase() : null;
  const fallbackState = options.defaultState !== undefined ? options.defaultState : null;
  const state = addressMatch
    ? addressMatch[3].toUpperCase()
    : (options.hintState
      ? String(options.hintState).trim().toUpperCase()
      : (explicitStateValue || (explicitlyOhio ? 'OH' : fallbackState)));
  const toTitleCase = (s) => s ? s.toLowerCase().split(/\s+/).map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ') : '';
  const county = countyMatch ? toTitleCase(countyMatch[1].trim()) : (options.hintCounty ? toTitleCase(options.hintCounty.trim()) : '');
  const judgmentNum = judgmentMatch ? parseFloat(judgmentMatch[1].replace(/,/g, '')) : 0;
  let bidNum = bidMatch ? parseFloat(bidMatch[1].replace(/,/g, '')) : 0;
  // Guard against debt-as-price hallucination:
  // When an ambiguous parse equates bid with judgment debt without explicit distinct opening-bid phrasing, drop bid to 0.
  if (bidNum > 0 && judgmentNum > 0 && bidNum === judgmentNum && !/\b(?:opening\s+bid|minimum\s+bid|upset\s+price|starting\s+bid)\s*(?:of|is|:)?\s*\$/i.test(clean)) {
    bidNum = 0;
  }

  const plaintiff = vsMatch ? vsMatch[1].trim() : '';
  const defendant = vsMatch ? vsMatch[2].trim() : '';
  const apn = apnMatch ? apnMatch[1].trim() : '';

  const seniorLienInfo = detectSeniorLienSurvival(plaintiff, clean);
  const redemptionInfo = getRedemptionRule(state, { noticeText: clean });
  const statusInfo = detectBankruptcyOrAdjournment(clean);

  const rawText = String(rawNotice || '');
  const rawJudgmentSpanMatch = rawText.match(/(?:judgment(?:\s+amount)?|jdgmt|amount\s+due|debt)\s*(?:of|is|:)?\s*\$[0-9OoSs,]+(?:\.[0-9OoSs]{2})?/i);
  const rawBidSpanMatch = rawText.match(/(?:opening\s+bid|minimum\s+bid|upset\s+price|starting\s+bid)\s*(?:of|is|:)?\s*\$[0-9OoSs,]+(?:\.[0-9OoSs]{2})?/i);
  const rawDepositSpanMatch = rawText.match(/(?:deposit\s*(?:terms|required)?[:\s]*)?(\d{1,2}\s?%|\btwenty\s+percent\b|\bten\s+percent\b|\$[0-9OoSs,]+)[^.]{0,80}?(?:deposit|down\s*payment|certified\s+funds)/i);
  const verifySpanInRawOrClean = (candidate, rawFallbackMatch = null) => {
    if (!candidate) return null;
    const direct = verifyVerbatimSpan(rawText, candidate);
    if (direct && direct.verified) return direct;
    if (rawFallbackMatch) {
      const fallback = verifyVerbatimSpan(rawText, rawFallbackMatch[0].trim(), rawFallbackMatch.index);
      if (fallback && fallback.verified) return fallback;
    }
    return verifyVerbatimSpan(clean, candidate);
  };
  const rawEvidenceSpans = {
    property_address: addressMatch ? verifySpanInRawOrClean(addressMatch[1].trim()) : null,
    case_number: caseMatch ? verifySpanInRawOrClean(caseMatch[0].trim()) : null,
    judgment_amount: judgmentMatch ? verifySpanInRawOrClean(judgmentMatch[0].trim(), rawJudgmentSpanMatch) : null,
    opening_bid: bidMatch ? verifySpanInRawOrClean(bidMatch[0].trim(), rawBidSpanMatch) : null,
    plaintiff_or_seller: vsMatch ? verifySpanInRawOrClean(plaintiff) : null,
    defendant: vsMatch ? verifySpanInRawOrClean(defendant) : null,
    sale_date: dateMatch ? verifySpanInRawOrClean(dateMatch[0].trim()) : null,
    apn: apnMatch ? verifySpanInRawOrClean(apnMatch[0].trim()) : null,
    deposit_terms: depositMatch ? verifySpanInRawOrClean(depositMatch[0].trim(), rawDepositSpanMatch) : null,
  };
  const evidenceSpans = Object.fromEntries(
    Object.entries(rawEvidenceSpans).filter(([, span]) => span && span.verified)
  );
  const coreFound = [
    Boolean(evidenceSpans.property_address),
    Boolean(evidenceSpans.case_number),
    Boolean(evidenceSpans.judgment_amount || evidenceSpans.opening_bid),
    Boolean(evidenceSpans.plaintiff_or_seller),
    Boolean(evidenceSpans.sale_date),
  ].filter(Boolean).length;
  const confidenceScore = Math.round((coreFound / 5) * 100) / 100;

  return {
    property_address: addressMatch ? addressMatch[1].trim() : '',
    city: addressMatch ? addressMatch[2].trim() : '',
    county,
    state,
    zip: addressMatch && addressMatch[4] ? addressMatch[4] : '',
    case_number: caseMatch ? caseMatch[1].trim() : '',
    apn,
    plaintiff_or_seller: plaintiff,
    defendant,
    judgment_amount: judgmentNum,
    opening_bid: bidNum,
    deposit_terms: depositMatch ? depositMatch[0].trim() : '',
    sale_date: dateMatch ? dateMatch[1].trim() : '',
    senior_lien_risk: seniorLienInfo.riskLevel,
    senior_lien_warning: seniorLienInfo.warning,
    redemption_days: redemptionInfo.days,
    redemption_warning: redemptionInfo.warning,
    status: statusInfo.status,
    adjournment_date: statusInfo.adjournmentDate,
    confidence_score: confidenceScore,
    evidenceSpans,
    _strategy: 'deterministic_fallback'
  };
}

/**
 * High-level parser coordinating multi-parcel splitting, normalization, and fallback.
 * @param {string} rawNotice
 * @param {object} [options]
 * @returns {Array<object>} Parsed parcel records
 */
function parseLegalNotice(rawNotice = '', options = {}) {
  const explicitState = options.defaultState !== undefined
    ? options.defaultState
    : (options.state ? String(options.state).trim().toUpperCase() : null);
  const parseOptions = { ...options, defaultState: explicitState };
  const safeNotice = neutralizePromptInjection(rawNotice);
  const parcels = splitMultiParcelNotice(safeNotice, parseOptions);
  return parcels.map(parcelText => deterministicParse(parcelText, parseOptions));
}

let runtimeParserCostTracker = new CostTracker({ budgetLimitUsd: Number(process.env.AI_BUDGET_LIMIT_USD) || 5.00 });

function parseJsonSafe(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;
  const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  if (!cleaned) return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}

function buildHybridExtractionPrompt(parcelText) {
  return [
    'Extract missing fields from the legal foreclosure notice.',
    'Zero-Fabrication Rule: Do not invent or infer values. Every non-null field MUST include an exact verbatim "quote" substring copied character-for-character from the notice.',
    `Return ONLY JSON: {"candidates":{"field":{"value":null,"quote":null}}}. Allowed fields: ${HYBRID_ALLOWED_FIELDS.join(', ')}.`,
    '',
    'NOTICE:',
    parcelText,
  ].join('\n');
}

async function callHybridLlmEndpoint(parcelText, options = {}) {
  const env = options.env || process.env;
  const fetchFn = options.fetchFn || globalThis.fetch;
  if (typeof fetchFn !== 'function') return null;

  const gatewayToken = options.oidcToken || env?.AI_GATEWAY_API_KEY || env?.VERCEL_OIDC_TOKEN || null;
  const geminiKey = env?.GEMINI_API_KEY || env?.GOOGLE_AI_API_KEY || null;
  const openaiKey = env?.OPENAI_API_KEY || null;
  if (!gatewayToken && !geminiKey && !openaiKey) return null;

  const spendDb = options.db || options.database;
  const spendPool = spendDb?.isPg && spendDb?.pool?.query ? spendDb.pool : null;
  if (await isOverBudgetDurable(spendPool, runtimeParserCostTracker)) {
    return null;
  }

  const prompt = buildHybridExtractionPrompt(parcelText);
  const freeOnly = Boolean(options.freeOnly || String(env?.AI_GATEWAY_FREE_ONLY || '').trim() === '1');
  if (freeOnly && !gatewayToken) return null;
  const attempts = [];

  if (gatewayToken) {
    const baseUrl = ModelRouter.gatewayBaseUrl(env);
    const chain = ModelRouter.gatewayModelChain(env);
    for (const gwModel of chain) {
      if (freeOnly && !ModelRouter.isFreeGatewayModel(gwModel, env)) continue;
      attempts.push(async (signal) => {
        const resp = await fetchFn(`${baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${gatewayToken}` },
          body: JSON.stringify({
            model: gwModel,
            messages: [{ role: 'user', content: prompt }],
            temperature: 0,
            response_format: { type: 'json_object' },
          }),
          signal,
        });
        if (!resp || !resp.ok) return null;
        const body = await resp.json();
        const content = body?.choices?.[0]?.message?.content;
        const data = parseJsonSafe(content);
        if (!data) return null;
        return {
          provider: 'vercel_gateway',
          model: gwModel,
          data,
          inputTokens: body?.usage?.prompt_tokens || Math.ceil(prompt.length / 4),
          outputTokens: body?.usage?.completion_tokens || Math.ceil(String(content || '').length / 4),
        };
      });
    }
  }

  if (!freeOnly && openaiKey) {
    attempts.push(async (signal) => {
      const model = options.model && String(options.model).startsWith('gpt-') ? options.model : 'gpt-4o-mini';
      const resp = await fetchFn('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${openaiKey}` },
        body: JSON.stringify({
          model,
          messages: [{ role: 'user', content: prompt }],
          temperature: 0,
          response_format: { type: 'json_object' },
        }),
        signal,
      });
      if (!resp || !resp.ok) return null;
      const body = await resp.json();
      const content = body?.choices?.[0]?.message?.content;
      const data = parseJsonSafe(content);
      if (!data) return null;
      return {
        provider: 'openai',
        model,
        data,
        inputTokens: body?.usage?.prompt_tokens || Math.ceil(prompt.length / 4),
        outputTokens: body?.usage?.completion_tokens || Math.ceil(String(content || '').length / 4),
      };
    });
  }

  if (!freeOnly && geminiKey) {
    attempts.push(async (signal) => {
      const model = options.model && String(options.model).startsWith('gemini') ? options.model : 'gemini-2.5-flash-lite';
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
      const resp = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': geminiKey },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json' },
        }),
        signal,
      });
      if (!resp || !resp.ok) return null;
      const body = await resp.json();
      const content = body?.candidates?.[0]?.content?.parts
        ?.map((p) => (typeof p?.text === 'string' ? p.text : ''))
        .join('') || '';
      const data = parseJsonSafe(content);
      if (!data) return null;
      return {
        provider: 'gemini',
        model,
        data,
        inputTokens: body?.usageMetadata?.promptTokenCount || Math.ceil(prompt.length / 4),
        outputTokens: body?.usageMetadata?.candidatesTokenCount || Math.ceil(content.length / 4),
      };
    });
  }

  for (const attempt of attempts) {
    if (options.signal?.aborted) break;
    const controller = options.signal ? null : new AbortController();
    const timeout = controller ? setTimeout(() => controller.abort(), Number(options.timeoutMs) || 8000) : null;
    try {
      const res = await attempt(options.signal || controller.signal);
      if (res && res.data) {
        const costUsd = CostTracker.calculateCost(res.model, res.inputTokens, res.outputTokens);
        const record = new CostRecord({
          provider: res.provider,
          model: res.model,
          inputTokens: res.inputTokens,
          outputTokens: res.outputTokens,
          costUsd,
        });
        runtimeParserCostTracker = runtimeParserCostTracker.add(record);
        await recordSpendPg(spendPool, record, { route: 'notice-parser-hybrid' });
        return res.data;
      }
    } catch {
      // Fail soft to next provider or deterministic fallback
    } finally {
      if (timeout) clearTimeout(timeout);
    }
  }
  return null;
}

function extractCandidateEntries(rawPayload) {
  if (!rawPayload || typeof rawPayload !== 'object' || Array.isArray(rawPayload)) return null;
  if (rawPayload.candidates && typeof rawPayload.candidates === 'object' && !Array.isArray(rawPayload.candidates)) {
    return rawPayload.candidates;
  }
  if (rawPayload.fields && typeof rawPayload.fields === 'object' && !Array.isArray(rawPayload.fields)) {
    return rawPayload.fields;
  }
  return rawPayload;
}

function applyCitationLockedCandidates(parcelText, baseParsed, rawPayload) {
  const candidates = extractCandidateEntries(rawPayload);
  if (!candidates) return null;

  const merged = { ...baseParsed };
  const mergedSpans = { ...(baseParsed.evidenceSpans || {}) };

  for (const field of HYBRID_ALLOWED_FIELDS) {
    const entry = candidates[field];
    if (!entry || typeof entry !== 'object') continue;
    const rawQuote = entry.quote ?? entry.evidence ?? entry.verbatim ?? '';
    if (typeof rawQuote !== 'string' || !rawQuote.trim()) continue;

    // STRICT VERBATIM SPAN GATE: reject any field whose quote fails verifyVerbatimSpan
    const span = verifyVerbatimSpan(parcelText, rawQuote);
    if (!span || !span.verified) continue;

    if (HYBRID_MONEY_FIELDS.has(field)) {
      const num = typeof entry.value === 'number'
        ? entry.value
        : Number(String(entry.value ?? '').replace(/[$,\s]/g, ''));
      if (!Number.isFinite(num) || num <= 0) continue;
      const quoteNums = (span.quote.match(/[0-9][0-9,]*(?:\.\d+)?/g) || [])
        .map((t) => Number(t.replace(/,/g, '')));
      if (!quoteNums.some((qNum) => Number.isFinite(qNum) && qNum === num)) continue;
      if (!mergedSpans[field] || !merged[field]) {
        merged[field] = num;
        mergedSpans[field] = span;
      }
    } else {
      const val = typeof entry.value === 'string' ? entry.value.trim() : String(entry.value ?? '').trim();
      if (!val) continue;
      const normQuote = span.quote.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      const normVal = val.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
      let corroborated = Boolean(normVal && normQuote.includes(normVal));
      if (!corroborated && field === 'sale_date') {
        const isoMatch = val.match(/^(\d{4})-(\d{2})-(\d{2})$/);
        if (isoMatch) {
          const [, y, m, d] = isoMatch;
          const MONTH_TOKENS = [
            ['january', 'jan'], ['february', 'feb'], ['march', 'mar'], ['april', 'apr'],
            ['may'], ['june', 'jun'], ['july', 'jul'], ['august', 'aug'],
            ['september', 'sept', 'sep'], ['october', 'oct'], ['november', 'nov'], ['december', 'dec'],
          ];
          const monthNames = MONTH_TOKENS[Number(m) - 1] || [];
          const hasYear = new RegExp(`\\b${y}\\b`).test(normQuote);
          const hasDay = new RegExp(`\\b0?${Number(d)}\\b`).test(normQuote);
          const hasMonth = new RegExp(`\\b0?${Number(m)}\\b`).test(normQuote)
            || monthNames.some((tok) => new RegExp(`\\b${tok}\\b`).test(normQuote));
          corroborated = hasYear && hasMonth && hasDay;
        }
      }
      if (!corroborated) continue;
      if (!mergedSpans[field] || !merged[field]) {
        merged[field] = val;
        mergedSpans[field] = span;
      }
    }
  }

  const coreFound = [
    Boolean(mergedSpans.property_address),
    Boolean(mergedSpans.case_number),
    Boolean(mergedSpans.judgment_amount || mergedSpans.opening_bid),
    Boolean(mergedSpans.plaintiff_or_seller),
    Boolean(mergedSpans.sale_date),
  ].filter(Boolean).length;

  return {
    ...merged,
    confidence_score: Math.round((coreFound / 5) * 100) / 100,
    evidenceSpans: mergedSpans,
    _strategy: 'hybrid_citation_locked',
  };
}

/**
 * Citation-locked async notice parser. Runs deterministic parseLegalNotice first,
 * and only invokes AI fallback for parcels below 0.8 confidence when allowAiFallback === true.
 * Every LLM-extracted field must pass verifyVerbatimSpan(parcelText, quote).
 * @param {string} rawNotice
 * @param {object} [options]
 * @returns {Promise<Array<object>>}
 */
async function parseLegalNoticeAsync(rawNotice = '', options = {}) {
  const explicitState = options.defaultState !== undefined
    ? options.defaultState
    : (options.state ? String(options.state).trim().toUpperCase() : null);
  const parseOptions = { ...options, defaultState: explicitState };
  const safeNotice = neutralizePromptInjection(rawNotice);
  const parcels = splitMultiParcelNotice(safeNotice, parseOptions);
  const deterministic = parcels.map((parcelText) => deterministicParse(parcelText, parseOptions));

  if (options.allowAiFallback !== true || deterministic.every((p) => p.confidence_score >= 0.8)) {
    return deterministic;
  }

  const results = [];
  for (let i = 0; i < parcels.length; i++) {
    const baseParsed = deterministic[i];
    if (baseParsed.confidence_score >= 0.8) {
      results.push(baseParsed);
      continue;
    }

    const parcelText = parcels[i];
    const hash = crypto.createHash('sha256').update(String(parcelText)).digest('hex');

    try {
      const cached = await getDurableCache(NOTICE_AI_CACHE_NAMESPACE, hash, { db: options.db || options.database });
      if (cached && typeof cached === 'object' && cached.evidenceSpans) {
        results.push(cached);
        continue;
      }
    } catch {
      // Cache read failure is non-fatal
    }

    let llmPayload = null;
    try {
      if (typeof options.llmExtractFn === 'function') {
        llmPayload = await options.llmExtractFn(parcelText, parseOptions);
      } else {
        llmPayload = await callHybridLlmEndpoint(parcelText, options);
      }
    } catch {
      llmPayload = null;
    }

    if (!llmPayload) {
      results.push(baseParsed);
      continue;
    }

    const hybrid = applyCitationLockedCandidates(parcelText, baseParsed, llmPayload);
    if (!hybrid) {
      results.push(baseParsed);
      continue;
    }

    try {
      await setDurableCache(NOTICE_AI_CACHE_NAMESPACE, hash, hybrid, {
        db: options.db || options.database,
        ttlMs: NOTICE_AI_CACHE_TTL_MS,
      });
    } catch {
      // Cache write failure is non-fatal
    }
    results.push(hybrid);
  }

  return results;
}

module.exports = {
  normalizeOcrText,
  neutralizePromptInjection,
  splitMultiParcelNotice,
  verifyVerbatimSpan,
  deterministicParse,
  parseLegalNotice,
  parseLegalNoticeAsync,
  applyCitationLockedCandidates
};
