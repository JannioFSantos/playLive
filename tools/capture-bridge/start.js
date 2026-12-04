import { existsSync, readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const env = { ...process.env };
const msys2Root = path.resolve(root, env.MSYS2_ROOT || 'C:\\msys64');
const ucrtBin = path.join(msys2Root, 'ucrt64', 'bin');
const python = path.join(ucrtBin, 'python.exe');
const dataDir = path.resolve(root, env.DATA_DIR || './data');
const hostKeyFile = path.join(dataDir, 'host-key.txt');

if (!existsSync(python)) {
  console.error(`[ERRO] Python UCRT64 não encontrado: ${python}`);
  console.error('Instale o MSYS2 UCRT64 ou ajuste MSYS2_ROOT no .env.');
  process.exit(1);
}

if (!env.HOST_KEY?.trim() && existsSync(hostKeyFile)) {
  env.HOST_KEY = readFileSync(hostKeyFile, 'utf8').trim();
}

if (!env.HOST_KEY?.trim()) {
  console.error(
    '[ERRO] HOST_KEY ausente. Defina a chave do host no .env ou use data/host-key.txt.',
  );
  process.exit(1);
}

env.HOST_KEY = env.HOST_KEY.trim();
env.CAPTURE_PORT ||= '8766';
env.CAPTURE_LOG_LEVEL ||= 'INFO';
env.PYGI_DLL_PATH ||= ucrtBin;
env.PATH = [
  ucrtBin,
  path.join(msys2Root, 'usr', 'bin'),
  env.PATH,
].filter(Boolean).join(path.delimiter);

if (!env.CAPTURE_ALLOWED_ORIGINS?.trim()) {
  delete env.CAPTURE_ALLOWED_ORIGINS;
}

const captureScript = path.join(root, 'tools', 'capture-bridge', 'capture.py');
const result = spawnSync(
  python,
  ['-X', 'faulthandler', captureScript],
  { cwd: root, env, stdio: 'inherit' },
);

if (result.error) {
  console.error(`[ERRO] Não foi possível iniciar capture.py: ${result.error.message}`);
  process.exitCode = 1;
} else if (result.status !== 0) {
  console.error(`[ERRO] capture.py encerrou com código ${result.status ?? result.signal ?? 'desconhecido'}.`);
  process.exitCode = 1;
}
