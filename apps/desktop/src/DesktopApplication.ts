import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, app, dialog, ipcMain, shell } from 'electron';
import { MotionControlApp } from '@vmc/core';
import { ApiServer } from '@vmc/server';

const here = path.dirname(fileURLToPath(import.meta.url));

/** IPC channel names shared with the preload script. */
export const IpcChannel = {
  revealJobOutput: 'job:reveal-output',
  openDataFolder: 'app:open-data-folder',
} as const;

/**
 * Desktop host. Runs the exact same engine and HTTP API as the web version,
 * in-process on a random localhost port, and renders the shared React UI in a
 * hardened BrowserWindow. Native niceties (Finder integration) go over IPC.
 */
export class DesktopApplication {
  private engine?: MotionControlApp;
  private server?: ApiServer;
  private window?: BrowserWindow;
  private serverUrl?: string;
  private shuttingDown = false;

  /**
   * Dev mode (`npm run dev:desktop`): the UI is served by the Vite dev server
   * (hot module replacement) instead of the built bundle, and the API listens
   * on a fixed port that Vite proxies `/api` to.
   */
  private readonly devServerUrl = process.env.VMC_DEV_SERVER_URL;
  private readonly apiPort = Number(process.env.VMC_DESKTOP_API_PORT ?? 0);

  private get uiUrl(): string | undefined {
    return this.devServerUrl ?? this.serverUrl;
  }

  start(): void {
    app.setName('Motion Control Studio');
    // Dev mode gets its own profile (data + single-instance lock) so it can run
    // next to the regular app without two engines writing the same files.
    if (this.devServerUrl) app.setPath('userData', `${app.getPath('userData')} (Dev)`);
    if (!app.requestSingleInstanceLock()) {
      app.quit();
      return;
    }
    app.on('second-instance', () => this.focusWindow());
    app.on('window-all-closed', () => {
      if (process.platform !== 'darwin') app.quit();
    });
    app.on('activate', () => {
      if (!BrowserWindow.getAllWindows().length && this.uiUrl) this.createWindow(this.uiUrl);
    });
    // Ctrl+C in the launching terminal should quit just like ⌘Q.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => app.quit());
    app.on('before-quit', (event) => {
      if (this.shuttingDown || !this.engine) return;
      event.preventDefault();
      void this.shutdown().finally(() => app.exit(0));
    });

    app
      .whenReady()
      .then(() => this.boot())
      .catch((error: unknown) => {
        dialog.showErrorBox('Motion Control Studio failed to start', error instanceof Error ? error.message : String(error));
        app.exit(1);
      });
  }

  private async boot(): Promise<void> {
    const repoRoot = path.resolve(here, '../../..');
    const envFile = path.join(repoRoot, '.env');
    if (existsSync(envFile)) process.loadEnvFile(envFile);

    const dataDir = process.env.VMC_DATA_DIR ?? path.join(app.getPath('userData'), 'data');
    this.engine = await MotionControlApp.create({ dataDir });
    this.server = new ApiServer(this.engine, {
      host: '127.0.0.1',
      // Random free port in production so it never collides with the web version.
      port: this.apiPort,
      webDistDir: path.resolve(here, '../../web/dist'),
    });
    this.serverUrl = await this.server.listen();
    await this.engine.start();
    this.registerIpc();
    if (this.devServerUrl) this.engine.logger.info(`Dev mode: loading UI from ${this.devServerUrl}`);
    this.createWindow(this.uiUrl ?? this.serverUrl);
  }

  private createWindow(url: string): void {
    const window = new BrowserWindow({
      width: 1360,
      height: 880,
      minWidth: 980,
      minHeight: 640,
      show: false,
      backgroundColor: '#0b0c10',
      title: 'Motion Control Studio',
      titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
      trafficLightPosition: { x: 16, y: 16 },
      webPreferences: {
        preload: path.join(here, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    window.once('ready-to-show', () => window.show());

    // Anything that is not our own UI opens in the user's browser.
    const origin = new URL(url).origin;
    window.webContents.setWindowOpenHandler(({ url: target }) => {
      if (/^https?:/.test(target)) void shell.openExternal(target);
      return { action: 'deny' };
    });
    window.webContents.on('will-navigate', (event, target) => {
      if (new URL(target).origin !== origin) {
        event.preventDefault();
        void shell.openExternal(target);
      }
    });

    void window.loadURL(`${url}/#/studio`);
    this.window = window;
    window.on('closed', () => {
      if (this.window === window) this.window = undefined;
    });
  }

  private registerIpc(): void {
    ipcMain.handle(IpcChannel.revealJobOutput, (_event, jobId: unknown) => {
      if (typeof jobId !== 'string' || !this.engine) return;
      const file = this.engine.jobFile(jobId, 'output');
      if (file) shell.showItemInFolder(file);
    });
    ipcMain.handle(IpcChannel.openDataFolder, async () => {
      if (this.engine) await shell.openPath(this.engine.dataDir);
    });
  }

  /** Brings the app forward; on macOS the window may have been closed while the app kept running. */
  private focusWindow(): void {
    if (!this.window) {
      if (this.uiUrl) this.createWindow(this.uiUrl);
      return;
    }
    if (this.window.isMinimized()) this.window.restore();
    this.window.focus();
  }

  /** Stops accepting requests and lets running jobs checkpoint so they resume next launch. */
  private async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.server?.close().catch(() => undefined);
    await this.engine?.stop().catch(() => undefined);
  }
}
