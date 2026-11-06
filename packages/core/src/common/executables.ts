import { accessSync, constants } from 'node:fs';
import path from 'node:path';

/** Checked after PATH: GUI apps on macOS start with a minimal PATH that lacks Homebrew. */
const FALLBACK_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/opt/local/bin'];

/**
 * Locates an executable by explicit path, then on PATH, then in common install
 * directories. Synchronous and cheap, so callers can re-check on demand (e.g.
 * right after the user installs a tool) without restarting the app.
 */
export function findExecutable(name: string, explicitPath?: string): string | undefined {
  if (explicitPath) return isExecutable(explicitPath) ? explicitPath : undefined;
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter), ...FALLBACK_DIRS].filter(Boolean);
  for (const dir of new Set(dirs)) {
    const candidate = path.join(dir, name);
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function isExecutable(file: string): boolean {
  try {
    accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
