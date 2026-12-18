import net from 'node:net';

/**
 * A TCP proxy in front of the test PostgreSQL, so a test can make the database unreachable,
 * unresponsive or drop its connections for one engine only (the rest of the suite keeps its
 * own direct connections). Faults happen at the network level, as clients see real outages.
 */
export interface PgProxy {
  /** DATABASE_URL pointing at the proxy. */
  url: string;
  /** Outage: existing connections are reset and new ones refused, until `up()`. */
  down(): void;
  /** Network stall: bytes stop flowing in both directions (connections stay open), until `up()`. */
  hang(): void;
  /** Back to normal: new connections accepted, stalled ones flow again. */
  up(): void;
  /** Resets every open connection (as a server restart or a network blip does), stays up. */
  reset(): void;
  /** Connections currently open through the proxy. */
  connections(): number;
  close(): Promise<void>;
}

export async function startPgProxy(databaseUrl: string): Promise<PgProxy> {
  const target = new URL(databaseUrl);
  const pairs = new Set<[net.Socket, net.Socket]>();
  let mode: 'up' | 'down' | 'hang' = 'up';

  const server = net.createServer((client) => {
    if (mode === 'down') {
      client.resetAndDestroy();
      return;
    }
    const upstream = net.connect(Number(target.port || 5432), target.hostname);
    const pair: [net.Socket, net.Socket] = [client, upstream];
    pairs.add(pair);
    const close = () => {
      pairs.delete(pair);
      if (!client.destroyed) client.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    client.on('error', close).on('close', close);
    upstream.on('error', close).on('close', close);
    forward(client, upstream);
    forward(upstream, client);
  });

  /** Forwards bytes, holding them back (in order) while the proxy is stalled. */
  const held: (() => void)[] = [];
  function forward(from: net.Socket, to: net.Socket) {
    from.on('data', (chunk: Buffer) => {
      if (mode === 'hang') held.push(() => to.destroyed || to.write(chunk));
      else to.write(chunk);
    });
  }
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  const url = new URL(databaseUrl);
  url.hostname = '127.0.0.1';
  url.port = String(port);

  const resetAll = () => {
    for (const [client, upstream] of [...pairs]) {
      client.resetAndDestroy();
      upstream.destroy();
    }
  };

  return {
    url: url.toString(),
    down() {
      mode = 'down';
      resetAll();
    },
    hang() {
      mode = 'hang';
    },
    up() {
      mode = 'up';
      for (const flush of held.splice(0)) flush();
    },
    reset: resetAll,
    connections: () => pairs.size,
    async close() {
      resetAll();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
