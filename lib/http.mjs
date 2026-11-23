// @ts-check
// Small fetch helpers shared by the commands.

/** Thrown for any failure the caller should report but not crash on. */
export class HttpError extends Error {
  /** @param {string} message */
  constructor(message) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * Hosts a plain `http:` URL may use (MCP authorization "Communication Security"; RFC 8252 7.3). Every
 * other endpoint must be `https:`.
 */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

/**
 * Whether a URL is on a loopback host, the only place plain `http:` is allowed.
 *
 * @param {URL} url
 */
export function isLoopback(url) {
  return LOOPBACK_HOSTS.has(url.hostname);
}

/**
 * The URL, parsed, when it is `https:`, or `http:` on a loopback host while `loopbackHttp` allows it;
 * throws otherwise. A server that is not itself on loopback must never get `loopbackHttp`: its
 * metadata could otherwise point the plugin's requests at services on the user's own machine.
 *
 * @param {unknown} value
 * @param {string} what what the URL is, for the error message
 * @param {{ loopbackHttp?: boolean }} [options]
 * @returns {URL}
 */
export function safeUrl(value, what, options = {}) {
  const { loopbackHttp = true } = options;
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new HttpError(`${what} is not a valid URL`);
  }
  const ok =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && loopbackHttp && isLoopback(url));
  if (!ok || url.username || url.password || url.hash) {
    throw new HttpError(
      loopbackHttp
        ? `${what} must be an https URL (http only on localhost)`
        : `${what} must be an https URL`,
    );
  }
  return url;
}

/**
 * Printable text from a server, for an error message: one line, no control characters, short.
 *
 * @param {unknown} value
 */
export function printable(value) {
  return String(value)
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

/**
 * @param {number} timeoutMs
 * @param {AbortSignal | undefined} signal
 */
export function timeoutSignal(timeoutMs, signal) {
  const timeout = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

/**
 * The most a JSON response may hold, in bytes after decompression. The documents read here (resource
 * and authorization server metadata, registration and token responses, the inbox summary) are a few
 * KiB; anything far past that is not a Vexarn answer, and reading it whole would let a hostile server
 * grow a background process's memory (a small gzip body inflates a thousandfold).
 */
export const MAX_JSON_BODY = 256 * 1024;

/**
 * Reads a response body as UTF-8 text, giving up once it passes `MAX_JSON_BODY` bytes: a declared
 * `content-length` over the limit is refused unread, and a longer stream is cancelled mid-way.
 *
 * @param {Response} response
 * @param {string} origin for the error message
 */
async function boundedText(response, origin) {
  const tooMuch = () => new HttpError(`${origin} sent too much data`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_JSON_BODY) {
    await response.body?.cancel().catch(() => {});
    throw tooMuch();
  }
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let size = 0;
  let text = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_JSON_BODY) {
        await reader.cancel().catch(() => {});
        throw tooMuch();
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/**
 * Fetches JSON. Redirects are refused: every URL here comes from metadata the client already
 * checked, and following one could hand a token or a code to another host.
 *
 * @param {string} url
 * @param {RequestInit & { timeoutMs?: number }} [init]
 * @returns {Promise<{ status: number, headers: Headers, body: unknown }>}
 */
export async function fetchJson(url, init = {}) {
  const { timeoutMs = 10_000, signal, ...rest } = init;
  const { origin } = new URL(url);
  let response;
  let text;
  try {
    response = await fetch(url, {
      ...rest,
      redirect: 'error',
      signal: timeoutSignal(timeoutMs, signal ?? undefined),
      headers: { accept: 'application/json', ...rest.headers },
    });
    // Inside the try: a timeout while the body is still arriving is the same failure as no answer.
    text = await boundedText(response, origin);
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(
      `could not reach ${origin}: ${printable(/** @type {Error} */ (error).message)}`,
    );
  }
  /** @type {unknown} */
  let body = null;
  if (text) {
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
  }
  return { status: response.status, headers: response.headers, body };
}

/**
 * An OAuth error code fit to show: the RFC 6749 codes are lowercase words joined by underscores.
 * Anything else a server sends is not repeated.
 *
 * @param {unknown} value
 * @returns {string | undefined}
 */
export function safeErrorCode(value) {
  return typeof value === 'string' && /^[a-z_]{1,64}$/.test(value)
    ? value
    : undefined;
}

/**
 * The OAuth `error` code of an error response (RFC 6749 5.2), when there is a well-formed one.
 *
 * @param {unknown} body
 * @returns {string | undefined}
 */
export function oauthErrorCode(body) {
  if (typeof body !== 'object' || body === null) return undefined;
  return safeErrorCode(/** @type {Record<string, unknown>} */ (body).error);
}
