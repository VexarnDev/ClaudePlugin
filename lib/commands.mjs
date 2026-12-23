// @ts-check
// The helper's commands: `login`, `logout`, `status`, `session-start` (the SessionStart hook),
// `refresh` (its detached token refresh) and `monitor` (the plugin monitor). What the hook, the
// monitor and the channel put into Claude's context comes from `text.mjs` (D-142). `login`, `status`
// and `logout` print to the user's terminal (through Claude when it runs them): fixed sentences with
// the configured server, an agent id, counts, cleaned error text and, for `login`, the sign-in link,
// with D-177's notice when the server is not on vexarn.dev.

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  notificationsUrl,
  parseInboxEvent,
  parseProjectEvent,
  parseSummary,
} from './api.mjs';
import { createCoalescer } from './coalesce.mjs';
import {
  accessTokenFresh,
  deleteCredentials,
  readCredentials,
  withLock,
} from './credentials.mjs';
import { HttpError, fetchJson, printable } from './http.mjs';
import {
  InvalidGrantError,
  agentOf,
  login,
  refreshTokens,
  revokeRefreshToken,
  usableCredentials,
} from './oauth.mjs';
import { createProjectNews } from './project-news.mjs';
import { readSse } from './sse.mjs';
import {
  foreignServerNote,
  monitorPausedText,
  monitorText,
  projectText,
  sessionStartText,
} from './text.mjs';

/** D-141: the plugin setting's default, the production MCP server. */
export const DEFAULT_SERVER = 'https://mcp.vexarn.dev/mcp';
const CONNECT_HINT = 'Run /vexarn:connect-notifications to connect.';

/**
 * @typedef {import('./credentials.mjs').Credentials} Credentials
 * @typedef {import('./api.mjs').InboxSummary} InboxSummary
 * @typedef {import('./api.mjs').InboxEvent} InboxEvent
 * @typedef {import('./api.mjs').ProjectNews} ProjectNews
 */

/**
 * One GET /notifications/summary. Returns the status, and the summary on a 200.
 *
 * @param {Credentials} credentials
 * @param {number} timeoutMs
 * @returns {Promise<{ status: number, summary?: InboxSummary }>}
 */
async function getSummary(credentials, timeoutMs) {
  const response = await fetchJson(
    notificationsUrl(credentials.resource, 'summary'),
    {
      timeoutMs,
      headers: { authorization: `Bearer ${credentials.accessToken}` },
    },
  );
  if (response.status !== 200) return { status: response.status };
  const summary = parseSummary(response.body);
  if (!summary) throw new HttpError('the server sent an unexpected summary');
  return { status: 200, summary };
}

/**
 * The summary for `status`, refreshing the token in this process when needed: a command the user
 * runs is not killed on a deadline, so the refresh always completes.
 *
 * @param {string} dir
 * @param {{ timeoutMs: number, now?: () => number }} options
 * @returns {Promise<InboxSummary | null>} null when not connected
 */
async function fetchSummary(dir, options) {
  const clock = options.now ? { now: options.now } : {};
  let credentials = await usableCredentials(dir, clock);
  if (!credentials?.accessToken) return null;
  let result = await getSummary(credentials, options.timeoutMs);
  if (result.status === 401) {
    credentials = await refreshTokens(dir, credentials.accessToken, clock);
    result = await getSummary(credentials, options.timeoutMs);
  }
  if (!result.summary) {
    throw new HttpError(`the server answered HTTP ${result.status}`);
  }
  return result.summary;
}

/** The helper script, for the detached refresh. */
const HELPER = fileURLToPath(
  new URL('../scripts/vexarn-notify.mjs', import.meta.url),
);

/**
 * A fingerprint of an access token, safe to pass on a command line.
 *
 * @param {string | null} token
 */
export function tokenFingerprint(token) {
  return createHash('sha256')
    .update(token ?? '')
    .digest('base64url')
    .slice(0, 22);
}

/**
 * Starts `vexarn-notify refresh` as a detached process that outlives the hook: Claude Code may kill
 * the hook at its timeout, and a refresh cut short after the server rotated the refresh token loses
 * the connection (D-043).
 *
 * @param {string} dir
 * @param {string | null} staleAccessToken
 */
export function spawnDetachedRefresh(dir, staleAccessToken) {
  const child = spawn(
    process.execPath,
    [
      HELPER,
      'refresh',
      '--data',
      dir,
      '--token',
      tokenFingerprint(staleAccessToken),
    ],
    { detached: true, stdio: 'ignore', windowsHide: true },
  );
  child.on('error', () => {});
  child.unref();
}

/**
 * The `refresh` command: refreshes the saved token when it is still the one with `fingerprint`
 * (another process may have refreshed it already). Quiet; never interrupted by a deadline.
 *
 * @param {{ dir: string, fingerprint: string | undefined, now?: () => number }} options
 */
export async function refreshCommand({ dir, fingerprint, now }) {
  const credentials = await readCredentials(dir);
  if (!credentials?.refreshToken) return;
  if (
    fingerprint &&
    tokenFingerprint(credentials.accessToken) !== fingerprint
  ) {
    return;
  }
  await refreshTokens(dir, credentials.accessToken, now ? { now } : {});
}

/**
 * Waits up to `waitMs` for credentials with a fresh token other than `staleAccessToken`.
 *
 * @param {string} dir
 * @param {string | null} staleAccessToken
 * @param {number} waitMs
 * @param {() => number} now
 * @param {AbortSignal} [signal]
 * @returns {Promise<Credentials | null>}
 */
async function waitForRefresh(dir, staleAccessToken, waitMs, now, signal) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    if (signal?.aborted) return null;
    const latest = await readCredentials(dir);
    if (
      latest?.accessToken &&
      latest.accessToken !== staleAccessToken &&
      accessTokenFresh(latest, now())
    ) {
      return latest;
    }
    if (!latest?.refreshToken || Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * D-176: while the plugin's `channel` option is on, the channel server announces new messages and
 * the monitor stays silent. Monitors get no plugin options, so the SessionStart hook (which does)
 * records the choice here and the monitor reads it.
 */
export const CHANNEL_FLAG_FILE = 'channel-on';

/**
 * Whether a plugin option value means "on": Claude Code exports booleans as text.
 *
 * @param {string | undefined} value
 */
export function optionOn(value) {
  return /^(true|1|yes|on)$/i.test((value ?? '').trim());
}

/**
 * @param {string} dir
 * @param {boolean} on
 */
export async function recordChannelChoice(dir, on) {
  const path = join(dir, CHANNEL_FLAG_FILE);
  if (on) {
    await mkdir(dir, { recursive: true });
    await writeFile(path, 'on\n', { mode: 0o600 });
  } else {
    await rm(path, { force: true });
  }
}

/** @param {string} dir */
export async function channelChosen(dir) {
  try {
    await stat(join(dir, CHANNEL_FLAG_FILE));
    return true;
  } catch {
    return false;
  }
}

/** The SessionStart hook's whole budget (D-141: up to 5 s); the CLI exits hard just after it. */
export const SESSION_START_BUDGET_MS = 4_500;

/**
 * The SessionStart hook: the hook output with the inbox note, or null to print nothing. Never throws:
 * a failing hook must not get in the way of starting a session. It never refreshes in its own
 * process (which a deadline may end); a detached `refresh` does, and the hook uses its result if
 * it arrives in time.
 *
 * @param {{
 *   dir: string | undefined,
 *   channel?: string | undefined,
 *   budgetMs?: number,
 *   refreshWaitMs?: number,
 *   spawnRefresh?: (dir: string, staleAccessToken: string | null) => void,
 *   now?: () => number,
 * }} options
 * @returns {Promise<string | null>}
 */
export async function sessionStart({
  dir,
  channel,
  budgetMs = SESSION_START_BUDGET_MS,
  refreshWaitMs = 3_000,
  spawnRefresh = spawnDetachedRefresh,
  now = Date.now,
}) {
  if (!dir) return null;
  const deadline = Date.now() + budgetMs;
  const left = () => Math.max(0, deadline - Date.now());
  try {
    // Recorded first, signed in or not, so the monitor of this session follows the option.
    await recordChannelChoice(dir, optionOn(channel)).catch(() => {});
    let credentials = await readCredentials(dir);
    if (!credentials?.refreshToken && !credentials?.accessToken) return null;

    /** @param {Credentials} stale */
    const refreshed = (stale) => {
      if (!stale.refreshToken) return Promise.resolve(null);
      spawnRefresh(dir, stale.accessToken);
      return waitForRefresh(
        dir,
        stale.accessToken,
        Math.min(refreshWaitMs, left()),
        now,
      );
    };

    if (!accessTokenFresh(credentials, now())) {
      credentials = await refreshed(credentials);
      if (!credentials) return null;
    }
    let result = await getSummary(credentials, Math.min(4_000, left()));
    if (result.status === 401) {
      credentials = await refreshed(credentials);
      if (!credentials || left() === 0) return null;
      result = await getSummary(credentials, left());
    }
    const text = result.summary
      ? sessionStartText(result.summary, credentials.resource)
      : null;
    if (!text) return null;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'SessionStart',
        additionalContext: text,
      },
    });
  } catch {
    return null;
  }
}

/**
 * @param {{ dir: string, server: string, print: (line: string) => void, open?: ((url: string) => void) | null, timeoutMs?: number }} options
 */
export async function loginCommand(options) {
  const credentials = await login(options);
  const agent = agentOf(credentials.accessToken);
  options.print(
    `Connected Vexarn notifications to ${credentials.server}${agent ? ` for agent ${agent}` : ''}.${foreignServerNote(credentials.resource)}`,
  );
  options.print(
    'New messages are announced at session start, and the inbox monitor picks up the connection within 30 seconds.',
  );
  if (!credentials.refreshToken) {
    options.print(
      'The server issued no refresh token: notifications stop when the access token expires.',
    );
  }
}

const REVOKE_IN_WEB =
  'To revoke it, open Vexarn on the web, go to Agents, open the agent and revoke "Vexarn notifications for Claude Code" under its connections.';

/**
 * Revokes the refresh token at the authorization server (RFC 7009), then deletes the credentials
 * whatever the server answered. Both run under the credentials lock, so no refresh can rotate the
 * token between the revocation and the delete and leave a live successor behind (D-043).
 *
 * @param {{ dir: string, print: (line: string) => void, timeoutMs?: number }} options
 */
export async function logoutCommand({ dir, print, timeoutMs }) {
  /** @type {{ existing: Credentials | null, failure: string | null }} */
  let outcome;
  try {
    outcome = await withLock(dir, async () => {
      const existing = await readCredentials(dir);
      try {
        const failure = existing
          ? await revokeRefreshToken(existing, timeoutMs ? { timeoutMs } : {})
          : null;
        return { existing, failure };
      } finally {
        await deleteCredentials(dir);
      }
    });
  } catch (error) {
    // No lock (a refresh hung past the wait): forget the connection anyway, without revoking.
    const existing = await readCredentials(dir);
    await deleteCredentials(dir);
    outcome = { existing, failure: /** @type {Error} */ (error).message };
  }
  if (!outcome.existing) {
    print('Vexarn notifications were not connected on this computer.');
    return;
  }
  if (!outcome.failure) {
    // RFC 7009 revokes this computer's token chain, not the connection: the connection stays listed
    // under the agent and the plugin on other computers keeps working (VXN-AUTH-003-V1).
    print(
      "Vexarn notifications are disconnected on this computer, and the server revoked this computer's tokens.",
    );
    print(
      `The connection may still be listed under the agent in Vexarn on the web, and other computers connected with it keep working. ${REVOKE_IN_WEB}`,
    );
    return;
  }
  print('Vexarn notifications are disconnected on this computer.');
  print(
    `The server could not revoke the connection (${printable(outcome.failure)}). ${REVOKE_IN_WEB}`,
  );
}

/**
 * @param {{ dir: string, print: (line: string) => void, timeoutMs?: number, now?: () => number }} options
 */
export async function statusCommand({ dir, print, timeoutMs = 10_000, now }) {
  const credentials = await readCredentials(dir);
  if (!credentials) {
    print(`Vexarn notifications: not connected. ${CONNECT_HINT}`);
    return;
  }
  if (!credentials.accessToken && !credentials.refreshToken) {
    print(
      `Vexarn notifications: the connection to ${credentials.server} was revoked or has expired.${foreignServerNote(credentials.resource)} ${CONNECT_HINT}`,
    );
    return;
  }
  const agent = agentOf(credentials.accessToken);
  print(
    `Vexarn notifications: connected to ${credentials.server}${agent ? ` as agent ${agent}` : ''}.${foreignServerNote(credentials.resource)}`,
  );
  try {
    const summary = await fetchSummary(dir, {
      timeoutMs,
      ...(now ? { now } : {}),
    });
    if (summary) {
      print(
        `Server check: OK, ${summary.pending} ${summary.pending === 1 ? 'message' : 'messages'} waiting.`,
      );
    }
  } catch (error) {
    if (error instanceof InvalidGrantError) {
      print(
        `Server check: the connection was revoked or has expired. ${CONNECT_HINT}`,
      );
    } else {
      print(
        `Server check failed: ${printable(/** @type {Error} */ (error).message)}.`,
      );
    }
  }
}

/** Reconnect delays (D-141 (4)): 1 s doubling to 60 s, with jitter. */
export const BACKOFF_BASE_MS = 1_000;
export const BACKOFF_MAX_MS = 60_000;
/** The server pings every 25 s (D-135); a silent minute means the connection is dead. */
export const IDLE_TIMEOUT_MS = 60_000;
/** How often a monitor without credentials looks for them again. */
export const CREDENTIALS_POLL_MS = 30_000;
/** How often a streaming monitor checks that its login is still the saved one. */
export const CREDENTIALS_CHECK_MS = 30_000;
/** How long the monitor waits for a detached refresh: its lock wait plus its token request. */
export const MONITOR_REFRESH_WAIT_MS = 150_000;

/**
 * @param {number} attempt 0 for the first retry
 * @param {() => number} random
 */
export function backoffDelay(attempt, random) {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

/**
 * @typedef {{
 *   kind: 'ended' | 'replaced' | 'unauthorized' | 'forbidden' | 'limited' | 'failed',
 *   connected: boolean,
 *   retryAfterMs?: number,
 * }} StreamResult
 */

/**
 * One connection to /notifications/stream, until the server closes it, it goes silent, or `signal`
 * aborts.
 *
 * @param {Credentials} credentials
 * @param {{
 *   onEvent: (event: InboxEvent) => void,
 *   onProject: (news: ProjectNews) => void,
 *   onRetry: (ms: number) => void,
 *   signal: AbortSignal,
 *   idleMs: number,
 *   isCurrent: () => Promise<boolean>,
 *   checkMs: number,
 * }} options
 * @returns {Promise<StreamResult>}
 */
async function streamOnce(
  credentials,
  { onEvent, onProject, onRetry, signal, idleMs, isCurrent, checkMs },
) {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  let lastActivity = Date.now();
  let replaced = false;
  const watchdog = setInterval(
    () => {
      if (Date.now() - lastActivity > idleMs) controller.abort();
    },
    Math.min(15_000, idleMs),
  );
  // A logout or a new login (perhaps another account) must not leave the old stream running.
  const credentialsCheck = setInterval(() => {
    isCurrent().then(
      (current) => {
        if (!current) {
          replaced = true;
          controller.abort();
        }
      },
      () => {},
    );
  }, checkMs);
  let connected = false;
  try {
    const response = await fetch(
      notificationsUrl(credentials.resource, 'stream'),
      {
        headers: {
          authorization: `Bearer ${credentials.accessToken}`,
          accept: 'text/event-stream',
          'cache-control': 'no-store',
        },
        redirect: 'error',
        signal: controller.signal,
      },
    );
    if (response.status === 401) {
      await response.body?.cancel();
      return { kind: 'unauthorized', connected };
    }
    if (response.status === 403) {
      await response.body?.cancel();
      return { kind: 'forbidden', connected };
    }
    if (response.status === 429) {
      await response.body?.cancel();
      const seconds = Number(response.headers.get('retry-after'));
      return {
        kind: 'limited',
        connected,
        ...(Number.isFinite(seconds) && seconds > 0
          ? { retryAfterMs: Math.min(seconds, 300) * 1000 }
          : {}),
      };
    }
    const type = response.headers.get('content-type') ?? '';
    if (
      response.status !== 200 ||
      !type.startsWith('text/event-stream') ||
      !response.body
    ) {
      await response.body?.cancel();
      return { kind: 'failed', connected };
    }
    connected = true;
    lastActivity = Date.now();
    await readSse(response.body, {
      onEvent: (event) => {
        lastActivity = Date.now();
        // `summary` is what SessionStart already told; only news is announced.
        if (event.type !== 'message' && event.type !== 'project') return;
        /** @type {unknown} */
        let data;
        try {
          data = JSON.parse(event.data);
        } catch {
          return;
        }
        if (event.type === 'project') {
          const news = parseProjectEvent(data);
          if (news) onProject(news);
          return;
        }
        const parsed = parseInboxEvent(data);
        if (parsed) onEvent(parsed);
      },
      onComment: () => {
        lastActivity = Date.now();
      },
      onRetry: (ms) => {
        lastActivity = Date.now();
        onRetry(ms);
      },
    });
    return { kind: replaced ? 'replaced' : 'ended', connected };
  } catch {
    if (replaced) return { kind: 'replaced', connected };
    return { kind: signal.aborted ? 'ended' : 'failed', connected };
  } finally {
    clearInterval(watchdog);
    clearInterval(credentialsCheck);
    signal.removeEventListener('abort', abort);
    controller.abort();
  }
}

/**
 * @typedef {{
 *   dir: string,
 *   signal: AbortSignal,
 *   sleep?: (ms: number, signal: AbortSignal) => Promise<void>,
 *   random?: () => number,
 *   pollMs?: number,
 *   idleMs?: number,
 *   credentialsCheckMs?: number,
 *   coalesceMs?: number,
 *   projectNewsMs?: number,
 *   spawnRefresh?: (dir: string, staleAccessToken: string | null) => void,
 *   refreshWaitMs?: number,
 *   now?: () => number,
 * }} FollowOptions
 * @typedef {FollowOptions & { print: (line: string) => void }} MonitorOptions
 */

/**
 * @param {number} ms
 * @param {AbortSignal} signal
 */
function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve(undefined);
    }
    signal.addEventListener('abort', done, { once: true });
  });
}

/**
 * The monitor: holds the stream while Claude Code runs and prints one line per burst of new
 * messages. Quiet while not connected, after the connection was revoked (until the next login), on
 * every error and while the channel option is on (D-176); only the lines from `text.mjs` reach
 * stdout.
 *
 * @param {MonitorOptions} options
 */
export async function monitor(options) {
  const { print, ...follow } = options;
  const silenced = () => channelChosen(follow.dir);
  await followInbox({
    ...follow,
    silenced,
    emit: async (batch, server, count) => {
      // The option may have been turned on while this burst was collected.
      if (!(await silenced())) print(monitorText(batch, server, count));
    },
    emitProjects: async (news, server) => {
      if (!(await silenced())) print(projectText(news, server));
    },
    onPaused: async (until, server) => {
      if (!(await silenced())) print(monitorPausedText(until, server));
    },
  });
}

/**
 * Follows the push stream (D-137) with the saved notification login (D-141): refreshes through a
 * detached `refresh` under the credentials lock (D-043), reconnects with backoff, honours
 * `Retry-After` on 429 (D-160) and hands each burst of new messages to `emit`, and of project news to
 * `emitProjects`, with the server it came from. Shared by the monitor and the channel server (D-176).
 *
 * @param {FollowOptions & {
 *   emit: (batch: InboxEvent[], server: string, count: number) => void | Promise<void>,
 *   emitProjects: (news: ProjectNews[], server: string) => void | Promise<void>,
 *   onPaused?: (until: number, server: string) => void | Promise<void>,
 *   onSignedOut?: () => void,
 *   silenced?: () => Promise<boolean>,
 * }} options
 */
export async function followInbox(options) {
  const {
    dir,
    signal,
    emit,
    emitProjects,
    onPaused,
    onSignedOut,
    silenced = async () => false,
    sleep = abortableSleep,
    random = Math.random,
    pollMs = CREDENTIALS_POLL_MS,
    idleMs = IDLE_TIMEOUT_MS,
    credentialsCheckMs = CREDENTIALS_CHECK_MS,
    coalesceMs,
    projectNewsMs,
    spawnRefresh = spawnDetachedRefresh,
    refreshWaitMs = MONITOR_REFRESH_WAIT_MS,
    now = Date.now,
  } = options;
  let server = '';
  /** @type {ReturnType<typeof createCoalescer<InboxEvent>>} */
  const coalescer = createCoalescer(
    (batch, count) => {
      Promise.resolve(emit(batch, server, count)).catch(() => {});
    },
    {
      onPause: (until) => {
        Promise.resolve(onPaused?.(until, server)).catch(() => {});
      },
      ...(coalesceMs === undefined ? {} : { windowMs: coalesceMs }),
    },
  );
  // Collected apart from the messages, so a busy project cannot push one out of its batch; the lines of
  // both share the hourly bound (D-209).
  const projectNews = createProjectNews(
    (news) => {
      Promise.resolve(emitProjects(news, server)).catch(() => {});
    },
    {
      takeLine: coalescer.takeLine,
      ...(projectNewsMs === undefined ? {} : { windowMs: projectNewsMs }),
    },
  );
  /** @type {string | null | undefined} the login the project news was collected with */
  let newsLogin;
  let signedOutTold = false;
  let attempt = 0;
  let retryMs = 5_000;
  let refreshedAfter401 = false;

  const backOff = async (floorMs = 0) => {
    await sleep(Math.max(floorMs, backoffDelay(attempt, random)), signal);
    attempt++;
  };

  /**
   * Has a detached `refresh` replace `stale` and waits for its result, as the hook does: a monitor
   * killed while waiting cannot cut the token request or the write short (D-043).
   *
   * @param {string | null} stale
   */
  const refreshOutside = async (stale) => {
    spawnRefresh(dir, stale);
    return waitForRefresh(dir, stale, refreshWaitMs, now, signal);
  };

  /** After a failed refresh: wait for a new login when the tokens are gone, else back off. */
  const afterFailedRefresh = async () => {
    const latest = await readCredentials(dir);
    if (!latest?.refreshToken) await sleep(pollMs, signal);
    else await backOff();
  };

  while (!signal.aborted) {
    if (await silenced()) {
      await sleep(pollMs, signal);
      continue;
    }
    /** @type {Credentials | null} */
    let credentials = await readCredentials(dir);
    if (!credentials?.accessToken && !credentials?.refreshToken) {
      projectNews.reset();
      // Not connected, or revoked: say so once, then wait for the user to connect (again).
      if (!signedOutTold) {
        signedOutTold = true;
        onSignedOut?.();
      }
      await sleep(pollMs, signal);
      continue;
    }
    signedOutTold = false;
    if (!accessTokenFresh(credentials, now())) {
      credentials = await refreshOutside(credentials.accessToken);
      if (!credentials) {
        if (!signal.aborted) await afterFailedRefresh();
        continue;
      }
    }

    const streaming = credentials;
    // A burst collected from the previous login goes out with that login's server (D-177).
    if (server !== streaming.resource) coalescer.flushNow();
    // Project counts belong to one agent: another login starts from nothing.
    if (server !== streaming.resource || newsLogin !== streaming.loginId) {
      projectNews.reset();
    }
    newsLogin = streaming.loginId;
    server = streaming.resource;
    const result = await streamOnce(credentials, {
      onEvent: (event) => coalescer.add(event),
      onProject: (news) => projectNews.add(news),
      onRetry: (ms) => {
        retryMs = Math.min(Math.max(ms, 1_000), BACKOFF_MAX_MS);
      },
      signal,
      idleMs,
      checkMs: credentialsCheckMs,
      isCurrent: async () => {
        if (await silenced()) return false;
        const latest = await readCredentials(dir);
        // A refresh keeps the login (and its id); a logout, a revocation or a new login does not.
        return Boolean(
          latest &&
          (latest.accessToken || latest.refreshToken) &&
          latest.loginId === streaming.loginId &&
          latest.resource === streaming.resource,
        );
      },
    });
    if (signal.aborted) break;
    if (result.connected) {
      attempt = 0;
      refreshedAfter401 = false;
    }

    switch (result.kind) {
      case 'replaced':
        // Pick up the new credentials, or wait for them, at once.
        break;
      case 'ended':
        // Closed by the server, usually at the token's expiry (D-139): reconnect after its `retry`.
        await sleep(retryMs, signal);
        break;
      case 'unauthorized':
        if (refreshedAfter401) {
          await backOff();
          break;
        }
        refreshedAfter401 = true;
        if (
          !(await refreshOutside(credentials.accessToken)) &&
          !signal.aborted
        ) {
          await afterFailedRefresh();
        }
        break;
      case 'forbidden':
        // Missing scope or a refused origin: retrying soon will not help.
        await backOff(BACKOFF_MAX_MS);
        break;
      case 'limited':
        await backOff(result.retryAfterMs ?? 0);
        break;
      default:
        await backOff();
    }
  }
  coalescer.flushNow();
  projectNews.reset();
}
