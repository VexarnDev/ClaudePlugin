// @ts-check
// The notification credentials in the plugin's data directory (D-141): `credentials.json`, owner-only
// (0600, best effort on Windows where the user profile ACL protects it), written to a temporary file
// and renamed so a reader never sees half a file. `credentials.lock` serialises token refreshes
// across the hook, the monitor and the login command, because presenting a rotated refresh token
// twice revokes every token of the client (D-043).

import { randomBytes } from 'node:crypto';
import {
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  utimes,
  writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';

/**
 * @typedef {{
 *   server: string,
 *   resource: string,
 *   issuer: string,
 *   tokenEndpoint: string,
 *   revocationEndpoint?: string | null,
 *   clientId: string,
 *   accessToken: string | null,
 *   refreshToken: string | null,
 *   expiresAt: string | null,
 *   loginId?: string | null,
 * }} Credentials
 */

export const CREDENTIALS_FILE = 'credentials.json';
export const LOCK_FILE = 'credentials.lock';
/** A lock untouched for this long was left by a process that died mid-refresh. */
export const LOCK_STALE_MS = 30_000;
/** How often a holder touches its lock, well inside `LOCK_STALE_MS`. */
export const LOCK_HEARTBEAT_MS = 5_000;
/** The takeover lock is held for a check and an unlink; one this old belongs to a dead process. */
const TAKEOVER_STALE_MS = 10_000;
/** How long a waiter or a releasing holder waits for the takeover lock. */
const TAKEOVER_WAIT_MS = 15_000;

/** @param {string} dir */
export function credentialsPath(dir) {
  return join(dir, CREDENTIALS_FILE);
}

/** @param {unknown} value */
function isString(value) {
  return typeof value === 'string' && value.length > 0;
}

/** @param {unknown} value */
function isNullableString(value) {
  return value === null || isString(value);
}

/**
 * The saved credentials, or null when there are none or the file is not ours.
 *
 * @param {string} dir
 * @returns {Promise<Credentials | null>}
 */
export async function readCredentials(dir) {
  let text;
  try {
    text = await readFile(credentialsPath(dir), 'utf8');
  } catch {
    return null;
  }
  /** @type {unknown} */
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const c = /** @type {Record<string, unknown>} */ (value);
  if (
    !isString(c.server) ||
    !isString(c.resource) ||
    !isString(c.issuer) ||
    !isString(c.tokenEndpoint) ||
    !isString(c.clientId) ||
    !isNullableString(c.accessToken ?? null) ||
    !isNullableString(c.refreshToken ?? null) ||
    !isNullableString(c.expiresAt ?? null) ||
    !isNullableString(c.revocationEndpoint ?? null) ||
    !isNullableString(c.loginId ?? null)
  ) {
    return null;
  }
  return {
    server: /** @type {string} */ (c.server),
    resource: /** @type {string} */ (c.resource),
    issuer: /** @type {string} */ (c.issuer),
    tokenEndpoint: /** @type {string} */ (c.tokenEndpoint),
    revocationEndpoint: /** @type {string | null} */ (
      c.revocationEndpoint ?? null
    ),
    clientId: /** @type {string} */ (c.clientId),
    accessToken: /** @type {string | null} */ (c.accessToken ?? null),
    refreshToken: /** @type {string | null} */ (c.refreshToken ?? null),
    expiresAt: /** @type {string | null} */ (c.expiresAt ?? null),
    loginId: /** @type {string | null} */ (c.loginId ?? null),
  };
}

/**
 * @param {string} dir
 * @param {Credentials} credentials
 */
export async function writeCredentials(dir, credentials) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const target = credentialsPath(dir);
  const temporary = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(credentials, null, 2)}\n`, {
      mode: 0o600,
      flag: 'wx',
    });
    await renameWithRetry(temporary, target);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
}

/**
 * Windows refuses to replace a file another process has open for a moment (a concurrent reader).
 *
 * @param {string} from
 * @param {string} to
 */
async function renameWithRetry(from, to) {
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(from, to);
      return;
    } catch (error) {
      const code = /** @type {NodeJS.ErrnoException} */ (error).code;
      if ((code !== 'EPERM' && code !== 'EBUSY') || attempt >= 5) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
    }
  }
}

/** @param {string} dir */
export async function deleteCredentials(dir) {
  await rm(credentialsPath(dir), { force: true });
}

/**
 * Whether the credentials hold a usable access token at `now`, with a minute of margin so a token
 * does not expire on its way to the server.
 *
 * @param {Credentials} credentials
 * @param {number} now
 */
export function accessTokenFresh(credentials, now) {
  if (!credentials.accessToken) return false;
  if (!credentials.expiresAt) return true;
  const expires = Date.parse(credentials.expiresAt);
  return Number.isFinite(expires) && expires - 60_000 > now;
}

/** @param {unknown} error */
function errorCode(error) {
  return /** @type {NodeJS.ErrnoException} */ (error).code;
}

/** @param {number} ms */
function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The lock file's identity and content, or null when there is none.
 *
 * @param {string} path
 * @returns {Promise<{ ino: bigint, mtimeMs: number, content: string } | null>}
 */
async function inspectLock(path) {
  try {
    const [info, content] = await Promise.all([
      stat(path, { bigint: true }),
      readFile(path, 'utf8'),
    ]);
    return { ino: info.ino, mtimeMs: Number(info.mtimeMs), content };
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
}

/**
 * Runs `task` holding the takeover lock (`credentials.lock.takeover`), the only place the main
 * lock is ever removed: by a waiter replacing a stale lock, or by its holder releasing it. So a lock
 * checked under it cannot be swapped for a live one before the unlink. A takeover lock left by a
 * process that died inside it (it is held for milliseconds) is removed once it is `staleMs` old.
 * Returns undefined when the takeover lock could not be had within `waitMs`.
 *
 * @template T
 * @param {string} path the main lock's path
 * @param {() => Promise<T>} task
 * @param {{ staleMs: number, waitMs: number, pollMs: number }} options
 * @returns {Promise<T | undefined>}
 */
async function underTakeoverLock(path, task, { staleMs, waitMs, pollMs }) {
  const takeover = `${path}.takeover`;
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      await writeFile(takeover, String(process.pid), {
        flag: 'wx',
        mode: 0o600,
      });
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    const info = await stat(takeover).catch(() => null);
    if (info && Date.now() - info.mtimeMs > staleMs) {
      await rm(takeover, { force: true });
      continue;
    }
    if (Date.now() > deadline) return undefined;
    await pause(pollMs);
  }
  try {
    return await task();
  } finally {
    await rm(takeover, { force: true });
  }
}

/**
 * Runs `task` while holding `credentials.lock`, so token refreshes never overlap across processes.
 * The lock file is created with `wx` (one process wins) and holds a random nonce; the holder touches
 * it every `heartbeatMs`. A lock untouched for `staleMs` (its holder died) is removed under the
 * takeover lock, and only if it is still the very file judged stale (same inode, time and
 * content); a holder releases the lock under the takeover lock too, and only while it still holds
 * its own nonce. Waiting gives up after `waitMs`.
 *
 * @template T
 * @param {string} dir
 * @param {() => Promise<T>} task
 * @param {{ waitMs?: number, pollMs?: number, staleMs?: number, heartbeatMs?: number }} [options]
 * @returns {Promise<T>}
 */
export async function withLock(dir, task, options = {}) {
  const {
    waitMs = 90_000,
    pollMs = 100,
    staleMs = LOCK_STALE_MS,
    heartbeatMs = LOCK_HEARTBEAT_MS,
  } = options;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, LOCK_FILE);
  const nonce = randomBytes(16).toString('hex');
  const deadline = Date.now() + waitMs;
  const takeoverOptions = {
    staleMs: TAKEOVER_STALE_MS,
    waitMs: TAKEOVER_WAIT_MS,
    pollMs: Math.min(pollMs, 50),
  };
  for (;;) {
    try {
      await writeFile(path, nonce, { flag: 'wx', mode: 0o600 });
      break;
    } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    const seen = await inspectLock(path);
    if (!seen) continue;
    if (Date.now() - seen.mtimeMs > staleMs) {
      await underTakeoverLock(
        path,
        async () => {
          const now = await inspectLock(path);
          if (
            now &&
            now.ino === seen.ino &&
            now.mtimeMs === seen.mtimeMs &&
            now.content === seen.content
          ) {
            await rm(path, { force: true });
          }
        },
        takeoverOptions,
      );
      continue;
    }
    if (Date.now() > deadline) {
      throw new Error('timed out waiting for the credentials lock');
    }
    await pause(pollMs);
  }
  const heartbeat = setInterval(() => {
    const now = new Date();
    utimes(path, now, now).catch(() => {});
  }, heartbeatMs);
  heartbeat.unref();
  try {
    return await task();
  } finally {
    clearInterval(heartbeat);
    await underTakeoverLock(
      path,
      async () => {
        const now = await inspectLock(path);
        if (now?.content === nonce) await rm(path, { force: true });
      },
      takeoverOptions,
    );
  }
}
