#!/usr/bin/env node
/**
 * Desktop dev runner (`npm run dev:desktop`).
 *
 * - Waits for the Vite dev server, then launches Electron pointed at it, so UI
 *   edits hot-reload in place without restarting anything.
 * - Watches the compiled main-process code (core, server, desktop) and `.env`,
 *   and restarts Electron when their *content* changes. Hashing content rather
 *   than reacting to raw fs events means the watchers' initial rebuild (which
 *   rewrites identical files) does not cause a restart storm.
 * - Quitting the app (⌘Q) ends the dev session; Ctrl+C quits the app gracefully
 *   so in-flight jobs checkpoint and resume on the next launch.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, watch } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const electronBinary = createRequire(path.join(root, 'apps/desktop/package.json'))('electron');

class ElectronDevRunner {
  /** @type {import('node:child_process').ChildProcess | undefined} */
  #child;
  /** @type {Map<string, string>} */
  #hashes = new Map();
  /** @type {NodeJS.Timeout | undefined} */
  #debounce;
  #restarting = false;
  #stopping = false;

  constructor({ devServerUrl, apiPort, watchDirs, watchFiles }) {
    this.devServerUrl = devServerUrl;
    this.apiPort = apiPort;
    this.watchDirs = watchDirs;
    this.watchFiles = watchFiles;
  }

  async run() {
    await this.#waitForDevServer();
    this.#snapshot();
    this.#watch();
    this.#start();
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => void this.stop());
  }

  async stop() {
    if (this.#stopping) return;
    this.#stopping = true;
    await this.#kill();
    process.exit(0);
  }

  #start() {
    log('starting Electron');
    const child = spawn(electronBinary, ['.'], {
      cwd: path.join(root, 'apps/desktop'),
      stdio: 'inherit',
      env: {
        ...process.env,
        VMC_DEV_SERVER_URL: this.devServerUrl,
        VMC_DESKTOP_API_PORT: String(this.apiPort),
      },
    });
    child.on('exit', (code) => {
      if (this.#child === child) this.#child = undefined;
      // Exits we did not ask for (⌘Q, crash) end the whole dev session.
      if (!this.#restarting && !this.#stopping) {
        log(`Electron exited (${code ?? 'signal'}); stopping dev session`);
        process.exit(code ?? 0);
      }
    });
    this.#child = child;
  }

  async #restart(reason) {
    if (this.#restarting || this.#stopping) return;
    this.#restarting = true;
    log(`${reason} changed; restarting Electron`);
    await this.#kill();
    this.#restarting = false;
    this.#start();
  }

  /** SIGTERM triggers the app's graceful shutdown; force-kill if it hangs. */
  #kill() {
    const child = this.#child;
    if (!child || child.exitCode !== null) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  #snapshot() {
    for (const dir of this.watchDirs) for (const file of listFiles(dir)) this.#hashes.set(file, hashFile(file));
    for (const file of this.watchFiles) this.#hashes.set(file, hashFile(file));
  }

  #watch() {
    for (const dir of this.watchDirs) {
      watch(dir, { recursive: true }, (_event, name) => {
        if (name && !name.endsWith('.map')) this.#onChange(path.join(dir, name));
      });
    }
    // Watch the directory rather than the file so editors that replace the file
    // atomically (and creating .env for the first time) are still detected.
    for (const file of this.watchFiles) {
      watch(path.dirname(file), (_event, name) => {
        if (name === path.basename(file)) this.#onChange(file);
      });
    }
  }

  #onChange(file) {
    const hash = hashFile(file);
    if (this.#hashes.get(file) === hash) return;
    this.#hashes.set(file, hash);
    clearTimeout(this.#debounce);
    // tsc emits many files per rebuild; wait for the burst to settle.
    this.#debounce = setTimeout(() => void this.#restart(path.relative(root, file)), 400);
  }

  async #waitForDevServer() {
    log(`waiting for ${this.devServerUrl}`);
    for (;;) {
      try {
        const response = await fetch(this.devServerUrl);
        if (response.ok) return;
      } catch {
        // not up yet
      }
      await new Promise((resolve) => setTimeout(resolve, 300));
    }
  }
}

function listFiles(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.endsWith('.map'))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

function hashFile(file) {
  try {
    if (!statSync(file).isFile()) return 'missing';
    return createHash('sha1').update(readFileSync(file)).digest('hex');
  } catch {
    return 'missing';
  }
}

function log(message) {
  console.log(`[dev-desktop] ${message}`);
}

await new ElectronDevRunner({
  devServerUrl: process.env.VMC_DEV_SERVER_URL ?? 'http://localhost:5174',
  apiPort: Number(process.env.VMC_DESKTOP_API_PORT ?? 8788),
  watchDirs: ['packages/core/dist', 'apps/server/dist', 'apps/desktop/dist'].map((dir) => path.join(root, dir)),
  watchFiles: [path.join(root, '.env')],
}).run();
