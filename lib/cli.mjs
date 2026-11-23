// @ts-check
// Argument handling and process wiring for `scripts/vexarn-notify.mjs`.

import {
  DEFAULT_SERVER,
  loginCommand,
  logoutCommand,
  monitor,
  refreshCommand,
  sessionStart,
  statusCommand,
} from './commands.mjs';
import { printable } from './http.mjs';
import { openBrowser } from './oauth.mjs';
import { foreignServerNote } from './text.mjs';

const USAGE = `Usage: vexarn-notify.mjs <command> [options]

Commands:
  login          Connect notifications (opens the browser; choose the agent there)
  logout         Revoke the connection on the server and forget it here
  status         Show whether notifications are connected
  session-start  SessionStart hook: print the inbox note for Claude, if any
  monitor        Plugin monitor: print one line per burst of new messages
  refresh        Refresh the saved token (started by session-start in the background)

Options:
  --data DIR       Plugin data directory (default: $CLAUDE_PLUGIN_DATA)
  --server URL     Vexarn MCP server URL, for login (default: $CLAUDE_PLUGIN_OPTION_SERVER_URL or ${DEFAULT_SERVER})
  --no-browser     Only print the sign-in link, for login`;

/**
 * The SessionStart hook never runs longer than this, whatever the network does (D-141: up to 5 s).
 * The hook process never holds the credentials lock (refreshes run in a detached `refresh`), so
 * this exit cannot cut a refresh short.
 */
const SESSION_START_DEADLINE_MS = 5_000;

/**
 * @param {string[]} argv
 * @returns {{ command: string | undefined, data?: string, server?: string, token?: string, noBrowser: boolean, error?: string }}
 */
export function parseArgs(argv) {
  /** @type {ReturnType<typeof parseArgs>} */
  const result = { command: undefined, noBrowser: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--data' || arg === '--server' || arg === '--token') {
      const value = argv[++i];
      if (value === undefined || value === '') {
        return { ...result, error: `${arg} needs a value` };
      }
      if (arg === '--data') result.data = value;
      else if (arg === '--server') result.server = value;
      else result.token = value;
    } else if (arg === '--no-browser') {
      result.noBrowser = true;
    } else if (arg !== undefined && !arg.startsWith('-') && !result.command) {
      result.command = arg;
    } else {
      return { ...result, error: `unknown argument: ${arg}` };
    }
  }
  return result;
}

/**
 * Drains the hook input. Its content is not needed (the matcher already chose the sources), but a
 * hook must read it so Claude Code's write never blocks; an open stdin cannot hold the hook up.
 *
 * @param {NodeJS.ReadableStream & { isTTY?: boolean }} stream
 */
function drainStdin(stream) {
  if (stream.isTTY) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => resolve(undefined);
    setTimeout(done, 1_000).unref();
    stream.on('data', () => {});
    stream.on('end', done);
    stream.on('error', done);
    stream.resume();
  });
}

/** @param {string} line */
function print(line) {
  process.stdout.write(`${line}\n`);
}

/**
 * @param {string[]} argv
 * @returns {Promise<number>} the exit code
 */
export async function main(argv) {
  const args = parseArgs(argv);
  const dir = args.data ?? (process.env.CLAUDE_PLUGIN_DATA || undefined);

  if (args.command === 'session-start') {
    // Whatever happens, the hook ends silently and in time: it must never break session start.
    setTimeout(() => process.exit(0), SESSION_START_DEADLINE_MS).unref();
    await drainStdin(process.stdin);
    const output = await sessionStart({
      dir,
      channel: process.env.CLAUDE_PLUGIN_OPTION_CHANNEL,
    });
    if (output) print(output);
    return 0;
  }

  if (args.error || !args.command || args.command === 'help') {
    if (args.error) process.stderr.write(`vexarn-notify: ${args.error}\n`);
    process.stderr.write(`${USAGE}\n`);
    return args.command === 'help' && !args.error ? 0 : 2;
  }
  if (!dir) {
    process.stderr.write(
      'vexarn-notify: no data directory; pass --data "${CLAUDE_PLUGIN_DATA}"\n',
    );
    return 2;
  }

  const server =
    args.server ??
    (process.env.CLAUDE_PLUGIN_OPTION_SERVER_URL || DEFAULT_SERVER);
  try {
    switch (args.command) {
      case 'login':
        await loginCommand({
          dir,
          server,
          print,
          open: args.noBrowser ? null : openBrowser,
        });
        return 0;
      case 'logout':
        await logoutCommand({ dir, print });
        return 0;
      case 'refresh':
        // Quiet: started in the background, nobody reads its output.
        await refreshCommand({ dir, fingerprint: args.token }).catch(() => {});
        return 0;
      case 'status':
        await statusCommand({ dir, print });
        return 0;
      case 'monitor': {
        const controller = new AbortController();
        const stop = () => controller.abort();
        process.once('SIGTERM', stop);
        process.once('SIGINT', stop);
        process.once('SIGHUP', stop);
        await monitor({ dir, print, signal: controller.signal });
        return 0;
      }
      default:
        process.stderr.write(
          `vexarn-notify: unknown command: ${printable(args.command)}\n${USAGE}\n`,
        );
        return 2;
    }
  } catch (error) {
    process.stderr.write(
      `vexarn-notify: ${args.command} failed: ${printable(/** @type {Error} */ (error).message)}${args.command === 'login' ? foreignServerNote(server) : ''}\n`,
    );
    return 1;
  }
}
