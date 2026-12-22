import { spawn } from 'node:child_process';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const directory = process.env.BLINKUT_DATA_DIR ?? 'data';
await mkdir(directory, { recursive: true });
for (const key of ['BLINKUT_INVENTORY_TOKEN', 'BLINKUT_CHECKOUT_TOKEN', 'BLINKUT_WEBHOOK_SECRET']) {
  if (!process.env[key]) throw new Error('Set ' + key + ' before starting Blinkut');
}
const env = {
  ...process.env,
  BLINKUT_DB_PATH: join(directory, 'inventory.sqlite'),
  BLINKUT_CHECKOUT_DB_PATH: join(directory, 'checkout.sqlite'),
  BLINKUT_CATALOG_DB_PATH: join(directory, 'catalog.sqlite'),
  BLINKUT_USERS_DB_PATH: join(directory, 'users.sqlite'),
  BLINKUT_NOTIFICATIONS_DB_PATH: join(directory, 'notifications.sqlite')
};
const workers = new Set();
let stopping = false;

function shutdown(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of workers) child.kill();
}
for (const entry of ['server.js', 'checkout-server.js', 'catalog-server.js', 'publisher.js',
  'notifications.js', 'gateway.js']) {
  const child = spawn(process.execPath, [fileURLToPath(new URL(entry, import.meta.url))],
    { stdio: 'inherit', env: entry === 'server.js' ? { ...env, PORT: '3000' } : env, windowsHide: true });
  workers.add(child);
  child.once('exit', (code, signal) => {
    workers.delete(child);
    if (!stopping) {
      console.error(entry + ' exited: ' + (code ?? signal));
      shutdown(1);
    }
  });
  child.on('error', error => {
    console.error(entry, error);
    shutdown(1);
  });
}

process.once('SIGTERM', () => shutdown(0));
process.once('SIGINT', () => shutdown(0));
if (process.send) process.once('disconnect', () => shutdown(0));
