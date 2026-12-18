import type { LoggerOptions } from 'pino';
import type { Config } from './config.js';

export type LoggerConfig = Pick<Config, 'NODE_ENV' | 'LOG_LEVEL'>;

const REDACTED = '[redacted]';

/**
 * A request URL safe to log: the path, with every query-string value replaced. Query strings
 * carry secrets (unsubscribe tokens, Meta's `hub.verify_token`) and personal data (the admin
 * `q` search), and request logs are kept and shipped far more widely than the data itself.
 */
export function redactUrl(url: string): string {
  const q = url.indexOf('?');
  if (q === -1) return url;
  const keys = url
    .slice(q + 1)
    .split('&')
    .filter(Boolean)
    .map((pair) => `${pair.split('=')[0]}=${REDACTED}`);
  return `${url.slice(0, q)}?${keys.join('&')}`;
}

/** `ana.souza@example.com` → `a***@example.com`; a phone number keeps its country code and last four digits (`+55*******4321`). */
export function maskAddress(address: string | null | undefined): string | null {
  if (!address) return null;
  const at = address.indexOf('@');
  if (at > 0) return `${address[0]}***${address.slice(at)}`;
  return address.length > 6
    ? `${address.slice(0, 3)}${'*'.repeat(address.length - 7)}${address.slice(-4)}`
    : '***';
}

interface LoggedRequest {
  method: string;
  url: string;
  hostname?: string;
  ip?: string;
  socket?: { remotePort?: number };
}

/**
 * Pino options shared by the API (through Fastify) and the worker. `false` disables logging.
 * Request URLs are logged without query-string values, and address fields that reach a log
 * line by accident (`to`, `email`, `phone`, a CRM `contact`) are censored.
 */
export function loggerOptions(config: LoggerConfig): LoggerOptions | false {
  if (config.NODE_ENV === 'test') return false;
  const base: LoggerOptions = {
    level: config.LOG_LEVEL,
    serializers: {
      req: (req: LoggedRequest) => ({
        method: req.method,
        url: redactUrl(req.url),
        host: req.hostname,
        remoteAddress: req.ip,
        remotePort: req.socket?.remotePort,
      }),
    },
    redact: {
      paths: ['to', 'email', 'phone', 'contact', '*.to', '*.email', '*.phone', '*.contact'],
      censor: REDACTED,
    },
  };
  if (config.NODE_ENV === 'development') {
    return { ...base, transport: { target: 'pino-pretty' } };
  }
  return base;
}
