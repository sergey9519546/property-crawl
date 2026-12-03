const {
  ScraperCircuitBreaker,
  ScraperResponseError
} = require('./circuit-breaker');
const { autoThrottle, noteRetryAfter, recordHostLatency } = require('./auto-throttle');
const { isBlockedSsrfHost } = require('./zyte-client');
const net = require('node:net');
const dnsPromises = require('node:dns').promises;

const MAX_REDIRECTS = 5;

// SSRF guard for the native scraper fetch tier. zyte-client validates its own
// egress; this path (BaseScraper.requestText / waterfallFetch native tier)
// previously fetched any URL with redirect-follow and no host validation, so
// a publisher URL (or an open redirect / DNS rebinding to 169.254.169.254,
// 10/172.16/192.168, loopback, ::1, mapped IPv4) could reach internal
// services. Validate the request URL, then re-validate the FINAL URL before
// reading any body: undici follows redirects transparently, so a publisher
// redirect onto a private host must not leak the internal response.
function assertFetchableUrl(url) {
  let parsed;
  try { parsed = new URL(String(url)); } catch { return { ok: false, reason: 'SSRF_INVALID_URL' }; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return { ok: false, reason: 'SSRF_UNSUPPORTED_PROTOCOL' };
  if (parsed.username || parsed.password) return { ok: false, reason: 'SSRF_CREDENTIALS_IN_URL' };
  if (isBlockedSsrfHost(parsed.hostname)) return { ok: false, reason: 'SSRF_BLOCKED_HOST' };
  return { ok: true };
}

/**
 * DNS-rebinding guard: a public hostname can resolve to a private/loopback/
 * link-local address. The text-only assertFetchableUrl() cannot see that, so
 * resolve the host and reject if ANY resolved address is non-public. IP literals
 * are already covered by the text check. Fails closed on DNS error.
 * `lookup` is injectable so tests can stub resolution without real sockets.
 */
async function assertPublicResolvedUrl(url, lookup) {
  const textCheck = assertFetchableUrl(url);
  if (!textCheck.ok) return textCheck;
  const hostname = new URL(String(url)).hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(hostname)) return { ok: true };
  let records;
  try {
    records = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    return { ok: false, reason: 'SSRF_DNS_FAILED' };
  }
  if (!Array.isArray(records) || records.length === 0) return { ok: false, reason: 'SSRF_DNS_FAILED' };
  for (const record of records) {
    if (isBlockedSsrfHost(record.address)) return { ok: false, reason: 'SSRF_BLOCKED_HOST' };
  }
  return { ok: true };
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const RETRYABLE_TRANSPORT_CODES = new Set(['EAI_AGAIN','ECONNRESET','ECONNREFUSED','ENETDOWN','ENETUNREACH','EHOSTUNREACH','ETIMEDOUT','UND_ERR_CONNECT_TIMEOUT','UND_ERR_HEADERS_TIMEOUT','UND_ERR_SOCKET']);
function safeTransportDetails(error, url, timedOut = false) {
  let code=null;const queue=[error];
  for(let visited=0;queue.length&&visited<12;visited++){const current=queue.shift();if(!current)continue;const candidate=String(current.code||'').toUpperCase();if(/^[A-Z][A-Z0-9_]{1,63}$/.test(candidate)){code=candidate;break;}if(current.cause)queue.push(current.cause);if(Array.isArray(current.errors))queue.push(...current.errors);}
  let hostname='upstream';try{hostname=new URL(String(url)).hostname||hostname;}catch{}
  const transportCode=timedOut?'UPSTREAM_TIMEOUT':code||'UPSTREAM_TRANSPORT_ERROR';
  return {hostname,transportCode,retryable:timedOut||RETRYABLE_TRANSPORT_CODES.has(transportCode),message:`${timedOut?'Request timed out':'Upstream transport failed'} (${transportCode}) for host ${hostname}; retryable=${timedOut||RETRYABLE_TRANSPORT_CODES.has(transportCode)}`};
}
const DEFAULT_JITTER_MIN_MS = 250;
const DEFAULT_JITTER_MAX_MS = 750;

function normalizeRequestTimeout(timeoutMs) {
  const parsed = Number(timeoutMs);
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_REQUEST_TIMEOUT_MS;
  return Math.min(Math.floor(parsed), DEFAULT_REQUEST_TIMEOUT_MS);
}

function randomJitterMs(options = {}) {
  const minMs = Number.isFinite(options.minMs) ? Math.max(0, Math.floor(options.minMs)) : DEFAULT_JITTER_MIN_MS;
  const maxCandidate = Number.isFinite(options.maxMs) ? Math.max(0, Math.floor(options.maxMs)) : DEFAULT_JITTER_MAX_MS;
  const maxMs = Math.max(minMs, maxCandidate);
  const random = typeof options.random === 'function' ? options.random : Math.random;
  const sample = Math.min(1, Math.max(0, Number(random()) || 0));
  return Math.min(maxMs, Math.floor(minMs + sample * (maxMs - minMs + 1)));
}

async function crawlJitter(options = {}) {
  const baseMs = Number.isFinite(options.baseMs) ? Math.max(0, Math.floor(options.baseMs)) : 0;
  const delayMs = baseMs + randomJitterMs(options);
  const sleep = typeof options.sleep === 'function'
    ? options.sleep
    : (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  await sleep(delayMs);
  return delayMs;
}

function abortError() {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

// Bound work that does not honor AbortSignal. Undici can return response
// headers and then leave response.text() pending after the signal fires, which
// pins the first collectors for the life of the process.
function raceAbort(work, signal) {
  const promise = Promise.resolve(work);
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(abortError());
  let onAbort;
  const aborted = new Promise((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  });
}

function cancelResponseBody(response, reason) {
  const body = response && response.body;
  if (!body || typeof body.cancel !== 'function') return;
  Promise.resolve(body.cancel(reason)).catch(() => {});
}

async function readResponseText(response, signal) {
  if (!response || typeof response.text !== 'function') {
    throw new TypeError('Response text() is required');
  }
  const onAbort = () => cancelResponseBody(response, signal && signal.reason);
  if (signal) {
    if (signal.aborted) {
      onAbort();
      throw abortError();
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  try {
    return await raceAbort(response.text(), signal);
  } finally {
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  const parsedConcurrency = Number(concurrency);
  const limit = Number.isFinite(parsedConcurrency) && parsedConcurrency > 0
    ? Math.max(1, Math.floor(parsedConcurrency))
    : 1;
  const results = new Array(list.length);
  let nextIndex = 0;

  async function runWorker() {
    while (nextIndex < list.length) {
      const index = nextIndex++;
      try {
        results[index] = { status: 'fulfilled', value: await worker(list[index], index) };
      } catch (reason) {
        results[index] = { status: 'rejected', reason };
      }
    }
  }

  const workerCount = Math.min(list.length, limit);
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function fetchTextWithPolicy(url, options = {}) {
  const {
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    circuitBreaker = new ScraperCircuitBreaker(),
    ...requestOptions
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new TypeError('A fetch implementation is required');
  }
  if (circuitBreaker.isOpen()) {
    throw new ScraperResponseError('Scraper halted: circuit breaker is OPEN', {
      code: 'SCRAPER_CIRCUIT_OPEN',
      haltScraper: true
    });
  }
  const requestGeneration = circuitBreaker.failureVersion;

  const controller = new AbortController();
  const externalSignal = requestOptions.signal;
  delete requestOptions.signal;
  const forwardAbort = () => controller.abort(externalSignal.reason);
  if (externalSignal) {
    if (externalSignal.aborted) forwardAbort();
    else externalSignal.addEventListener('abort', forwardAbort, { once: true });
  }

  const requestCheck = assertFetchableUrl(url);
  if (!requestCheck.ok) {
    throw new ScraperResponseError(`${requestCheck.reason} for ${url}`, {
      code: requestCheck.reason,
      haltScraper: false,
      circuitRecorded: false
    });
  }

  const effectiveTimeoutMs = normalizeRequestTimeout(timeoutMs);
  const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs);

  try {
    if (options.autoThrottle !== false) {
      await autoThrottle(url, { minIntervalMs: options.minIntervalMs });
    }
    // Only the real transport (or a test that injects a DNS lookup) performs DNS
    // resolution + manual per-hop redirect validation. Mock fetchImpl tests keep
    // the original single-fetch path so no real sockets/DNS are touched.
    const validateDns = options.fetchImpl === undefined || typeof options.lookup === 'function';
    const lookup = options.lookup || dnsPromises.lookup;
    let response;
    if (validateDns) {
      let currentUrl = url;
      for (let hop = 0; ; hop++) {
        const hopCheck = await assertPublicResolvedUrl(currentUrl, lookup);
        if (!hopCheck.ok) {
          throw new ScraperResponseError(`${hopCheck.reason} for ${currentUrl}`, {
            code: hopCheck.reason,
            haltScraper: false,
            circuitRecorded: false
          });
        }
        const requestStart = Date.now();
        response = await raceAbort(
          fetchImpl(currentUrl, { ...requestOptions, redirect: 'manual', signal: controller.signal }),
          controller.signal
        );
        recordHostLatency(currentUrl, Date.now() - requestStart);
        const location = response.headers?.get?.('location');
        if (response.status >= 300 && response.status < 400 && location) {
          if (hop >= MAX_REDIRECTS) {
            cancelResponseBody(response, 'SSRF_TOO_MANY_REDIRECTS');
            throw new ScraperResponseError(`too many redirects for ${url}`, {
              code: 'SSRF_TOO_MANY_REDIRECTS',
              haltScraper: false,
              circuitRecorded: false
            });
          }
          cancelResponseBody(response, 'redirect');
          currentUrl = new URL(location, currentUrl).href;
          continue;
        }
        break;
      }
    } else {
      const requestStart = Date.now();
      response = await raceAbort(
        fetchImpl(url, { ...requestOptions, signal: controller.signal }),
        controller.signal
      );
      recordHostLatency(url, Date.now() - requestStart);
    }
    // Re-validate the final host before any body bytes are read.
    const finalCheck = assertFetchableUrl(response.url || url);
    if (!finalCheck.ok) {
      cancelResponseBody(response, finalCheck.reason);
      throw new ScraperResponseError(`${finalCheck.reason} after redirect for ${url} -> ${response.url || '(no final url)'}`, {
        code: finalCheck.reason,
        haltScraper: false,
        circuitRecorded: false
      });
    }
    const retryAfter = response.headers?.get?.('retry-after') ?? null;
    if (retryAfter) noteRetryAfter(url, retryAfter);
    const body = await readResponseText(response, controller.signal);
    const validation = circuitBreaker.validateResponse({
      status: response.status,
      body,
      headers: response.headers
    }, { requestGeneration });

    if (!validation.isValid) {
      throw new ScraperResponseError(`${validation.error} for ${url}`, {
        code: validation.code,
        status: response.status,
        haltScraper: validation.haltScraper,
        circuitRecorded: true
      });
    }
    return body;
  } catch (error) {
    if (error instanceof ScraperResponseError) throw error;

    const timedOut = controller.signal.aborted && !(externalSignal && externalSignal.aborted);
    const detail=safeTransportDetails(error,url,timedOut);
    const wrapped = new ScraperResponseError(
      detail.message,
      {
        code: timedOut ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_TRANSPORT_ERROR',
        haltScraper: false,
        circuitRecorded: true
      }
    );
    wrapped.transportCode=detail.transportCode;wrapped.hostname=detail.hostname;wrapped.retryable=detail.retryable;
    circuitBreaker.trip(wrapped.message);
    throw wrapped;
  } finally {
    clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', forwardAbort);
  }
}

async function fetchJsonWithPolicy(url, options = {}) {
  const text = await fetchTextWithPolicy(url, options);
  try {
    return JSON.parse(text);
  } catch (error) {
    const breaker = options.circuitBreaker;
    if (breaker) breaker.trip(`Invalid JSON payload: ${error.message}`);
    throw new ScraperResponseError(`Invalid JSON payload from ${url}: ${error.message}`, {
      code: 'UPSTREAM_INVALID_JSON',
      haltScraper: Boolean(breaker && breaker.isOpen()),
      circuitRecorded: Boolean(breaker)
    });
  }
}

module.exports = {
  assertFetchableUrl,
  DEFAULT_JITTER_MAX_MS,
  DEFAULT_JITTER_MIN_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  crawlJitter,
  fetchJsonWithPolicy,
  fetchTextWithPolicy,
  readResponseText,
  safeTransportDetails,
  mapWithConcurrency,
  normalizeRequestTimeout,
  randomJitterMs,
  autoThrottle,
  noteRetryAfter,
  recordHostLatency
};
