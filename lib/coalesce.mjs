// @ts-check
// D-141 (4): a burst of new messages becomes one monitor line. The first event opens a window; every
// event that arrives within it joins, and when it closes the whole batch is flushed at once.
//
// Two bounds keep a hostile or runaway server from steering the session: a batch holds at most
// `MAX_BATCH` events (the line needs only the count, the last event and a few names), and at most
// `MAX_LINES_PER_HOUR` lines go out per hour. Past that the coalescer says once that it paused, keeps
// collecting, and flushes what came in as one line when the hour is over.

/** How long a burst window stays open. */
export const COALESCE_MS = 2_000;

/** The most events a batch keeps; the rest are counted, and the newest always replaces the last. */
export const MAX_BATCH = 200;

/**
 * The most lines per hour. Far above what a person reads; it only bounds a stream that never stops
 * (one line every two seconds would be 1800 an hour).
 */
export const MAX_LINES_PER_HOUR = 120;

const HOUR_MS = 60 * 60_000;

/**
 * @template T
 * @param {(batch: T[], count: number) => void} flush the kept events (oldest first, the newest last)
 * and how many arrived in all
 * @param {{
 *   windowMs?: number,
 *   maxBatch?: number,
 *   maxLines?: number,
 *   periodMs?: number,
 *   onPause?: (until: number) => void,
 *   now?: () => number,
 *   setTimer?: typeof setTimeout,
 *   clearTimer?: typeof clearTimeout,
 * }} [options]
 */
export function createCoalescer(flush, options = {}) {
  const {
    windowMs = COALESCE_MS,
    maxBatch = MAX_BATCH,
    maxLines = MAX_LINES_PER_HOUR,
    periodMs = HOUR_MS,
    onPause = () => {},
    now = () => Date.now(),
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = options;
  /** @type {T[]} */
  let batch = [];
  let count = 0;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  // A fixed period starts with its first line; `paused` makes the pause notice come once per period.
  let periodStart = -Infinity;
  let lines = 0;
  let paused = false;

  function send() {
    const items = batch;
    const total = count;
    batch = [];
    count = 0;
    if (total > 0) flush(items, total);
  }

  function takeLine() {
    const t = now();
    if (t - periodStart >= periodMs) {
      periodStart = t;
      lines = 0;
      paused = false;
    }
    if (lines >= maxLines) return false;
    lines++;
    return true;
  }

  function fire() {
    timer = null;
    if (count === 0) return;
    if (!takeLine()) {
      const until = periodStart + periodMs;
      if (!paused) {
        paused = true;
        onPause(until);
      }
      timer = setTimer(fire, Math.max(until - now(), 0));
      return;
    }
    send();
  }

  return {
    /** Spends one line of the hourly bound on a line of another kind; false when none is left. */
    takeLine,
    /** @param {T} item */
    add(item) {
      count++;
      if (batch.length < maxBatch) batch.push(item);
      else batch[maxBatch - 1] = item;
      timer ??= setTimer(fire, windowMs);
    },
    /** Flushes what is waiting now (shutdown, or a new login's server). */
    flushNow() {
      if (timer) clearTimer(timer);
      timer = null;
      send();
    },
  };
}
