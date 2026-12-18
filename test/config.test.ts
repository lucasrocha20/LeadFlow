import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { withCredentials } from './fixtures/synthetic.js';

const validEnv = {
  DATABASE_URL: 'postgresql://leadflow@localhost:5432/leadflow',
  REDIS_URL: 'redis://localhost:6379',
};

describe('loadConfig', () => {
  it('applies defaults', () => {
    const config = loadConfig(validEnv);
    expect(config).toMatchObject({ NODE_ENV: 'development', PORT: 3000, LOG_LEVEL: 'info' });
  });

  it('coerces PORT to a number', () => {
    expect(loadConfig({ ...validEnv, PORT: '8080' }).PORT).toBe(8080);
  });

  it('defaults the shutdown timeout to 30 s and accepts an override', () => {
    expect(loadConfig(validEnv).SHUTDOWN_TIMEOUT_MS).toBe(30_000);
    expect(loadConfig({ ...validEnv, SHUTDOWN_TIMEOUT_MS: '5000' }).SHUTDOWN_TIMEOUT_MS).toBe(5000);
    expect(() => loadConfig({ ...validEnv, SHUTDOWN_TIMEOUT_MS: '0' })).toThrow(
      /SHUTDOWN_TIMEOUT_MS/,
    );
  });

  it('accepts native localhost URLs, including a Redis password and database index', () => {
    const redisWithPassword = withCredentials('redis://127.0.0.1:6379/2', '', 's3cret');
    const config = loadConfig({
      DATABASE_URL: 'postgresql://leadflow@127.0.0.1:5432/leadflow?schema=public',
      REDIS_URL: redisWithPassword,
    });
    expect(config.REDIS_URL).toBe(redisWithPassword);
  });

  it('throws when DATABASE_URL is missing', () => {
    expect(() => loadConfig({ REDIS_URL: validEnv.REDIS_URL })).toThrow(/DATABASE_URL/);
  });

  it('rejects a non-postgres DATABASE_URL', () => {
    expect(() => loadConfig({ ...validEnv, DATABASE_URL: 'mysql://localhost/db' })).toThrow(
      /DATABASE_URL/,
    );
  });

  it('defaults messaging and email to dry-run', () => {
    expect(loadConfig(validEnv)).toMatchObject({
      MESSAGING_PROVIDER: 'dry-run',
      EMAIL_PROVIDER: 'dry-run',
    });
  });

  it("requires a provider's credentials only when it is selected", () => {
    expect(() =>
      loadConfig({ ...validEnv, EMAIL_PROVIDER: 'resend', EMAIL_FROM: 'sales@acme.example' }),
    ).toThrow(/RESEND_API_KEY/);
    expect(() =>
      loadConfig({ ...validEnv, MESSAGING_PROVIDER: 'whatsapp', WHATSAPP_ACCESS_TOKEN: 't' }),
    ).toThrow(/WHATSAPP_PHONE_NUMBER_ID/);
    expect(loadConfig({ ...validEnv, RESEND_API_KEY: '' }).RESEND_API_KEY).toBeUndefined();
  });

  it('rejects an unimplemented provider', () => {
    expect(() => loadConfig({ ...validEnv, MESSAGING_PROVIDER: 'twilio' })).toThrow(
      /MESSAGING_PROVIDER/,
    );
  });

  it('requires PUBLIC_BASE_URL and UNSUBSCRIBE_SECRET together', () => {
    expect(() => loadConfig({ ...validEnv, PUBLIC_BASE_URL: 'https://leads.example.com' })).toThrow(
      /UNSUBSCRIBE_SECRET/,
    );
    expect(() => loadConfig({ ...validEnv, UNSUBSCRIBE_SECRET: 's' })).toThrow(/PUBLIC_BASE_URL/);
    expect(
      loadConfig({
        ...validEnv,
        PUBLIC_BASE_URL: 'https://leads.example.com',
        UNSUBSCRIBE_SECRET: 's',
      }).PUBLIC_BASE_URL,
    ).toBe('https://leads.example.com');
  });
});
