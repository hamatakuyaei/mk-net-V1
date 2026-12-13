import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
mkdirSync(resolve(root, 'data'), { recursive: true });

let stopping = false;
const children = new Set();

function start(command, args, name) {
  if (stopping) return;
  const child = spawn(command, args, {
    cwd: root,
    env: process.env,
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  children.add(child);
  for (const stream of [child.stdout, child.stderr]) {
    stream.on('data', (data) => {
      const line = `[${name}] ${data}`;
      process.stdout.write(line);
      appendFileSync(resolve(root, 'data/runtime.log'), line);
    });
  }
  child.on('error', (e) => console.error(`${name}: ${e.message}`));
  child.on('close', () => {
    children.delete(child);
    if (!stopping) setTimeout(() => start(command, args, name), 3000);
  });
}

start(process.execPath, [resolve(root, 'server-node/src/index.js')], 'mknet-node');

const tunnelConfig = process.env.TUNNEL_CONFIG || resolve(root, 'tools/tunnel.yml');
if (existsSync(tunnelConfig)) {
  const connector =
    process.env.CLOUDFLARED_PATH ||
    (process.platform === 'win32' && existsSync(resolve(root, 'tools/cloudflared.exe'))
      ? resolve(root, 'tools/cloudflared.exe')
      : 'cloudflared');
  start(connector, ['tunnel', '--config', tunnelConfig, 'run'], 'tunnel');
}

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    for (const child of children) child.kill();
    setTimeout(() => process.exit(0), 500);
  });
}
