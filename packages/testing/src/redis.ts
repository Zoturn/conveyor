import { RedisContainer } from '@testcontainers/redis';

/**
 * A throwaway Redis, handed back as a URL for the same reason Postgres is: this
 * package knows about Docker and nothing about BullMQ or ioredis, so an app can
 * depend on it without it depending back.
 */
export interface StartedRedis {
  url: string;
  stop: () => Promise<void>;
}

export async function startRedis(): Promise<StartedRedis> {
  const container = await new RedisContainer('redis:7-alpine')
    // The same policy as infra/docker-compose.yml, and not a detail. Redis is
    // the queue's storage, so an eviction policy that is allowed to discard
    // keys under memory pressure is allowed to discard jobs. A test running
    // under `allkeys-lru` while production runs under `noeviction` would be
    // testing a system that can silently lose work.
    .withCommand(['redis-server', '--maxmemory-policy', 'noeviction'])
    .start();

  return {
    url: container.getConnectionUrl(),
    stop: async (): Promise<void> => {
      await container.stop();
    },
  };
}
