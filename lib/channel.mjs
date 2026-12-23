// @ts-check
// The Claude Code channel (D-176): a one-way stdio MCP server that announces new Vexarn messages and
// project news as `notifications/claude/channel` events. JSON-RPC 2.0, one message per line on stdin
// and stdout (MCP stdio transport); stdout carries only protocol messages, logs go to stderr.
// Channel contract: https://code.claude.com/docs/en/channels-reference

import { readFileSync } from 'node:fs';

import { followInbox, optionOn } from './commands.mjs';
import {
  CHANNEL_INSTRUCTIONS,
  channelConnectText,
  channelMeta,
  monitorPausedText,
  monitorText,
  projectMeta,
  projectText,
} from './text.mjs';

/**
 * D-176: Claude Code delivers channel events only on this revision or earlier, never on 2026-07-28.
 */
export const CHANNEL_PROTOCOL_VERSION = '2025-11-25';
/** Earlier revisions this server's few messages are valid in, answered as asked (MCP lifecycle). */
const SUPPORTED_VERSIONS = new Set([
  CHANNEL_PROTOCOL_VERSION,
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);
/** @param {string} path relative to this file @returns {unknown} */
function versionIn(path) {
  try {
    return JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
      .version;
  } catch {
    return undefined;
  }
}

// A release carries its version in plugin.json and has no package.json (the public mirror, D-244);
// in the monorepo plugin.json has no version and package.json does.
export const SERVER_INFO = {
  name: 'vexarn-channel',
  version: String(
    versionIn('../.claude-plugin/plugin.json') ??
      versionIn('../package.json') ??
      '0.0.0',
  ),
};

/** A line longer than this is not a message Claude Code sends us; it is dropped unparsed. */
const MAX_LINE = 1024 * 1024;

/**
 * @param {unknown} requested
 * @returns {string}
 */
export function negotiateVersion(requested) {
  return typeof requested === 'string' && SUPPORTED_VERSIONS.has(requested)
    ? requested
    : CHANNEL_PROTOCOL_VERSION;
}

/** @param {unknown} value @returns {value is Record<string, unknown>} */
function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * @typedef {{
 *   input: NodeJS.ReadableStream,
 *   output: NodeJS.WritableStream,
 *   env: Record<string, string | undefined>,
 *   log?: (line: string) => void,
 *   signal?: AbortSignal,
 *   follow?: typeof followInbox,
 *   followOptions?: Partial<import('./commands.mjs').FollowOptions>,
 * }} ChannelServerOptions
 */

/**
 * Serves the channel until stdin ends or `signal` aborts. With the `channel` option off
 * (`CLAUDE_PLUGIN_OPTION_CHANNEL`), or without a data directory, it answers the handshake and stays idle: no
 * credentials are read and no stream is opened.
 *
 * @param {ChannelServerOptions} options
 */
export async function runChannelServer({
  input,
  output,
  env,
  log = () => {},
  signal,
  follow = followInbox,
  followOptions = {},
}) {
  const dir = env.CLAUDE_PLUGIN_DATA || '';
  const enabled = optionOn(env.CLAUDE_PLUGIN_OPTION_CHANNEL);
  const configuredServer = env.CLAUDE_PLUGIN_OPTION_SERVER_URL || null;
  const controller = new AbortController();
  const stop = () => controller.abort();
  signal?.addEventListener('abort', stop, { once: true });
  /** @type {Promise<void> | null} */
  let following = null;

  /** @param {Record<string, unknown>} message */
  const send = (message) => {
    output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  /**
   * @param {string} content
   * @param {Record<string, string>} [meta]
   */
  const announce = (content, meta) => {
    send({
      method: 'notifications/claude/channel',
      params:
        meta && Object.keys(meta).length > 0 ? { content, meta } : { content },
    });
  };

  const startFollowing = () => {
    if (following) return;
    if (!enabled) {
      log('channel option is off; staying idle');
      return;
    }
    if (!dir) {
      log('no plugin data directory (CLAUDE_PLUGIN_DATA); staying idle');
      return;
    }
    following = follow({
      ...followOptions,
      dir,
      signal: controller.signal,
      emit: (batch, server, count) =>
        announce(monitorText(batch, server, count), channelMeta(batch)),
      emitProjects: (news, server) =>
        announce(projectText(news, server), projectMeta(news)),
      onPaused: (until, server) => announce(monitorPausedText(until, server)),
      onSignedOut: () => announce(channelConnectText(configuredServer)),
    }).catch((error) => {
      log(
        `following the inbox failed: ${/** @type {Error} */ (error).message}`,
      );
    });
  };

  /** @param {unknown} message */
  const handle = (message) => {
    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      send({ id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const { id, method } = message;
    // A response to nothing we asked, or a notification: nothing to answer.
    if (typeof method !== 'string') return;
    const isRequest = typeof id === 'string' || typeof id === 'number';
    if (!isRequest) {
      if (method === 'notifications/initialized') startFollowing();
      return;
    }
    if (method === 'initialize') {
      const params = isRecord(message.params) ? message.params : {};
      send({
        id,
        result: {
          protocolVersion: negotiateVersion(params.protocolVersion),
          capabilities: { experimental: { 'claude/channel': {} } },
          serverInfo: SERVER_INFO,
          instructions: CHANNEL_INSTRUCTIONS,
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ id, result: {} });
      return;
    }
    send({ id, error: { code: -32601, message: 'Method not found' } });
  };

  /** @param {string} line */
  const onLine = (line) => {
    if (line.trim() === '') return;
    /** @type {unknown} */
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    handle(message);
  };

  await new Promise((resolve) => {
    let buffer = '';
    let skipping = false;
    const finish = () => resolve(undefined);
    controller.signal.addEventListener('abort', finish, { once: true });
    input.setEncoding('utf8');
    input.on('data', (/** @type {string} */ chunk) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end === -1) break;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        if (skipping) skipping = false;
        else onLine(line);
      }
      if (buffer.length > MAX_LINE) {
        buffer = '';
        skipping = true;
      }
    });
    input.on('end', finish);
    input.on('error', finish);
  });
  controller.abort();
  signal?.removeEventListener('abort', stop);
  await following;
}
