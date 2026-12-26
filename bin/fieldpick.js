#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { runProxy, DEFAULT_MAX_CHARS } from '../src/proxy.js';

const USAGE = `fieldpick: put it in front of an MCP server so agents can ask for only the fields they need.

Usage:   fieldpick [options] -- <command that starts the MCP server>
Example: fieldpick -- npx -y @modelcontextprotocol/server-memory
Hosted:  fieldpick -- npx -y mcp-remote https://example.com/mcp

Options (before the --):
  --max-chars <n>   results larger than this come back as a shape and a handle (default ${DEFAULT_MAX_CHARS})
  --skip <tool>     leave this tool untouched (repeatable)
  --no-store        do not remember result shapes in ~/.fieldpick between sessions
  --version         print the version

Environment:
  FIELDPICK_LOG=<file>   log every tool call and exactly what the agent received
`;

const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const flags = sep === -1 ? [] : argv.slice(0, sep);
const cmd = sep === -1 ? argv : argv.slice(sep + 1);

const fail = (message) => {
  process.stderr.write(`fieldpick: ${message}\n\n${USAGE}`);
  process.exit(1);
};

// Only options before the "--" are ours: "fieldpick -- server -h" passes -h to the server.
const ours = sep === -1 ? argv.slice(0, 1) : flags;
if (ours.includes('--help') || ours.includes('-h')) {
  process.stderr.write(USAGE);
  process.exit(0);
}

if (flags.includes('--version') || (sep === -1 && argv[0] === '--version')) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  process.stdout.write(`${pkg.version}\n`);
  process.exit(0);
}

const options = { skip: new Set() };
for (let i = 0; i < flags.length; i++) {
  const flag = flags[i];
  if (flag === '--max-chars') {
    const n = Number(flags[++i]);
    if (!Number.isFinite(n) || n < 0) fail('--max-chars needs a number');
    options.maxChars = n;
  } else if (flag === '--skip') {
    if (!flags[++i]) fail('--skip needs a tool name');
    options.skip.add(flags[i]);
  } else if (flag === '--no-store') {
    options.noStore = true;
  } else {
    fail(`unknown option "${flag}"`);
  }
}
if (cmd.length === 0 || (sep === -1 && cmd[0].startsWith('-'))) fail('no server command given');

runProxy(cmd[0], cmd.slice(1), options);
