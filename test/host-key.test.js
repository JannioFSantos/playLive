import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = [];
const sockets = [];

test.after(() => {
  for (const ws of sockets) {
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  }
  for (const child of children) child.kill();
});

async function startServer(port, extraEnv = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'playlive-hostkey-'));
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      BASE_URL: base,
      DATA_DIR: dataDir,
      ADMIN_PASSWORD: 'senha-hostkey',
      HOST_KEY: '',
      DEBUG: '0',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', () => {});
  child.stderr.on('data', (d) => process.stderr.write(d));
  children.push(child);

  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`${base}/api/health`)).ok) break;
    } catch {
      /* subindo */
    }
    await sleep(250);
  }

  const login = await fetch(`${base}/api/admin/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ password: 'senha-hostkey' }),
  });
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const action = async (body) => {
    const res = await fetch(`${base}/api/admin/action`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, data: text ? JSON.parse(text) : null };
  };

  return { base, dataDir, port, cookie, action };
}

async function openSocket(port) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  sockets.push(ws);
  await new Promise((resolve, reject) => {
    ws.addEventListener('open', resolve);
    ws.addEventListener('error', () => reject(new Error('ws error')));
  });
  return ws;
}

function nextMessage(ws, type) {
  return new Promise((resolve) => {
    const onMessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.type !== type) return;
      ws.removeEventListener('message', onMessage);
      resolve(message);
    };
    ws.addEventListener('message', onMessage);
  });
}

test('renovar chave gera outra, persiste, derruba host/ponte e invalida a antiga', async () => {
  const server = await startServer(8193);
  const keyFile = path.join(server.dataDir, 'host-key.txt');
  const oldKey = fs.readFileSync(keyFile, 'utf8').trim();
  assert.ok(oldKey.length > 20);

  // Um host já autenticado com a chave antiga.
  const host = await openSocket(server.port);
  const hostClosed = new Promise((resolve) => host.addEventListener('close', (event) => resolve(event.code)));
  const hostHello = nextMessage(host, 'hello');
  host.send(JSON.stringify({ type: 'hello', role: 'host', key: oldKey }));
  assert.equal((await hostHello).ok, true);

  const rotated = await server.action({ action: 'rotate_host_key' });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.data.ok, true);
  assert.equal(rotated.data.envManaged, false);
  assert.notEqual(rotated.data.hostKey, oldKey);
  assert.equal(fs.readFileSync(keyFile, 'utf8').trim(), rotated.data.hostKey, 'nova chave fica no arquivo');
  assert.equal(rotated.data.closed.host, true, 'host antigo é desconectado');
  assert.equal(await hostClosed, 4003);

  // A chave antiga não entra mais.
  const stale = await openSocket(server.port);
  const staleError = nextMessage(stale, 'error');
  stale.send(JSON.stringify({ type: 'hello', role: 'bridge', key: oldKey }));
  assert.equal((await staleError).code, 'invalid_host_key');

  // A chave nova entra.
  const bridge = await openSocket(server.port);
  const bridgeHello = nextMessage(bridge, 'hello');
  bridge.send(JSON.stringify({ type: 'hello', role: 'bridge', key: rotated.data.hostKey }));
  assert.equal((await bridgeHello).ok, true);

  // O painel passa a mostrar a chave nova.
  const shown = await fetch(`${server.base}/api/admin/host-key`, { headers: { Cookie: server.cookie } });
  assert.equal(shown.status, 200);
  assert.equal((await shown.json()).hostKey, rotated.data.hostKey);
});

test('com HOST_KEY vindo do ambiente a renovação avisa que vale só até reiniciar', async () => {
  const server = await startServer(8194, { HOST_KEY: 'chave-fixa-do-ambiente' });
  const rotated = await server.action({ action: 'rotate_host_key' });
  assert.equal(rotated.status, 200);
  assert.equal(rotated.data.envManaged, true);
  assert.notEqual(rotated.data.hostKey, 'chave-fixa-do-ambiente');

  const stale = await openSocket(server.port);
  const staleError = nextMessage(stale, 'error');
  stale.send(JSON.stringify({ type: 'hello', role: 'bridge', key: 'chave-fixa-do-ambiente' }));
  assert.equal((await staleError).code, 'invalid_host_key');
});
