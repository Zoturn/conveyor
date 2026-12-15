import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Agent, getGlobalDispatcher, setGlobalDispatcher } from 'undici';
import type { ConfigService } from '@nestjs/config';
import type { Env, UploadedRecord } from '@conveyor/contracts';
import { HttpEnrichmentProvider } from './http-enrichment.provider';
import { isEnrichmentFailure } from './record-work';

/**
 * A real HTTP server on a real socket, not a mocked `fetch`.
 *
 * The thing under test is almost entirely about how undici reports what a
 * server did - which error name a stalled response produces, what `code` a
 * refused connection carries. Mocking the HTTP layer would replace exactly the
 * component whose behaviour is in question, and the tests would then pass
 * whether or not the mapping matched reality. A server that really sends a 429
 * costs a few milliseconds and tests the real thing.
 */
let server: http.Server;
let behaviour: (
  request: http.IncomingMessage,
  response: http.ServerResponse,
) => void;

const record: UploadedRecord = {
  email: 'someone@example.test',
  name: 'Someone',
  companyDomain: 'example.test',
};

/** Just enough ConfigService to hand over two values. */
const configFor = (url: string, timeoutMs: number): ConfigService<Env, true> =>
  ({
    get: (key: string) =>
      key === 'ENRICHMENT_API_URL' ? url : timeoutMs,
  }) as unknown as ConfigService<Env, true>;

const providerFor = (timeoutMs = 2_000): HttpEnrichmentProvider => {
  const { port } = server.address() as AddressInfo;

  return new HttpEnrichmentProvider(
    configFor(`http://127.0.0.1:${String(port)}/enrich`, timeoutMs),
  );
};

/** Run the call and return the failure it threw, failing the test if it did not. */
const failureFrom = async (
  call: Promise<unknown>,
): Promise<{ message: string; retriable: boolean }> => {
  try {
    await call;
  } catch (error) {
    if (!isEnrichmentFailure(error)) {
      throw error;
    }

    return { message: error.message, retriable: error.retriable };
  }

  throw new Error('Expected the call to fail, but it succeeded');
};

beforeAll(async () => {
  server = http.createServer((request, response) => {
    behaviour(request, response);
  });

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.closeAllConnections();
    server.close((error) => {
      if (error) {
        reject(error);
      } else {
        resolve();
      }
    });
  });
});

describe('what the provider makes of each kind of answer', () => {
  it('returns the response body when the provider succeeds', async () => {
    behaviour = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ companyName: 'Example', confidence: 0.9 }));
    };

    await expect(providerFor().enrich(record)).resolves.toEqual({
      companyName: 'Example',
      confidence: 0.9,
    });
  });

  it('sends the record as the request body', async () => {
    let received = '';
    behaviour = (request, response) => {
      request.on('data', (chunk: Buffer) => {
        received += chunk.toString();
      });
      request.on('end', () => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{}');
      });
    };

    await providerFor().enrich(record);

    expect(JSON.parse(received)).toEqual({
      email: 'someone@example.test',
      name: 'Someone',
      companyDomain: 'example.test',
    });
  });

  it('treats a rate limit as retriable', async () => {
    behaviour = (_request, response) => {
      response.writeHead(429).end('slow down');
    };

    const failure = await failureFrom(providerFor().enrich(record));

    expect(failure.retriable).toBe(true);
    expect(failure.message).toContain('429');
  });

  it.each([500, 502, 503])(
    'treats %i as retriable',
    async (status) => {
      behaviour = (_request, response) => {
        response.writeHead(status).end('sorry');
      };

      const failure = await failureFrom(providerFor().enrich(record));

      expect(failure.retriable).toBe(true);
      expect(failure.message).toContain(String(status));
    },
  );

  it.each([400, 401, 403, 404, 422])(
    'treats %i as not retriable',
    async (status) => {
      behaviour = (_request, response) => {
        response.writeHead(status).end('no');
      };

      const failure = await failureFrom(providerFor().enrich(record));

      expect(failure.retriable).toBe(false);
      expect(failure.message).toContain(String(status));
    },
  );

  it('does not retry a redirect, which a POST should not have received', async () => {
    behaviour = (_request, response) => {
      response.writeHead(302, { location: '/elsewhere' }).end();
    };

    const failure = await failureFrom(providerFor().enrich(record));

    expect(failure.retriable).toBe(false);
    expect(failure.message).toContain('302');
  });

  it('does not retry a success carrying something that is not JSON', async () => {
    behaviour = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('not json at all');
    };

    const failure = await failureFrom(providerFor().enrich(record));

    // The provider answered promptly and successfully with the wrong thing.
    // Asking again gets the same wrong thing, for money.
    expect(failure.retriable).toBe(false);
    expect(failure.message).toContain('not JSON');
  });

  it('does not retry a success carrying JSON that is not an object', async () => {
    behaviour = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('[1, 2, 3]');
    };

    const failure = await failureFrom(providerFor().enrich(record));

    expect(failure.retriable).toBe(false);
    expect(failure.message).toContain('not a JSON object');
  });
});

describe('what the provider makes of a call that never arrives', () => {
  it('treats a provider that never answers as a retriable timeout', async () => {
    behaviour = () => {
      // Accept the connection, send nothing. This is the failure mode that
      // matters most in practice: a dependency that is up, accepting
      // connections, and not answering.
    };

    const failure = await failureFrom(providerFor(150).enrich(record));

    expect(failure.retriable).toBe(true);
    expect(failure.message).toContain('150ms');
  }, 15_000);

  it('treats a response that stalls mid-body as a retriable timeout', async () => {
    behaviour = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"partial":');
      // Headers arrived, so `headersTimeout` is already satisfied. Only
      // `bodyTimeout` catches this, which is why both are set.
    };

    const failure = await failureFrom(providerFor(150).enrich(record));

    expect(failure.retriable).toBe(true);
  }, 15_000);

  it('treats a refused connection as retriable', async () => {
    // Port 1 on loopback: privileged, and nothing is listening on it.
    const provider = new HttpEnrichmentProvider(
      configFor('http://127.0.0.1:1/enrich', 2_000),
    );

    const failure = await failureFrom(provider.enrich(record));

    expect(failure.retriable).toBe(true);
    expect(failure.message).toContain('Could not reach the provider');
  }, 15_000);

  it('treats a connection dropped mid-response as retriable', async () => {
    behaviour = (_request, response) => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{"partial":');
      response.destroy();
    };

    const failure = await failureFrom(providerFor().enrich(record));

    // A body that stops arriving is a transport problem, not a content one -
    // from here it looks exactly like unparseable JSON, and classifying it as
    // such would permanently fail a record over a dropped socket.
    expect(failure.retriable).toBe(true);
  }, 15_000);
});

describe('the connection pool', () => {
  it('does not stall on an error body nobody read', async () => {
    // What `body.dump()` buys.
    //
    // undici hands back a readable body whatever the status was, and a
    // connection cannot be handed on until that body has been consumed. With
    // one connection in the pool and the dump removed, this test does not
    // merely open extra sockets - it times out at 20s, because every call after
    // the first is waiting for a connection still holding an error page nobody
    // read. That is the failure this asserts against, and it was confirmed by
    // removing the dump and watching it happen.
    //
    // Two things this does *not* claim, both learned the same way. A short
    // error body proves nothing: it is already in the socket buffer when undici
    // hands it over, so the connection is free whether or not anyone reads it,
    // and the first version of this test passed with the dump removed. And
    // dumping does not buy reuse - the server still sees a fresh connection per
    // call here. It buys not deadlocking, which is the part that matters.
    const previous = getGlobalDispatcher();
    const agent = new Agent({ connections: 1, pipelining: 1 });
    setGlobalDispatcher(agent);

    try {
      const bigBody = 'x'.repeat(5 * 1024 * 1024);
      behaviour = (_request, response) => {
        response.writeHead(503).end(bigBody);
      };

      const provider = providerFor(2_000);
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const failure = await failureFrom(provider.enrich(record));
        expect(failure.retriable).toBe(true);
      }

      // And the pool is still usable afterwards, on that same connection.
      behaviour = (_request, response) => {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      };

      await expect(provider.enrich(record)).resolves.toEqual({ ok: true });
    } finally {
      setGlobalDispatcher(previous);
      await agent.close();
    }
  }, 20_000);
});
