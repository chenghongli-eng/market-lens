#!/usr/bin/env node
/**
 * Dev launcher: Vite dev server + Electron shell in one command.
 *
 * `bun run dev` only starts Vite (the renderer). Opened in a plain browser the
 * renderer has no `window.electronAPI`, so it falls back to `fallbackClient`
 * and every main-process capability (LLM providers, credentials, market data,
 * portfolio) answers "… is unavailable in this environment".
 *
 * This script starts Vite, waits until it serves, then launches Electron so
 * the preload bridge is present and the app behaves like the packaged build.
 *
 *   bun scripts/dev-electron.mjs              # build main/preload, then run
 *   bun scripts/dev-electron.mjs --skip-build # reuse existing bundles
 */
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = join(repoRoot, 'apps/electron');
const require = createRequire(join(appRoot, 'package.json'));

const DEV_URL = 'http://localhost:5173';
const VITE_READY_TIMEOUT_MS = 30_000;

const skipBuild = process.argv.includes('--skip-build');
const children = new Set();

function run(command, args, options = {}) {
  const child = spawn(command, args, {
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stdio: 'inherit',
  });
  children.add(child);
  child.on('exit', (code) => {
    children.delete(child);
    // Short-lived helper steps (builds) must not tear the launcher down;
    // only the long-lived Vite / Electron processes own the shutdown.
    if (options.keepAlive !== false && !shuttingDown) {
      shutdown(code ?? 0);
    }
  });
  return child;
}

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  for (const child of children) {
    child.kill('SIGTERM');
  }
  process.exit(code);
}

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitForVite(timeoutMs = VITE_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(DEV_URL);
      if (response.ok) return true;
    } catch {
      // Vite is not up yet.
    }
    await sleep(200);
  }
  return false;
}

function resolveElectronBinary() {
  const fromApp = require('electron');
  if (typeof fromApp === 'string' && fromApp.length > 0) return fromApp;
  throw new Error('Electron binary not found. Run `bun install` in apps/electron first.');
}

async function main() {
  if (!skipBuild) {
    // The Electron main process and the preload are bundles; rebuild them so
    // a source edit is picked up without a manual build step.
    console.log('[dev] building main process + preload…');
    await runBun('run', ['build:preload']);
    await runBun('run', ['build:main']);
  }

  // A Vite server may already be running (e.g. `bun run dev` in another
  // terminal). Reuse it instead of failing on "port 5173 is already in use".
  const alreadyServing = await isViteServing();
  if (alreadyServing) {
    console.log(`[dev] reusing the Vite dev server on ${DEV_URL}`);
  } else {
    console.log('[dev] starting Vite…');
    run('bunx', ['vite'], { cwd: appRoot });
    if (!(await waitForVite())) {
      console.error(`[dev] Vite did not start on ${DEV_URL} within ${VITE_READY_TIMEOUT_MS / 1000}s.`);
      shutdown(1);
      return;
    }
  }

  console.log('[dev] launching Electron…');
  run(resolveElectronBinary(), ['.'], { cwd: appRoot });
}

async function isViteServing() {
  try {
    const response = await fetch(DEV_URL);
    return response.ok;
  } catch {
    return false;
  }
}

/** Run a package script in apps/electron and resolve when it exits. */
function runBun(...args) {
  return new Promise((resolve, reject) => {
    const child = run('bun', args, { cwd: appRoot, keepAlive: false });
    child.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`bun ${args.join(' ')} exited with code ${code}`));
    });
  });
}

main().catch((error) => {
  console.error('[dev] failed:', error instanceof Error ? error.message : error);
  shutdown(1);
});
