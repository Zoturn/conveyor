import net from 'node:net';

/** A forwarder that can be shut and reopened on the same address. */
export interface TcpGate {
  /** The address to point a client at, in place of the real one. */
  readonly url: string;
  /** Refuse new connections and drop every open one. */
  close: () => Promise<void>;
  /** Accept connections again, on the same port. */
  open: () => Promise<void>;
  /** Tear the gate down for good. */
  stop: () => Promise<void>;
}

/**
 * A TCP forwarder a test can shut and reopen, standing in front of a real
 * dependency.
 *
 * This exists because "the dependency is unreachable, then it comes back" is
 * otherwise hard to stage honestly. Stopping the container is one-way;
 * restarting it changes the mapped port and gives no window to observe while
 * it is down; and mocking the client would test the mock rather than the
 * reconnect behaviour that is the whole point. Putting a socket this test
 * controls in the path makes both transitions exact: `close()` means the next
 * connection is refused, by the operating system, for real.
 *
 * It is deliberately dumb - no buffering, no protocol awareness. Redis traffic
 * is just bytes to it.
 */
export async function tcpGate(target: string): Promise<TcpGate> {
  const { hostname, port } = new URL(target);
  const live = new Set<net.Socket>();

  const server = net.createServer((client) => {
    const upstream = net.createConnection({
      host: hostname,
      port: Number(port),
    });

    live.add(client);
    live.add(upstream);

    client.pipe(upstream);
    upstream.pipe(client);

    const drop = (socket: net.Socket) => (): void => {
      live.delete(socket);
      socket.destroy();
    };

    // Both directions, and errors as well as ends: a socket destroyed from the
    // other side emits `error` (ECONNRESET), and an unhandled `error` on a
    // socket takes the whole test process down with it.
    client.on('close', drop(upstream));
    upstream.on('close', drop(client));
    client.on('error', drop(client));
    upstream.on('error', drop(upstream));
  });

  const listen = async (on: number): Promise<void> =>
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(on, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });

  await listen(0);

  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('The gate did not get a TCP address');
  }
  const assigned = address.port;

  return {
    url: `redis://127.0.0.1:${String(assigned)}`,

    close: async (): Promise<void> => {
      // Existing connections are dropped as well as the listener closed.
      // Closing the listener alone would leave the client's established
      // connection working, and the client would never notice anything.
      for (const socket of live) {
        socket.destroy();
      }
      live.clear();

      await new Promise<void>((resolve) =>
        server.close(() => {
          resolve();
        }),
      );
    },

    open: async (): Promise<void> => {
      // The same port, so the client reconnects to the address it was given.
      await listen(assigned);
    },

    stop: async (): Promise<void> => {
      for (const socket of live) {
        socket.destroy();
      }
      live.clear();

      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();

          return;
        }
        server.close(() => {
          resolve();
        });
      });
    },
  };
}
