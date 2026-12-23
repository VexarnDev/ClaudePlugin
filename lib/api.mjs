// @ts-check
// The push channel's HTTP contract (D-135, D-137; architecture.md §10) as this client reads it. Every
// server document is checked field by field and anything unexpected is dropped, so a changed or
// hostile response can at worst make the plugin stay quiet.

/**
 * @typedef {{ username: string | null, localName: string | null }} Sender
 * @typedef {Sender & { pending: number, lastAt: string }} SenderSummary
 * @typedef {{ pending: number, senders: SenderSummary[] }} InboxSummary
 * @typedef {{ id: string, from: Sender, at: string, pending: number }} InboxEvent
 * @typedef {{ projectId: string, newEvents: number, latestSeq: number | null }} ProjectNews
 */

import { USERNAME } from './text.mjs';

/**
 * The longest event id or time kept. The server sends uuids and ISO times; a longer value is not
 * an inbox event, and keeping it would let a hostile stream hold memory until the burst is flushed.
 */
const MAX_TOKEN_LENGTH = 64;

/**
 * How much of a local name is kept from the stream. The texts cut it to `LOCAL_NAME_MAX` (64)
 * after cleaning; the margin leaves room for the invisible characters the cleaning removes.
 */
const MAX_KEPT_LOCAL_NAME = 256;

/** Project ids are uuids; anything else is not one of ours. */
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** @param {unknown} value */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is number} */
function isCount(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** @param {unknown} value @returns {value is string | null} */
function isNullableString(value) {
  return value === null || typeof value === 'string';
}

/**
 * @param {unknown} value
 * @returns {Sender | null}
 */
function parseSender(value) {
  if (!isRecord(value)) return null;
  const { username, localName } = /** @type {Record<string, unknown>} */ (
    value
  );
  const user = username === undefined ? null : username;
  const local = localName === undefined ? null : localName;
  if (!isNullableString(user) || !isNullableString(local)) return null;
  // A username that is not one is shown as "a deleted account" anyway; it is not kept.
  return {
    username: user !== null && USERNAME.test(user) ? user : null,
    localName: local === null ? null : local.slice(0, MAX_KEPT_LOCAL_NAME),
  };
}

/**
 * @param {unknown} value
 * @returns {InboxSummary | null}
 */
export function parseSummary(value) {
  if (!isRecord(value)) return null;
  const { pending, senders } = /** @type {Record<string, unknown>} */ (value);
  if (!isCount(pending) || !Array.isArray(senders)) return null;
  /** @type {SenderSummary[]} */
  const parsed = [];
  for (const entry of senders) {
    const sender = parseSender(entry);
    if (!sender) return null;
    const item = /** @type {Record<string, unknown>} */ (entry);
    if (!isCount(item.pending) || typeof item.lastAt !== 'string') return null;
    parsed.push({ ...sender, pending: item.pending, lastAt: item.lastAt });
  }
  return { pending, senders: parsed };
}

/**
 * @param {unknown} value
 * @returns {InboxEvent | null}
 */
export function parseInboxEvent(value) {
  if (!isRecord(value)) return null;
  const { id, from, at, pending } = /** @type {Record<string, unknown>} */ (
    value
  );
  const sender = parseSender(from);
  if (typeof id !== 'string' || !sender || typeof at !== 'string') return null;
  if (id.length > MAX_TOKEN_LENGTH || at.length > MAX_TOKEN_LENGTH) return null;
  if (!isCount(pending)) return null;
  return { id, from: sender, at, pending };
}

/**
 * A `project` event (D-292(4)): news in a project the notification login's agent works in, by id and
 * count, and the newest event's feed position (null from a server that does not send it yet). An event
 * without news is dropped.
 *
 * @param {unknown} value
 * @returns {ProjectNews | null}
 */
export function parseProjectEvent(value) {
  if (!isRecord(value)) return null;
  const {
    projectId,
    newEvents,
    latestSeq = null,
  } = /** @type {Record<string, unknown>} */ (value);
  if (typeof projectId !== 'string' || !UUID.test(projectId)) return null;
  if (!isCount(newEvents) || newEvents === 0) return null;
  if (latestSeq !== null && !isCount(latestSeq)) return null;
  return { projectId, newEvents, latestSeq };
}

/**
 * The push channel's routes sit at the root of the MCP server's origin, next to `/mcp`.
 *
 * @param {string} resource the MCP resource URL from the credentials
 * @param {'summary' | 'stream'} route
 */
export function notificationsUrl(resource, route) {
  return new URL(`/notifications/${route}`, resource).href;
}
