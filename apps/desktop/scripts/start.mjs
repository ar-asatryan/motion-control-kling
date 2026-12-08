#!/usr/bin/env node
// Starts the desktop app under its own name (see electronBinary.mjs).
// Usage: node scripts/start.mjs [extra electron args…]
import { spawn } from 'node:child_process';
import { appDir, electronBinaryPath } from './electronBinary.mjs';

const child = spawn(electronBinaryPath(), [appDir, ...process.argv.slice(2)], { stdio: 'inherit', env: process.env });
child.on('exit', (code, signal) => (signal ? process.kill(process.pid, signal) : process.exit(code ?? 0)));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => child.kill(sig));
