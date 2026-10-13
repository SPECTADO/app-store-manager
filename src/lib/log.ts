/**
 * Small JSON-lines logger to stdout (security.md §8). Every logged object passes redact().
 * LOG_LEVEL is read from process.env directly (not env()) so the logger works before env validation succeeds.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };

const SECRET_KEY = /secret|private_?key|p8|password|passwd|token|authorization|cookie|credential|session/i;
const SECRET_VALUE = [/-----BEGIN/, /eyJ[\w-]+\.[\w-]+\.[\w-]*/, /ya29\./];
export const REDACTED = '[redacted]';

function isSecretString(s: string): boolean {
  return SECRET_VALUE.some((re) => re.test(s));
}

/** Deep copy with secret-looking keys and values replaced. Never throws (cycles become "[circular]"). */
export function redact(value: unknown): unknown {
  return walk(value, new WeakSet<object>());
}

function walk(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return isSecretString(value) ? REDACTED : value;
  if (value === null || typeof value !== 'object') {
    return typeof value === 'bigint' ? value.toString() : value;
  }
  if (seen.has(value)) return '[circular]';
  seen.add(value);
  try {
    if (value instanceof Date) return value.toISOString();
    if (value instanceof Error) {
      const out: Record<string, unknown> = { name: value.name, message: walk(value.message, seen) };
      if (value.stack) out.stack = walk(value.stack, seen);
      for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? REDACTED : walk(v, seen);
      return out;
    }
    if (Array.isArray(value)) return value.map((v) => walk(v, seen));
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? REDACTED : walk(v, seen);
    return out;
  } catch {
    return '[unserializable]';
  } finally {
    seen.delete(value);
  }
}

function currentLevel(): LogLevel {
  const raw = process.env.LOG_LEVEL?.toLowerCase();
  return raw && raw in LEVELS ? (raw as LogLevel) : 'info';
}

export type LogSink = (line: string) => void;

const defaultSink: LogSink = (line) => {
  process.stdout.write(`${line}\n`);
};

function write(level: Exclude<LogLevel, 'silent'>, msg: string, fields?: Record<string, unknown>, sink = defaultSink) {
  if (LEVELS[level] < LEVELS[currentLevel()]) return;
  try {
    const record = { t: new Date().toISOString(), level, msg, ...(fields ? (redact(fields) as object) : {}) };
    sink(JSON.stringify(record));
  } catch {
    // logging must never break the caller
  }
}

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
}

export function createLogger(sink: LogSink = defaultSink, base: Record<string, unknown> = {}): Logger {
  const withBase = (fields?: Record<string, unknown>) => ({ ...base, ...fields });
  return {
    debug: (msg, fields) => write('debug', msg, withBase(fields), sink),
    info: (msg, fields) => write('info', msg, withBase(fields), sink),
    warn: (msg, fields) => write('warn', msg, withBase(fields), sink),
    error: (msg, fields) => write('error', msg, withBase(fields), sink),
  };
}

export const log: Logger = createLogger();

/** Convenience for croner `catch` and fire-and-forget promises. */
export function logError(error: unknown, msg = 'unhandled error'): void {
  log.error(msg, { error });
}
