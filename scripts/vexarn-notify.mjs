#!/usr/bin/env node
// @ts-check
// Vexarn notifications for Claude Code (D-141). Node 20.3+, no dependencies, no build.
//
//   vexarn-notify.mjs login   [--data DIR] [--server MCP_URL] [--no-browser]
//   vexarn-notify.mjs logout  [--data DIR]
//   vexarn-notify.mjs status  [--data DIR]
//   vexarn-notify.mjs session-start [--data DIR]   (the SessionStart hook; reads the hook JSON on stdin)
//   vexarn-notify.mjs monitor [--data DIR]          (the plugin monitor)
//   vexarn-notify.mjs refresh [--data DIR] [--token FINGERPRINT]  (detached, started by session-start)
//
// DIR defaults to $CLAUDE_PLUGIN_DATA and MCP_URL to $CLAUDE_PLUGIN_OPTION_SERVER_URL, which Claude
// Code exports to hooks; monitors and the Bash tool get neither, so they pass the flags.

import { main } from '../lib/cli.mjs';

// Windows looks for a bare program name in the current directory before PATH unless this is set;
// set it for this process and every child, so a program dropped into the folder the user works in
// is never started in place of a system one (the browser opener uses absolute paths as well).
process.env.NoDefaultCurrentDirectoryInExePath = '1';

process.exitCode = await main(process.argv.slice(2));
