export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogMeta = Record<string, unknown>;

export interface Logger {
  debug(message: string, meta?: LogMeta): void;
  info(message: string, meta?: LogMeta): void;
  warn(message: string, meta?: LogMeta): void;
  error(message: string, meta?: LogMeta): void;
  child(bindings: LogMeta): Logger;
}

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

/**
 * Minimal structured logger writing single-line records to stdout/stderr.
 * Kept dependency-free so it works identically in Node, the API server and Electron.
 */
export class ConsoleLogger implements Logger {
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly bindings: LogMeta = {},
  ) {}

  debug(message: string, meta?: LogMeta): void {
    this.write('debug', message, meta);
  }

  info(message: string, meta?: LogMeta): void {
    this.write('info', message, meta);
  }

  warn(message: string, meta?: LogMeta): void {
    this.write('warn', message, meta);
  }

  error(message: string, meta?: LogMeta): void {
    this.write('error', message, meta);
  }

  child(bindings: LogMeta): Logger {
    return new ConsoleLogger(this.level, { ...this.bindings, ...bindings });
  }

  private write(level: LogLevel, message: string, meta?: LogMeta): void {
    if (LEVEL_ORDER[level] < LEVEL_ORDER[this.level]) return;
    const context = { ...this.bindings, ...meta };
    const scope = typeof context.scope === 'string' ? `[${context.scope}] ` : '';
    delete context.scope;
    const extra = Object.keys(context).length ? ` ${safeStringify(context)}` : '';
    const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${scope}${message}${extra}`;
    if (level === 'error' || level === 'warn') console.error(line);
    else console.log(line);
  }
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, (_key, v: unknown) =>
      v instanceof Error ? { name: v.name, message: v.message } : v,
    );
  } catch {
    return '[unserializable]';
  }
}
