/** Bridge exposed by the Electron preload script (absent in the browser). */
export interface DesktopBridge {
  readonly isDesktop: true;
  readonly platform: string;
  revealJobOutput(jobId: string): Promise<void>;
  openDataFolder(): Promise<void>;
}

declare global {
  interface Window {
    desktop?: DesktopBridge;
  }
}

export const desktop: DesktopBridge | undefined = typeof window !== 'undefined' ? window.desktop : undefined;
