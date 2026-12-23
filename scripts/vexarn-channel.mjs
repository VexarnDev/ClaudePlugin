#!/usr/bin/env node
// @ts-check
// The Vexarn channel for Claude Code (D-176): a stdio MCP server Claude Code spawns from the plugin's
// `mcpServers.vexarn-channel`. Node 20.3+, no dependencies, no build. Environment:
//   CLAUDE_PLUGIN_DATA               the plugin data directory, exported by Claude Code (credentials
//                                    from /vexarn:connect-notifications)
//   CLAUDE_PLUGIN_OPTION_SERVER_URL  the server_url option (named in the not-connected notice, D-177)
//   CLAUDE_PLUGIN_OPTION_CHANNEL     the channel option; anything but true keeps the server idle

import { runChannelServer } from '../lib/channel.mjs';

const controller = new AbortController();
const stop = () => controller.abort();
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.once('SIGHUP', stop);

await runChannelServer({
  input: process.stdin,
  output: process.stdout,
  env: process.env,
  log: (line) => process.stderr.write(`vexarn-channel: ${line}\n`),
  signal: controller.signal,
});
// Nothing should keep the process alive once Claude Code has closed stdin; exit after stdout drains.
process.stdout.write('', () => process.exit(0));
