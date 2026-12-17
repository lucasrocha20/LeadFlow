// OFFLINE_MODE: a runtime guarantee that LeadFlow makes no request outside this machine.
// Config validation already refuses real providers and remote alert URLs in offline mode; this
// guard also blocks any fetch() to a non-loopback host, so a future code path can't slip
// through. fetch() is the only HTTP client the application uses (Postgres and Redis use their
// own TCP protocols and are configured to local services by DATABASE_URL/REDIS_URL).

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

export class OfflineNetworkError extends Error {
  override name = 'OfflineNetworkError';
}

export function isLoopbackUrl(url: string | URL): boolean {
  try {
    const { hostname } = new URL(url);
    return LOOPBACK_HOSTS.has(hostname) || /^127\.\d+\.\d+\.\d+$/.test(hostname);
  } catch {
    return false;
  }
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

/** Wraps `fetch` so only loopback requests go through; anything else throws. */
export function offlineFetch(inner: typeof fetch): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    if (!isLoopbackUrl(url)) {
      let target = '(invalid URL)';
      try {
        target = new URL(url).origin;
      } catch {
        // keep the placeholder
      }
      throw new OfflineNetworkError(
        `OFFLINE_MODE blocked a request to ${target}; ` + 'only loopback addresses are allowed',
      );
    }
    return inner(input, init);
  };
}

/** Replaces the global fetch for the rest of the process (server, worker). Idempotent. */
export function installOfflineFetchGuard(): void {
  const current = globalThis.fetch as typeof fetch & { offlineGuard?: true };
  if (current.offlineGuard) return;
  globalThis.fetch = Object.assign(offlineFetch(current), { offlineGuard: true as const });
}
