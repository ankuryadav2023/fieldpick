// Starts the installed `fieldpick` command the way an MCP client would (through the system shell on
// Windows, where it is a .cmd launcher) and checks one picked result. Used by CI on every system.
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const fake = fileURLToPath(new URL('./fake-server.js', import.meta.url));
const win = process.platform === 'win32';
const child = spawn('fieldpick', ['--no-store', '--', 'node', win ? `"${fake}"` : fake], {
  stdio: ['pipe', 'pipe', 'inherit'],
  shell: win,
});
const timer = setTimeout(() => {
  console.error('smoke: no answer within 30s');
  child.kill();
  process.exit(1);
}, 30000);

let buf = '';
child.stdout.setEncoding('utf8').on('data', (chunk) => {
  buf += chunk;
  let nl;
  while ((nl = buf.indexOf('\n')) !== -1) {
    const msg = JSON.parse(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    if (msg.id !== 1) continue;
    clearTimeout(timer);
    const text = msg.result?.content?.[0]?.text;
    child.stdin.end();
    if (text === '{"total":40}') {
      console.log('smoke: ok');
      child.on('close', (code) => process.exit(code ?? 0));
    } else {
      console.error('smoke: unexpected answer', JSON.stringify(msg).slice(0, 300));
      process.exit(1);
    }
  }
});
// No tool list first, on purpose: the wrapper has to fetch it itself.
child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'list_tickets', arguments: { status: 'open', fields: ['total'] } } }) + '\n');
