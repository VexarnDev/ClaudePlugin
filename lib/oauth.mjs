// @ts-check
// The plugin's own OAuth client for the notifications scope (D-141): OAuth 2.1 for native apps
// (RFC 8252) as the MCP authorization spec describes it — protected resource metadata (RFC 9728),
// authorization server metadata (RFC 8414), dynamic registration (RFC 7591), authorization code with
// PKCE S256 (RFC 7636), a loopback redirect on 127.0.0.1 with any port (RFC 8252 7.3, 8.3), the
// `resource` parameter (RFC 8707), the `iss` check against mix-up (RFC 9207), and token revocation
// on logout (RFC 7009).

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { win32 } from 'node:path';

import {
  accessTokenFresh,
  readCredentials,
  withLock,
  writeCredentials,
} from './credentials.mjs';
import {
  HttpError,
  fetchJson,
  isLoopback,
  oauthErrorCode,
  safeErrorCode,
  safeUrl,
} from './http.mjs';
import { loginLinkText } from './text.mjs';

/** D-136: only inbox metadata, plus a refresh token so the monitor outlives the access token. */
export const NOTIFICATIONS_SCOPES = 'notifications offline_access';
/** Shown on the consent screen and in the web's agent connections (architecture.md §10). */
export const CLIENT_NAME = 'Vexarn notifications for Claude Code';
/** Registered without a port: the authorization server accepts any loopback port (RFC 8252 7.3). */
export const REGISTERED_REDIRECT_URI = 'http://127.0.0.1/callback';
const CALLBACK_PATH = '/callback';
export const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** The refresh token is no longer good: the user has to connect again. */
export class InvalidGrantError extends Error {
  constructor() {
    super('the connection was revoked or has expired');
    this.name = 'InvalidGrantError';
  }
}

/**
 * The longest issuer or endpoint URL taken from a server. The own server's are under 60 characters
 * (`<API_URL>/api/auth/oauth2/authorize`); the authorization endpoint is printed for Claude and opened
 * in the browser, so a server must not be able to fill it with text of its own.
 */
export const MAX_ENDPOINT_LENGTH = 512;

/**
 * A client id as an authorization server issues it (Better Auth: 32 letters). It goes into the
 * printed sign-in link, so nothing but URL-safe characters is accepted.
 */
const CLIENT_ID = /^[A-Za-z0-9._~-]{1,128}$/;

/**
 * The authorization endpoint's path, which the printed sign-in link carries as the server wrote it.
 * The own server's is `/api/auth/oauth2/authorize` (under its API base path); a short path of
 * URL-safe characters leaves a server no room for a message of its own, nor for shell or quote
 * characters in a line Claude reads (VXN-PLUG-004).
 */
const AUTHORIZE_PATH = /^\/[A-Za-z0-9._~/-]*$/;
const MAX_AUTHORIZE_PATH = 64;

/**
 * An endpoint from authorization server metadata, checked: https (http only when the configured
 * server is itself on loopback), short, and on the issuer's origin. The own server publishes every
 * endpoint under its issuer; one elsewhere would let the server send the plugin's POSTs (with a code,
 * a token or a client id) to any host, a service on the user's own loopback among them.
 *
 * @param {unknown} value
 * @param {string} what
 * @param {{ loopbackHttp: boolean, origin: string }} rules
 * @returns {URL}
 */
function checkedEndpoint(value, what, { loopbackHttp, origin }) {
  const url = safeUrl(value, what, { loopbackHttp });
  if (url.href.length > MAX_ENDPOINT_LENGTH) {
    throw new HttpError(`${what} is too long`);
  }
  if (url.origin !== origin) {
    throw new HttpError(`${what} is not on the authorization server's origin`);
  }
  return url;
}

/**
 * The rules the endpoints of saved credentials must meet, re-derived from the saved resource and
 * issuer: the file is only checked for shape when it is read, so its endpoints are checked again
 * before anything is sent to them.
 *
 * @param {import('./credentials.mjs').Credentials} credentials
 */
function savedRules(credentials) {
  const loopbackHttp = isLoopback(
    safeUrl(credentials.resource, 'the saved server URL'),
  );
  const issuer = safeUrl(credentials.issuer, 'the saved authorization server', {
    loopbackHttp,
  });
  return { loopbackHttp, origin: issuer.origin };
}

/** @param {Buffer} bytes */
function base64url(bytes) {
  return bytes.toString('base64url');
}

/** RFC 7636 4.1–4.2: a 43-character verifier and its S256 challenge. */
export function createPkce() {
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  return { verifier, challenge };
}

/** @param {unknown} value */
function record(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? /** @type {Record<string, unknown>} */ (value)
    : null;
}

/**
 * @typedef {{
 *   resource: string,
 *   issuer: string,
 *   authorizationEndpoint: string,
 *   tokenEndpoint: string,
 *   registrationEndpoint: string | null,
 *   revocationEndpoint: string | null,
 *   issParameterSupported: boolean,
 * }} Discovery
 */

/**
 * Finds the authorization server of the MCP resource at `server`.
 *
 * @param {string} server the MCP endpoint URL
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<Discovery>}
 */
export async function discover(server, options = {}) {
  const { timeoutMs = 10_000 } = options;
  const resourceUrl = safeUrl(server, 'the server URL');
  // Plain http is for a server on this machine (development); a remote server gets https only, on
  // every step, so its metadata cannot point the plugin at the user's own loopback services.
  const loopbackHttp = isLoopback(resourceUrl);
  // RFC 9728 3.1: the well-known path, then the resource's path.
  const path = resourceUrl.pathname === '/' ? '' : resourceUrl.pathname;
  const prmUrl = `${resourceUrl.origin}/.well-known/oauth-protected-resource${path}`;
  const prm = await fetchJson(prmUrl, { timeoutMs });
  const prmBody = record(prm.body);
  if (prm.status !== 200 || !prmBody) {
    throw new HttpError(
      `${resourceUrl.origin} did not describe a Vexarn server (HTTP ${prm.status})`,
    );
  }
  // RFC 9728 3.3: the document must name the resource it was fetched for.
  if (
    typeof prmBody.resource !== 'string' ||
    safeUrl(prmBody.resource, 'the resource', { loopbackHttp }).href !==
      resourceUrl.href
  ) {
    throw new HttpError('the server described a different resource');
  }
  const servers = prmBody.authorization_servers;
  const issuer =
    Array.isArray(servers) && typeof servers[0] === 'string' ? servers[0] : '';
  const issuerUrl = safeUrl(issuer, 'the authorization server', {
    loopbackHttp,
  });
  if (issuerUrl.href.length > MAX_ENDPOINT_LENGTH) {
    throw new HttpError('the authorization server URL is too long');
  }

  // RFC 8414 3.1 and OIDC Discovery, in the order the MCP authorization spec tries them.
  const issuerPath =
    issuerUrl.pathname === '/' ? '' : issuerUrl.pathname.replace(/\/$/, '');
  const candidates = issuerPath
    ? [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server${issuerPath}`,
        `${issuerUrl.origin}/.well-known/openid-configuration${issuerPath}`,
        `${issuerUrl.origin}${issuerPath}/.well-known/openid-configuration`,
      ]
    : [
        `${issuerUrl.origin}/.well-known/oauth-authorization-server`,
        `${issuerUrl.origin}/.well-known/openid-configuration`,
      ];
  /** @type {Record<string, unknown> | null} */
  let metadata = null;
  for (const url of candidates) {
    const response = await fetchJson(url, { timeoutMs });
    metadata = response.status === 200 ? record(response.body) : null;
    if (metadata) break;
  }
  if (!metadata) {
    throw new HttpError('the authorization server published no metadata');
  }
  // RFC 8414 3.3: the metadata must be for the issuer it was looked up for.
  if (metadata.issuer !== issuer) {
    throw new HttpError(
      'the authorization server metadata names another issuer',
    );
  }
  const methods = metadata.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes('S256')) {
    throw new HttpError('the authorization server does not support PKCE S256');
  }
  const rules = { loopbackHttp, origin: issuerUrl.origin };
  const authorizationEndpoint = checkedEndpoint(
    metadata.authorization_endpoint,
    'the authorization endpoint',
    rules,
  );
  // The sign-in link is printed for Claude: the plugin adds every parameter itself, so a query the
  // server put there could only carry text of the server's own.
  if (authorizationEndpoint.search) {
    throw new HttpError('the authorization endpoint must not have a query');
  }
  if (authorizationEndpoint.pathname.length > MAX_AUTHORIZE_PATH) {
    throw new HttpError('the authorization endpoint path is too long');
  }
  if (!AUTHORIZE_PATH.test(authorizationEndpoint.pathname)) {
    throw new HttpError(
      'the authorization endpoint path has characters a sign-in link does not need',
    );
  }
  return {
    resource: resourceUrl.href,
    issuer,
    authorizationEndpoint: authorizationEndpoint.href,
    tokenEndpoint: checkedEndpoint(
      metadata.token_endpoint,
      'the token endpoint',
      rules,
    ).href,
    registrationEndpoint:
      typeof metadata.registration_endpoint === 'string'
        ? checkedEndpoint(
            metadata.registration_endpoint,
            'the registration endpoint',
            rules,
          ).href
        : null,
    revocationEndpoint:
      typeof metadata.revocation_endpoint === 'string'
        ? checkedEndpoint(
            metadata.revocation_endpoint,
            'the revocation endpoint',
            rules,
          ).href
        : null,
    issParameterSupported:
      metadata.authorization_response_iss_parameter_supported === true,
  };
}

/**
 * RFC 7591 registration of a public native client.
 *
 * @param {Discovery} discovery
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string>} the client id
 */
export async function registerClient(discovery, options = {}) {
  if (!discovery.registrationEndpoint) {
    throw new HttpError('the authorization server does not allow registration');
  }
  const response = await fetchJson(discovery.registrationEndpoint, {
    method: 'POST',
    timeoutMs: options.timeoutMs ?? 10_000,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: CLIENT_NAME,
      redirect_uris: [REGISTERED_REDIRECT_URI],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
      application_type: 'native',
      scope: NOTIFICATIONS_SCOPES,
    }),
  });
  const body = record(response.body);
  if (
    (response.status !== 201 && response.status !== 200) ||
    typeof body?.client_id !== 'string'
  ) {
    const code = oauthErrorCode(response.body);
    throw new HttpError(
      `registration was refused (HTTP ${response.status}${code ? `, ${code}` : ''})`,
    );
  }
  if (!CLIENT_ID.test(body.client_id)) {
    throw new HttpError(
      'the authorization server issued a malformed client id',
    );
  }
  return body.client_id;
}

/**
 * @typedef {{ accessToken: string, refreshToken: string | null, expiresAt: string | null }} TokenSet
 */

/**
 * A successful token response (RFC 6749 5.1), checked.
 *
 * @param {unknown} value
 * @param {number} now
 * @returns {TokenSet}
 */
export function parseTokenResponse(value, now) {
  const body = record(value);
  if (
    !body ||
    typeof body.access_token !== 'string' ||
    !body.access_token ||
    typeof body.token_type !== 'string' ||
    body.token_type.toLowerCase() !== 'bearer'
  ) {
    throw new HttpError('the token endpoint answered without a bearer token');
  }
  if (
    typeof body.scope === 'string' &&
    !body.scope.split(' ').includes('notifications')
  ) {
    throw new HttpError('the token was issued without the notifications scope');
  }
  const expiresIn =
    typeof body.expires_in === 'number' && body.expires_in > 0
      ? body.expires_in
      : null;
  return {
    accessToken: body.access_token,
    refreshToken:
      typeof body.refresh_token === 'string' && body.refresh_token
        ? body.refresh_token
        : null,
    expiresAt: expiresIn
      ? new Date(now + expiresIn * 1000).toISOString()
      : null,
  };
}

/**
 * How long a token request may take. Never cut short by a caller's signal: a rotated refresh token
 * the server has already issued but the client never saved is lost, and presenting the old one
 * again revokes every token of the client (D-043).
 */
export const TOKEN_TIMEOUT_MS = 60_000;

/**
 * @param {string} tokenEndpoint
 * @param {Record<string, string>} form
 */
function tokenRequest(tokenEndpoint, form) {
  return fetchJson(tokenEndpoint, {
    method: 'POST',
    timeoutMs: TOKEN_TIMEOUT_MS,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams(form).toString(),
  });
}

/**
 * Exchanges a fresh token pair for the stale one, once across every process of this plugin: under
 * the credentials lock it re-reads the file first, and when another process has already replaced
 * `staleAccessToken`, returns that instead of spending the refresh token again (D-043).
 *
 * @param {string} dir
 * @param {string | null} staleAccessToken the token that was refused or has expired
 * @param {{ now?: () => number }} [options]
 * @returns {Promise<import('./credentials.mjs').Credentials>}
 */
export async function refreshTokens(dir, staleAccessToken, options = {}) {
  const now = options.now ?? Date.now;
  return withLock(dir, async () => {
    const latest = await readCredentials(dir);
    if (!latest) throw new InvalidGrantError();
    if (
      latest.accessToken &&
      latest.accessToken !== staleAccessToken &&
      accessTokenFresh(latest, now())
    ) {
      return latest;
    }
    if (!latest.refreshToken) throw new InvalidGrantError();
    const tokenEndpoint = checkedEndpoint(
      latest.tokenEndpoint,
      'the saved token endpoint',
      savedRules(latest),
    ).href;
    const response = await tokenRequest(tokenEndpoint, {
      grant_type: 'refresh_token',
      refresh_token: latest.refreshToken,
      client_id: latest.clientId,
      resource: latest.resource,
    });
    if (response.status !== 200) {
      const code = oauthErrorCode(response.body);
      if (code === 'invalid_grant' || code === 'invalid_client') {
        // Revoked, expired, blocked (D-134) or replayed: stop using these tokens for good.
        await writeCredentials(dir, {
          ...latest,
          accessToken: null,
          refreshToken: null,
          expiresAt: null,
        });
        throw new InvalidGrantError();
      }
      throw new HttpError(
        `the token refresh failed (HTTP ${response.status}${code ? `, ${code}` : ''})`,
      );
    }
    const tokens = parseTokenResponse(response.body, now());
    const next = {
      ...latest,
      accessToken: tokens.accessToken,
      // A server that does not rotate keeps the old refresh token valid (OAuth 2.1 4.3.1).
      refreshToken: tokens.refreshToken ?? latest.refreshToken,
      expiresAt: tokens.expiresAt,
    };
    await writeCredentials(dir, next);
    return next;
  });
}

/** Logout waits this long for the server: it deletes the credentials whatever the answer. */
export const REVOCATION_TIMEOUT_MS = 10_000;

/**
 * RFC 7009 revocation of the saved refresh token by a public client (2.1: `client_id` in the body,
 * `token_type_hint=refresh_token`). Revoking the refresh token ends the grant's tokens (2.1), so a
 * copy of credentials.json is useless afterwards. Returns null when the server revoked it, or why
 * it did not.
 *
 * @param {import('./credentials.mjs').Credentials} credentials
 * @param {{ timeoutMs?: number }} [options]
 * @returns {Promise<string | null>}
 */
export async function revokeRefreshToken(credentials, options = {}) {
  if (!credentials.refreshToken) return null;
  if (!credentials.revocationEndpoint) {
    return 'the server does not offer token revocation';
  }
  try {
    const endpoint = checkedEndpoint(
      credentials.revocationEndpoint,
      'the saved revocation endpoint',
      savedRules(credentials),
    ).href;
    const response = await fetchJson(endpoint, {
      method: 'POST',
      timeoutMs: options.timeoutMs ?? REVOCATION_TIMEOUT_MS,
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: credentials.refreshToken,
        token_type_hint: 'refresh_token',
        client_id: credentials.clientId,
      }).toString(),
    });
    // RFC 7009 2.2: 200 also for a token that was already invalid.
    if (response.status === 200) return null;
    const code = oauthErrorCode(response.body);
    return `HTTP ${response.status}${code ? `, ${code}` : ''}`;
  } catch (error) {
    return /** @type {Error} */ (error).message;
  }
}

/**
 * Credentials with an access token that has not expired, refreshing first when it has. Null when
 * nothing is saved; throws `InvalidGrantError` when the connection is gone.
 *
 * @param {string} dir
 * @param {{ now?: () => number }} [options]
 */
export async function usableCredentials(dir, options = {}) {
  const now = options.now ?? Date.now;
  const credentials = await readCredentials(dir);
  if (!credentials) return null;
  if (!credentials.accessToken && !credentials.refreshToken) {
    throw new InvalidGrantError();
  }
  if (accessTokenFresh(credentials, now())) return credentials;
  return refreshTokens(dir, credentials.accessToken, options);
}

/**
 * How to open a URL in the default browser without a shell, so nothing in it is ever interpreted
 * (`rundll32 url.dll,FileProtocolHandler` is how Windows opens a URL without `cmd /c start`).
 *
 * The opener is named by absolute path where the platform has a fixed one: Windows looks for a bare
 * program name in the current directory before PATH, so a `rundll32.exe` dropped into the folder the
 * user works in (a cloned repository, an unpacked archive) would run instead. The working directory
 * is the opener's own folder for the same reason. `xdg-open` stays a PATH lookup: Linux never
 * searches the current directory for a bare name.
 *
 * @param {string} platform `process.platform`
 * @param {Record<string, string | undefined>} env
 * @param {string} url an http(s) URL
 * @returns {{ command: string, args: string[], cwd?: string }}
 */
export function browserCommand(platform, env, url) {
  if (platform === 'win32') {
    const system32 = win32.join(env.SystemRoot || 'C:\\Windows', 'System32');
    return {
      command: win32.join(system32, 'rundll32.exe'),
      args: ['url.dll,FileProtocolHandler', url],
      cwd: system32,
    };
  }
  if (platform === 'darwin') {
    return { command: '/usr/bin/open', args: [url], cwd: '/' };
  }
  return { command: 'xdg-open', args: [url] };
}

/**
 * Opens the URL in the default browser (see `browserCommand`).
 *
 * @param {string} url an http(s) URL
 */
export function openBrowser(url) {
  const { command, args, cwd } = browserCommand(
    process.platform,
    process.env,
    url,
  );
  try {
    const child = spawn(command, args, {
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
    });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The URL is printed too; a missing opener is not a failure.
  }
}

/**
 * @param {string} a
 * @param {string} b
 */
function sameSecret(a, b) {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * @typedef {{
 *   params: URLSearchParams,
 *   finish: (ok: boolean, text: string) => Promise<void>,
 * }} Callback
 */

/**
 * A one-shot HTTP server on 127.0.0.1 and a random port for the authorization response (RFC 8252
 * 7.3). A request without the expected `state` is answered 400 and ignored, so a stray local request
 * cannot end the login; the first one with it is handed over, and its browser tab waits for
 * `finish` to learn how the login ended.
 *
 * @param {{ state: string, timeoutMs: number }} options
 * @returns {Promise<{ redirectUri: string, callback: Promise<Callback>, close: () => void }>}
 */
export async function startLoopback({ state, timeoutMs }) {
  /** @type {(value: Callback) => void} */
  let resolve = () => {};
  /** @type {(error: Error) => void} */
  let reject = () => {};
  /** @type {Promise<Callback>} */
  const callback = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  let settled = false;
  let port = 0;

  const server = createServer((request, response) => {
    /** @param {number} status @param {string} text */
    const answer = (status, text) => {
      response.writeHead(status, {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      });
      response.end(`${text}\n`);
    };
    /** @type {URL} */
    let url;
    try {
      url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`);
    } catch {
      // A request line that is no URL at all (`//[…`): not ours, and its text must not reach an
      // uncaught error that `login` would print.
      answer(404, 'Not found.');
      return;
    }
    // DNS rebinding: only a request addressed to this exact host and port is ours.
    if (
      request.method !== 'GET' ||
      url.pathname !== CALLBACK_PATH ||
      request.headers.host !== `127.0.0.1:${port}`
    ) {
      answer(404, 'Not found.');
      return;
    }
    const received = url.searchParams.get('state') ?? '';
    if (settled || !sameSecret(received, state)) {
      answer(
        400,
        'This page does not belong to the Vexarn sign-in that is waiting. Return to Claude Code.',
      );
      return;
    }
    settled = true;
    clearTimeout(timer);
    resolve({
      params: url.searchParams,
      finish: (ok, text) =>
        new Promise((done) => {
          response.once('finish', () => done(undefined));
          response.once('close', () => done(undefined));
          answer(ok ? 200 : 400, text);
        }),
    });
  });

  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    reject(new Error('timed out waiting for the browser'));
  }, timeoutMs);

  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', () => res(undefined));
  });
  const address = server.address();
  port = typeof address === 'object' && address ? address.port : 0;

  return {
    redirectUri: `http://127.0.0.1:${port}${CALLBACK_PATH}`,
    callback,
    close: () => {
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
    },
  };
}

/**
 * @typedef {{
 *   dir: string,
 *   server: string,
 *   print: (line: string) => void,
 *   open?: ((url: string) => void) | null,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} LoginOptions
 */

/**
 * The whole sign-in: discovery, registration (reused when this computer already registered with the
 * same server), the browser step and the code exchange. Saves the credentials and returns them.
 *
 * @param {LoginOptions} options
 */
export async function login(options) {
  const {
    dir,
    server,
    print,
    open = null,
    timeoutMs = LOGIN_TIMEOUT_MS,
  } = options;
  const now = options.now ?? Date.now;
  const discovery = await discover(server);
  const existing = await readCredentials(dir);
  // A saved client id is reused only when it still looks like one the server issued: it goes into
  // the printed link, and a file written by an older plugin, or edited, was never checked.
  const clientId =
    existing &&
    existing.issuer === discovery.issuer &&
    existing.resource === discovery.resource &&
    CLIENT_ID.test(existing.clientId)
      ? existing.clientId
      : await registerClient(discovery);

  const state = base64url(randomBytes(32));
  const pkce = createPkce();
  const loopback = await startLoopback({ state, timeoutMs });
  try {
    const authorize = new URL(discovery.authorizationEndpoint);
    for (const [key, value] of Object.entries({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: loopback.redirectUri,
      scope: NOTIFICATIONS_SCOPES,
      state,
      code_challenge: pkce.challenge,
      code_challenge_method: 'S256',
      resource: discovery.resource,
    })) {
      authorize.searchParams.set(key, value);
    }
    print(loginLinkText(authorize.href, discovery.resource));
    print(authorize.href);
    print('Waiting for the browser (up to 5 minutes)...');
    open?.(authorize.href);

    const { params, finish } = await loopback.callback;
    try {
      const iss = params.get('iss');
      // RFC 9207 2.4: refuse a response from another issuer, or none when the server promised one.
      if (
        (iss !== null && iss !== discovery.issuer) ||
        (iss === null && discovery.issParameterSupported)
      ) {
        throw new HttpError(
          'the authorization response came from another issuer',
        );
      }
      const error = params.get('error');
      if (error !== null) {
        const code = safeErrorCode(error);
        throw new HttpError(
          code === 'access_denied'
            ? 'access was denied on the consent screen'
            : `the authorization server refused the request${code ? ` (${code})` : ''}`,
        );
      }
      const code = params.get('code');
      if (!code) throw new HttpError('the authorization response had no code');
      const response = await tokenRequest(discovery.tokenEndpoint, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: loopback.redirectUri,
        client_id: clientId,
        code_verifier: pkce.verifier,
        resource: discovery.resource,
      });
      if (response.status !== 200) {
        const errorCode = oauthErrorCode(response.body);
        throw new HttpError(
          `the code exchange failed (HTTP ${response.status}${errorCode ? `, ${errorCode}` : ''})`,
        );
      }
      const tokens = parseTokenResponse(response.body, now());
      /** @type {import('./credentials.mjs').Credentials} */
      const credentials = {
        server,
        resource: discovery.resource,
        issuer: discovery.issuer,
        tokenEndpoint: discovery.tokenEndpoint,
        revocationEndpoint: discovery.revocationEndpoint,
        clientId,
        ...tokens,
        // Survives refreshes, changes with every login: a running monitor notices a new login.
        loginId: base64url(randomBytes(16)),
      };
      await withLock(dir, () => writeCredentials(dir, credentials));
      await finish(
        true,
        'Vexarn notifications are connected. You can close this tab and return to Claude Code.',
      );
      return credentials;
    } catch (error) {
      await finish(
        false,
        `Vexarn notifications were not connected: ${/** @type {Error} */ (error).message}. Return to Claude Code.`,
      );
      throw error;
    }
  } finally {
    loopback.close();
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The agent claim of an access token, read without verifying it (only to show it in `status`).
 *
 * @param {string | null} accessToken
 * @returns {string | null}
 */
export function agentOf(accessToken) {
  const payload = accessToken?.split('.')[1];
  if (!payload) return null;
  try {
    const claims = record(
      JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')),
    );
    const agent = claims?.['https://vexarn.dev/agent'];
    // Agent ids are uuids; anything else in a token is not shown.
    return typeof agent === 'string' && UUID.test(agent) ? agent : null;
  } catch {
    return null;
  }
}
