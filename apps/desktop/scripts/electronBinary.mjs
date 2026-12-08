// The Electron binary to launch the desktop app with.
//
// macOS takes the Dock and menu-bar name from the app bundle, not from
// app.setName(), so running the stock Electron.app shows "Electron". On macOS
// this keeps a copy of Electron.app renamed to the product name (rebuilt when
// Electron or the name changes) and returns its binary instead.
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
export const appDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(readFileSync(join(appDir, 'package.json'), 'utf8'));
const name = pkg.productName ?? pkg.name;
const electronBinary = require('electron');

function namedBundle() {
  const stock = resolve(dirname(electronBinary), '..', '..'); // …/Electron.app
  const electronDir = dirname(require.resolve('electron/package.json'));
  const version = readFileSync(join(electronDir, 'dist', 'version'), 'utf8').trim();
  const cacheDir = join(electronDir, '..', '.cache', 'vmc-desktop');
  const bundle = join(cacheDir, `${name}.app`);
  const stamp = join(cacheDir, 'stamp');
  const want = `${version}|${name}`;
  const binary = join(bundle, 'Contents', 'MacOS', 'Electron');
  if (existsSync(binary) && existsSync(stamp) && readFileSync(stamp, 'utf8') === want) return binary;

  rmSync(bundle, { recursive: true, force: true });
  mkdirSync(cacheDir, { recursive: true });
  try {
    execFileSync('cp', ['-cR', stock, bundle]); // APFS clone: instant, no extra disk
  } catch {
    cpSync(stock, bundle, { recursive: true, verbatimSymlinks: true });
  }
  const plist = join(bundle, 'Contents', 'Info.plist');
  const set = (key, value) => execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${value}`, plist]);
  const add = (key, value) => {
    try {
      set(key, value);
    } catch {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${value}`, plist]);
    }
  };
  add('CFBundleName', name);
  add('CFBundleDisplayName', name);
  add('CFBundleIdentifier', 'com.vmc.motion-control-studio.dev');
  // Editing Info.plist breaks the signature; re-sign ad hoc so macOS runs it.
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', bundle], { stdio: 'ignore' });
  writeFileSync(stamp, want);
  return binary;
}

export function electronBinaryPath() {
  if (process.platform !== 'darwin') return electronBinary;
  try {
    return namedBundle();
  } catch (err) {
    console.warn(`Could not make the "${name}" app bundle, starting as Electron: ${err.message}`);
    return electronBinary;
  }
}
