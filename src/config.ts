import { isSupportedCountry, type CountryCode } from 'libphonenumber-js';
import { z } from 'zod';
import { CRM_FAILURE_PATTERN, MESSAGE_FAILURE_PATTERN } from './dryRun/failures.js';
import { isLoopbackUrl } from './dryRun/offline.js';

// Empty values in .env (e.g. `TYPEFORM_WEBHOOK_SECRET=`) mean "not set".
const emptyAsUndefined = (v: unknown) => (v === '' ? undefined : v);
const optionalSecret = z.preprocess(emptyAsUndefined, z.string().optional());

const boolFlag = z.preprocess(
  emptyAsUndefined,
  z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
);

const baseSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  HOST: z.string().default('0.0.0.0'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent']).default('info'),
  // On SIGINT/SIGTERM, how long the API and worker wait for in-flight requests and jobs before
  // exiting anyway (exit code 1).
  SHUTDOWN_TIMEOUT_MS: z.coerce.number().int().positive().default(30_000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  REDIS_URL: z.url({ protocol: /^rediss?$/ }),

  // Behind a load balancer or proxy: which X-Forwarded-For hops to trust for the client IP
  // (used by rate limiting and logs). "true" trusts all, a number trusts that many hops, or a
  // comma-separated list of proxy IPs/CIDRs. Leave unset when clients connect directly.
  TRUST_PROXY: z.preprocess(
    emptyAsUndefined,
    z
      .string()
      .optional()
      .transform((v): boolean | number | string => {
        if (v === undefined || v === 'false') return false;
        if (v === 'true') return true;
        return /^\d+$/.test(v) ? Number(v) : v;
      }),
  ),
  // Requests per minute per client IP on every route but /health; 0 disables the limit.
  RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(0).default(300),

  // Region used to parse phone numbers submitted without a country code.
  DEFAULT_PHONE_COUNTRY: z
    .custom<CountryCode>((v) => typeof v === 'string' && isSupportedCountry(v), {
      message: 'Expected an ISO 3166-1 alpha-2 country code, e.g. BR or US',
    })
    .default('BR'),

  // A form provider's webhook is only enabled when its secret is set.
  FORM_WEBHOOK_SECRET: optionalSecret,
  TYPEFORM_WEBHOOK_SECRET: optionalSecret,

  // JSON file with the scoring rules, tiers and disqualifiers used by the worker.
  SCORING_RULES_PATH: z.string().min(1).default('config/scoring.json'),

  // First contact: channel strategy per tier, quiet hours (JSON).
  CONTACT_CONFIG_PATH: z.string().min(1).default('config/contact.json'),
  // Where hot-lead alerts go; alerts are skipped when unset.
  SALES_ALERT_EMAIL: z.preprocess(emptyAsUndefined, z.email().optional()),

  // `dry-run` logs messages instead of sending them.
  MESSAGING_PROVIDER: z.enum(['dry-run', 'whatsapp']).default('dry-run'),
  WHATSAPP_ACCESS_TOKEN: optionalSecret,
  WHATSAPP_PHONE_NUMBER_ID: optionalSecret,
  // Inbound WhatsApp webhook: the App Secret verifies X-Hub-Signature-256, the verify token
  // answers Meta's subscription check. Replies are only accepted when the App Secret is set.
  WHATSAPP_APP_SECRET: optionalSecret,
  WHATSAPP_WEBHOOK_VERIFY_TOKEN: optionalSecret,

  EMAIL_PROVIDER: z.enum(['dry-run', 'resend']).default('dry-run'),
  // Sender address, e.g. "Acme Sales <sales@acme.example>".
  EMAIL_FROM: optionalSecret,
  RESEND_API_KEY: optionalSecret,

  // Inbound email replies, relayed as JSON with this secret in X-Webhook-Secret.
  REPLY_WEBHOOK_SECRET: optionalSecret,

  // Unsubscribe links (`{{unsubscribeUrl}}` in templates) need both.
  PUBLIC_BASE_URL: z.preprocess(emptyAsUndefined, z.url({ protocol: /^https?$/ }).optional()),
  UNSUBSCRIBE_SECRET: optionalSecret,

  // Offline mode: refuse any configuration that would reach another machine (real providers,
  // a remote alert webhook) and block non-loopback fetch() calls at runtime.
  OFFLINE_MODE: boolFlag,
  // Dry-run adapters: append every simulated call to this JSONL file (unset: log only).
  DRY_RUN_RECORD_PATH: z.preprocess(emptyAsUndefined, z.string().min(1).optional()),
  // Simulated failures per integration (dry-run only): none | temporary | temporary:N |
  // permanent, plus rate_limit | rate_limit:N for the CRM. See src/dryRun/failures.ts.
  // Simulated provider latency for every dry-run call, in ms (default 0).
  DRY_RUN_LATENCY_MS: z.coerce.number().int().min(0).max(120_000).default(0),
  DRY_RUN_EMAIL_FAILURE: z.preprocess(
    emptyAsUndefined,
    z.string().regex(MESSAGE_FAILURE_PATTERN).default('none'),
  ),
  DRY_RUN_WHATSAPP_FAILURE: z.preprocess(
    emptyAsUndefined,
    z.string().regex(MESSAGE_FAILURE_PATTERN).default('none'),
  ),
  DRY_RUN_CRM_FAILURE: z.preprocess(
    emptyAsUndefined,
    z.string().regex(CRM_FAILURE_PATTERN).default('none'),
  ),

  // Which orchestrator new work starts on (ADR 0008/0010): `legacy` (BullMQ jobs) or `engine`
  // (durable workflows in PostgreSQL). Work already started finishes where it began; the
  // worker runs both.
  WORKFLOW_ENGINE: z.enum(['legacy', 'engine']).default('legacy'),
  // Finished workflow runs (completed, failed, cancelled) older than this are deleted by the
  // worker's hourly retention task (ADR 0011); `0` keeps them. The business history stays in
  // LeadEvent.
  WORKFLOW_RETENTION_DAYS: z.coerce.number().int().min(0).default(30),

  // CRM sync: `dry-run` logs what would be pushed.
  CRM_PROVIDER: z.enum(['dry-run', 'hubspot']).default('dry-run'),
  // Stage mapping, owners and CRM → LeadFlow rules (JSON).
  CRM_CONFIG_PATH: z.string().min(1).default('config/crm.json'),
  // HubSpot private app token (scopes: crm.objects.contacts.read/write).
  HUBSPOT_ACCESS_TOKEN: optionalSecret,
  // The app's client secret; enables the HubSpot → LeadFlow webhook (needs PUBLIC_BASE_URL).
  HUBSPOT_CLIENT_SECRET: optionalSecret,

  // Admin API (/admin/api) and queue UI (/admin/queues) are only served when this is set.
  // Send it as a bearer token, or as the password of the browser's login prompt.
  ADMIN_TOKEN: z.preprocess(
    emptyAsUndefined,
    z.string().min(24, 'Use at least 24 characters (e.g. `openssl rand -hex 24`)').optional(),
  ),

  // Data retention: leads with no activity for this many days (and no follow-up in progress)
  // are erased by the worker; opted-out addresses stay suppressed. Unset keeps data forever.
  DATA_RETENTION_DAYS: z.preprocess(emptyAsUndefined, z.coerce.number().int().min(30).optional()),

  // Alerts (checked by the worker every minute). Posted as {"text": …} (Slack-compatible
  // incoming webhook); without a URL they are only logged.
  ALERT_WEBHOOK_URL: z.preprocess(emptyAsUndefined, z.url({ protocol: /^https?$/ }).optional()),
  // A work queue with this many ready jobs, or one that has waited this long, is backed up.
  ALERT_QUEUE_BACKLOG: z.coerce.number().int().positive().default(500),
  ALERT_QUEUE_WAIT_MINUTES: z.coerce.number().int().positive().default(15),
  // This many failed sends on one channel within the window.
  ALERT_SEND_FAILURES: z.coerce.number().int().positive().default(5),
  ALERT_WINDOW_MINUTES: z.coerce.number().int().positive().default(15),
  // A firing alert is repeated at most this often.
  ALERT_COOLDOWN_MINUTES: z.coerce.number().int().positive().default(60),
});

// Credentials are only required for the provider actually selected.
const requiredFor: [
  keyof z.infer<typeof baseSchema>,
  string,
  (keyof z.infer<typeof baseSchema>)[],
][] = [
  ['MESSAGING_PROVIDER', 'whatsapp', ['WHATSAPP_ACCESS_TOKEN', 'WHATSAPP_PHONE_NUMBER_ID']],
  ['EMAIL_PROVIDER', 'resend', ['RESEND_API_KEY', 'EMAIL_FROM']],
  ['CRM_PROVIDER', 'hubspot', ['HUBSPOT_ACCESS_TOKEN']],
];

const configSchema = baseSchema.superRefine((config, ctx) => {
  if (Boolean(config.PUBLIC_BASE_URL) !== Boolean(config.UNSUBSCRIBE_SECRET)) {
    ctx.addIssue({
      code: 'custom',
      path: [config.PUBLIC_BASE_URL ? 'UNSUBSCRIBE_SECRET' : 'PUBLIC_BASE_URL'],
      message: 'PUBLIC_BASE_URL and UNSUBSCRIBE_SECRET must be set together',
    });
  }
  // A simulated failure only makes sense for a dry-run provider; refuse it otherwise so it
  // can't be mistaken for a setting of the real provider.
  for (const [key, provider] of [
    ['DRY_RUN_EMAIL_FAILURE', 'EMAIL_PROVIDER'],
    ['DRY_RUN_WHATSAPP_FAILURE', 'MESSAGING_PROVIDER'],
    ['DRY_RUN_CRM_FAILURE', 'CRM_PROVIDER'],
  ] as const) {
    if (config[key] !== 'none' && config[provider] !== 'dry-run') {
      ctx.addIssue({
        code: 'custom',
        path: [key],
        message: `Only applies when ${provider}=dry-run`,
      });
    }
  }
  if (config.OFFLINE_MODE) {
    for (const provider of ['MESSAGING_PROVIDER', 'EMAIL_PROVIDER', 'CRM_PROVIDER'] as const) {
      if (config[provider] !== 'dry-run') {
        ctx.addIssue({
          code: 'custom',
          path: [provider],
          message: 'Must be dry-run when OFFLINE_MODE=true',
        });
      }
    }
    if (config.ALERT_WEBHOOK_URL && !isLoopbackUrl(config.ALERT_WEBHOOK_URL)) {
      ctx.addIssue({
        code: 'custom',
        path: ['ALERT_WEBHOOK_URL'],
        message: 'Must be unset or a loopback URL when OFFLINE_MODE=true',
      });
    }
  }
  for (const [selector, value, keys] of requiredFor) {
    if (config[selector] !== value) continue;
    for (const key of keys) {
      if (!config[key]) {
        ctx.addIssue({
          code: 'custom',
          path: [key],
          message: `Required when ${selector}=${value}`,
        });
      }
    }
  }
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const result = configSchema.safeParse(env);
  if (!result.success) {
    throw new Error(`Invalid environment configuration:\n${z.prettifyError(result.error)}`);
  }
  return result.data;
}

/** Alert thresholds from the ALERT_* settings. */
export function alertThresholds(config: Config) {
  return {
    queueBacklog: config.ALERT_QUEUE_BACKLOG,
    queueWaitMinutes: config.ALERT_QUEUE_WAIT_MINUTES,
    sendFailures: config.ALERT_SEND_FAILURES,
    windowMinutes: config.ALERT_WINDOW_MINUTES,
  };
}
