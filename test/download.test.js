import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const children = [];

test.after(() => {
  for (const child of children) child.kill();
});

test('/download/ponte entrega o PlayLivePonte.exe como anexo', async () => {
  const port = 8192;
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      BASE_URL: base,
      DATA_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'playlive-download-')),
      ADMIN_PASSWORD: 'senha-download',
      HOST_KEY: 'chave-download-e2e',
      DEBUG: '0',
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

  const res = await fetch(`${base}/download/ponte`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.match(res.headers.get('content-disposition') ?? '', /attachment; filename="PlayLivePonte\.exe"/);

  const expected = fs.readFileSync(path.join(root, 'PlayLivePonte.exe'));
  const received = Buffer.from(await res.arrayBuffer());
  assert.equal(received.length, expected.length);
  assert.equal(
    crypto.createHash('sha256').update(received).digest('hex'),
    crypto.createHash('sha256').update(expected).digest('hex'),
  );
});
