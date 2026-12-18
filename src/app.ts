import { randomUUID } from 'node:crypto';
import { STATUS_CODES } from 'node:http';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyError } from 'fastify';
import type { Redis } from 'ioredis';
import type { CaptureLead } from './capture/captureLead.js';
import type { FormAdapter } from './capture/types.js';
import type { CrmWebhook } from './crm/webhook.js';
import type { HandleInbound } from './inbound/handleInbound.js';
import type { ReplyAdapter } from './inbound/types.js';
import { loggerOptions, type LoggerConfig } from './logger.js';
import { adminRoutes, type AdminDeps } from './routes/admin.js';
import { healthRoutes, type ReadinessCheck } from './routes/health.js';
import { crmRoutes } from './routes/crm.js';
import { replyRoutes } from './routes/replies.js';
import { unsubscribeRoutes, type UnsubscribeDeps } from './routes/unsubscribe.js';
import { webhookRoutes } from './routes/webhooks.js';

export interface AppDeps {
  config: LoggerConfig & { TRUST_PROXY?: boolean | number | string };
  /** Per-IP request limit; counters live in Redis when given (shared by all API instances). */
  rateLimit?: { perMinute: number; redis?: Redis };
  readinessChecks: Record<string, ReadinessCheck>;
  formAdapters: Record<string, FormAdapter>;
  captureLead: CaptureLead;
  replyAdapters: Record<string, ReplyAdapter>;
  handleInbound: HandleInbound;
  whatsappVerifyToken?: string;
  /** Unsubscribe pages are only served when configured. */
  unsubscribe?: UnsubscribeDeps;
  /** CRM → LeadFlow webhook; only served when configured. */
  crmWebhook?: { webhook: CrmWebhook; publicBaseUrl: string };
  /** Admin API and queue UI under /admin; only served when configured (ADMIN_TOKEN). */
  admin?: AdminDeps;
}

// A hop count trusts that many proxies; Fastify accepts numbers but its types don't.
function trustProxy(value: boolean | number | string | undefined) {
  return typeof value === 'number'
    ? (_address: string, hop: number) => hop < value
    : (value ?? false);
}

export async function buildApp(deps: AppDeps) {
  const app = Fastify({
    logger: loggerOptions(deps.config),
    // Unique across processes and restarts: it becomes the workflow correlation id of what a
    // request starts (ADR 0011). Incoming X-Request-Id headers are not trusted.
    genReqId: () => randomUUID(),
    trustProxy: trustProxy(deps.config.TRUST_PROXY),
  });

  // Baseline headers on every response. The API serves JSON to other servers, plus two small
  // HTML surfaces (unsubscribe pages, Bull Board): never frame them (clickjacking a one-click
  // unsubscribe), never sniff content types, and never leak a tokenized URL as a Referer.
  // Routes with stricter needs (the unsubscribe page's CSP) set their own; those are kept.
  const baselineHeaders = {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'DENY',
    'content-security-policy': "frame-ancestors 'none'",
    'referrer-policy': 'no-referrer',
  };
  app.addHook('onSend', async (_request, reply) => {
    for (const [name, value] of Object.entries(baselineHeaders)) {
      if (!reply.hasHeader(name)) reply.header(name, value);
    }
  });

  // Server errors are logged in full but answered generically: their messages can carry
  // database details or personal data, and webhook callers are third parties.
  app.setErrorHandler((err: FastifyError, request, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) {
      request.log.error({ err }, 'request failed');
      return reply.code(status).send({ error: 'internal_error', requestId: request.id });
    }
    // Client errors (malformed JSON, body too large, rate limited…) describe the request, not
    // the server: answered in Fastify's usual shape.
    return reply.code(status).send({
      statusCode: status,
      ...(err.code && { code: err.code }),
      error: STATUS_CODES[status] ?? 'Error',
      message: err.message,
    });
  });

  if (deps.rateLimit && deps.rateLimit.perMinute > 0) {
    await app.register(rateLimit, {
      max: deps.rateLimit.perMinute,
      timeWindow: 60_000,
      redis: deps.rateLimit.redis,
      nameSpace: 'leadflow:ratelimit:',
      // If Redis is down, let requests through rather than rejecting webhooks.
      skipOnError: true,
      // Load balancer health checks.
      allowList: (request) => request.url === '/health' || request.url.startsWith('/health/'),
    });
  }

  await app.register(healthRoutes, { checks: deps.readinessChecks });
  await app.register(webhookRoutes, {
    formAdapters: deps.formAdapters,
    captureLead: deps.captureLead,
  });
  await app.register(replyRoutes, {
    replyAdapters: deps.replyAdapters,
    handleInbound: deps.handleInbound,
    whatsappVerifyToken: deps.whatsappVerifyToken,
  });
  if (deps.unsubscribe) {
    await app.register(unsubscribeRoutes, { unsubscribe: deps.unsubscribe });
  }
  if (deps.crmWebhook) {
    await app.register(crmRoutes, deps.crmWebhook);
  }
  if (deps.admin) {
    await app.register(adminRoutes, { ...deps.admin, prefix: '/admin' });
  }

  return app;
}
