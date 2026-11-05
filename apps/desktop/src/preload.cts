/**
 * Preload (sandboxed, CommonJS). Exposes a minimal, typed bridge to the UI —
 * see apps/web/src/desktop.ts for the matching interface.
 */
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('desktop', {
  isDesktop: true,
  platform: process.platform,
  revealJobOutput: (jobId: string): Promise<void> => ipcRenderer.invoke('job:reveal-output', jobId),
  openDataFolder: (): Promise<void> => ipcRenderer.invoke('app:open-data-folder'),
});
