// @ts-check
// An incremental `text/event-stream` parser following the WHATWG HTML "Server-sent events" parsing
// rules (https://html.spec.whatwg.org/multipage/server-sent-events.html#event-stream-interpretation):
// CR, LF and CRLF line ends (a CRLF may be split across chunks), a leading BOM, comment lines, the
// `event`, `data`, `id` and `retry` fields, and dispatch on a blank line only when data was set.
// The spec sets no size limit; ours caps a line and an event's data so a hostile server cannot
// grow the monitor's memory without bound.

/**
 * The longest line, and the most data in one event, in UTF-16 code units. Inbox events are a few
 * hundred bytes (architecture.md §10); a stream past this is not ours to read.
 */
export const MAX_SSE_LINE = 64 * 1024;

/**
 * The most a stream may deliver per `STREAM_BUDGET_MS`, in bytes after decompression. The server
 * sends a ping every 25 s and an event of a few hundred bytes per message; a stream past this is
 * flooding the monitor, which keeps every event of a burst until the line goes out.
 */
export const STREAM_BUDGET_BYTES = 1024 * 1024;
export const STREAM_BUDGET_MS = 10_000;

/**
 * Reads between yields to the event loop. Chunks already queued resolve `read()` as microtasks, so
 * without a yield a stream of tiny chunks keeps timers (the idle watchdog, the credentials check)
 * and signal handlers waiting for as long as it lasts.
 */
const READS_PER_YIELD = 256;

/** The stream broke a size limit; the caller drops the connection as on a network error. */
export class SseLimitError extends Error {
  constructor(
    message = `an event stream line or event is too long (over ${MAX_SSE_LINE} characters)`,
  ) {
    super(message);
    this.name = 'SseLimitError';
  }
}

/**
 * @typedef {{ type: string, data: string, lastEventId: string }} SseEvent
 * @typedef {{
 *   onEvent: (event: SseEvent) => void,
 *   onRetry?: (ms: number) => void,
 *   onComment?: (text: string) => void,
 * }} SseHandlers
 */

/**
 * @param {SseHandlers} handlers
 */
export function createSseParser(handlers) {
  // The unfinished line, as the pieces it arrived in: only new text is scanned for a line end and
  // the pieces are joined once per line, so a line dribbled in tiny chunks costs linear time.
  /** @type {string[]} */
  let pending = [];
  let pendingLength = 0;
  let started = false;
  // A chunk ended in CR: a LF at the start of the next one belongs to the same line end.
  let pendingCr = false;
  let eventType = '';
  let data = '';
  let hasData = false;
  let lastEventId = '';

  function dispatch() {
    if (hasData) {
      handlers.onEvent({
        type: eventType || 'message',
        data: data.endsWith('\n') ? data.slice(0, -1) : data,
        lastEventId,
      });
    }
    eventType = '';
    data = '';
    hasData = false;
  }

  /** @param {string} line */
  function processLine(line) {
    if (line.length > MAX_SSE_LINE) throw new SseLimitError();
    if (line === '') {
      dispatch();
      return;
    }
    if (line.startsWith(':')) {
      handlers.onComment?.(line.slice(1).replace(/^ /, ''));
      return;
    }
    const colon = line.indexOf(':');
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    switch (field) {
      case 'event':
        eventType = value;
        break;
      case 'data':
        if (data.length + value.length + 1 > MAX_SSE_LINE) {
          throw new SseLimitError();
        }
        data += `${value}\n`;
        hasData = true;
        break;
      case 'id':
        if (!value.includes('\0')) lastEventId = value;
        break;
      case 'retry':
        if (/^\d+$/.test(value)) handlers.onRetry?.(Number(value));
        break;
      default:
        break;
    }
  }

  return {
    /** @param {string} chunk decoded text, in stream order */
    push(chunk) {
      let text = chunk;
      if (!started && text.length > 0) {
        started = true;
        if (text.startsWith('﻿')) text = text.slice(1);
      }
      // A decoder returns nothing for a chunk that ends inside a character: that is no line end.
      if (text.length === 0) return;
      if (pendingCr && text.startsWith('\n')) text = text.slice(1);
      pendingCr = false;
      let start = 0;
      for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (ch !== '\n' && ch !== '\r') continue;
        let line = text.slice(start, i);
        if (pending.length > 0) {
          pending.push(line);
          line = pending.join('');
          pending = [];
          pendingLength = 0;
        }
        processLine(line);
        if (ch === '\r') {
          if (i + 1 === text.length) {
            pendingCr = true;
          } else if (text[i + 1] === '\n') {
            i++;
          }
        }
        start = i + 1;
      }
      if (start < text.length) {
        const rest = text.slice(start);
        pendingLength += rest.length;
        if (pendingLength > MAX_SSE_LINE) throw new SseLimitError();
        pending.push(rest);
      }
    },
    /** The stream ended: an unterminated event is discarded, as the spec says. */
    end() {
      pending = [];
      pendingLength = 0;
      eventType = '';
      data = '';
      hasData = false;
    },
  };
}

/**
 * Reads a fetch response body through the parser until the body ends or errors. A stream over a
 * size limit (a line, an event, or the byte budget per interval) rejects with `SseLimitError` and
 * the body is cancelled.
 *
 * @param {ReadableStream<Uint8Array>} body
 * @param {SseHandlers} handlers
 * @param {{ budgetBytes?: number, budgetMs?: number, now?: () => number }} [options]
 */
export async function readSse(body, handlers, options = {}) {
  const {
    budgetBytes = STREAM_BUDGET_BYTES,
    budgetMs = STREAM_BUDGET_MS,
    now = () => Date.now(),
  } = options;
  const parser = createSseParser(handlers);
  const decoder = new TextDecoder('utf-8');
  const reader = body.getReader();
  let intervalStart = now();
  let received = 0;
  let reads = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (++reads % READS_PER_YIELD === 0) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      const t = now();
      if (t - intervalStart >= budgetMs) {
        intervalStart = t;
        received = 0;
      }
      received += value.byteLength;
      if (received > budgetBytes) {
        throw new SseLimitError(
          `the event stream sent more than ${budgetBytes} bytes in ${budgetMs} ms`,
        );
      }
      parser.push(decoder.decode(value, { stream: true }));
    }
    parser.push(decoder.decode());
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally {
    parser.end();
    reader.releaseLock();
  }
}
