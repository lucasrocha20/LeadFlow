// Security regressions from the Phase 5 audit (docs/meridian/SECURITY_AUDIT.md): secrets and
// personal data stay out of logs and error responses, and every response carries the
// baseline headers.
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { createFormAdapters } from '../src/capture/adapters/index.js';
import { loggerOptions, maskAddress, redactUrl } from '../src/logger.js';
import { testAppDeps } from './helpers.js';
import { PHONES } from './fixtures/synthetic.js';

/** The production logger options, writing to memory. */
function capturedLogs() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk: Buffer, _enc, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const options = loggerOptions({ NODE_ENV: 'production', LOG_LEVEL: 'info' });
  if (!options) throw new Error('logging disabled');
  return { lines, options, stream, text: () => lines.join('') };
}

describe('redactUrl', () => {
  it.each([
    ['/health', '/health'],
    ['/unsubscribe?lead=abc&token=s3cret', '/unsubscribe?lead=[redacted]&token=[redacted]'],
    [
      '/webhooks/replies/whatsapp?hub.mode=subscribe&hub.verify_token=s3cret&hub.challenge=42',
      '/webhooks/replies/whatsapp?hub.mode=[redacted]&hub.verify_token=[redacted]&hub.challenge=[redacted]',
    ],
    [
      '/admin/api/leads?q=ana%40example.com&tier=hot',
      '/admin/api/leads?q=[redacted]&tier=[redacted]',
    ],
    ['/x?', '/x?'],
  ])('%s → %s', (url, expected) => {
    expect(redactUrl(url)).toBe(expected);
  });
});

describe('maskAddress', () => {
  it('keeps just enough to tell addresses apart', () => {
    expect(maskAddress('ana.souza@example.com')).toBe('a***@example.com');
    expect(maskAddress(PHONES.sp.e164)).toBe('+55*******4321');
    expect(maskAddress('12345')).toBe('***');
    expect(maskAddress(null)).toBeNull();
  });
});

describe('production logger', () => {
  it('logs request URLs without query-string values', async () => {
    const logs = capturedLogs();
    const app = Fastify({ logger: { ...logs.options, stream: logs.stream } });
    app.get('/unsubscribe', async () => 'ok');
    app.get('/webhooks/replies/whatsapp', async () => 'ok');
    await app.inject('/unsubscribe?lead=lead-1&token=UNSUBSCRIBE_TOKEN_VALUE');
    await app.inject('/webhooks/replies/whatsapp?hub.verify_token=VERIFY_TOKEN_VALUE');
    await app.close();

    expect(logs.text()).toContain('/unsubscribe?lead=[redacted]&token=[redacted]');
    expect(logs.text()).not.toContain('UNSUBSCRIBE_TOKEN_VALUE');
    expect(logs.text()).not.toContain('VERIFY_TOKEN_VALUE');
  });

  it('censors address fields that reach a log line', () => {
    const logs = capturedLogs();
    const log = pino(logs.options, logs.stream);
    log.info({ to: 'ana@example.com', lead: { email: 'bia@example.com', phone: '+5511' } }, 'x');
    log.info({ contact: { email: 'cai@example.com' } }, 'y');
    expect(logs.text()).not.toMatch(/ana@|bia@|cai@|\+5511/);
    expect(logs.text()).toContain('[redacted]');
  });
});

describe('error responses', () => {
  const formAdapters = createFormAdapters({
    DEFAULT_PHONE_COUNTRY: 'BR',
    FORM_WEBHOOK_SECRET: 'web-secret',
    TYPEFORM_WEBHOOK_SECRET: undefined,
  });
  const post = (app: Awaited<ReturnType<typeof buildApp>>, payload: string) =>
    app.inject({
      method: 'POST',
      url: '/webhooks/forms/website',
      headers: { 'x-webhook-secret': 'web-secret', 'content-type': 'application/json' },
      payload,
    });

  it('answers server errors generically, without the internal message', async () => {
    const app = await buildApp(
      testAppDeps({
        formAdapters,
        captureLead: async () => {
          throw new Error('Unique constraint failed on the fields: (`email`) ana@example.com');
        },
      }),
    );
    const res = await post(app, JSON.stringify({ email: 'ana@example.com' }));
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: 'internal_error', requestId: expect.any(String) });
    expect(res.body).not.toContain('ana@example.com');
    expect(res.body).not.toContain('constraint');
    await app.close();
  });

  it("keeps Fastify's shape and message for client errors", async () => {
    const app = await buildApp(testAppDeps({ formAdapters }));
    const res = await post(app, '{"email": ');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ statusCode: 400, error: 'Bad Request' });
    expect(res.json().message).toEqual(expect.any(String));
    await app.close();
  });
});

describe('baseline security headers', () => {
  it('are on every response, JSON and errors included', async () => {
    const app = await buildApp(testAppDeps());
    for (const url of ['/health', '/does-not-exist']) {
      const res = await app.inject(url);
      expect(res.headers).toMatchObject({
        'x-content-type-options': 'nosniff',
        'x-frame-options': 'DENY',
        'content-security-policy': "frame-ancestors 'none'",
        'referrer-policy': 'no-referrer',
      });
    }
    await app.close();
  });
});
