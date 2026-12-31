type RedisLike = {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, mode: string, ttl: number): Promise<unknown>;
  del(key: string): Promise<unknown>;
};

let clientPromise: Promise<RedisLike | null> | null = null;

async function connectRedis(): Promise<RedisLike | null> {
  const url = String(process.env.REDIS_URL || '').trim();
  if (!url) return null;
  try {
    const imported = await import('ioredis');
    const Redis = imported.default as unknown as new (
      url: string,
      options: { maxRetriesPerRequest: number; lazyConnect: boolean }
    ) => RedisLike & { connect(): Promise<void> };
    const client = new Redis(url, { maxRetriesPerRequest: 2, lazyConnect: true });
    await client.connect();
    return client;
  } catch (error) {
    console.error('[redis] session store unavailable', error);
    return null;
  }
}

export async function getRedis(): Promise<RedisLike | null> {
  if (!clientPromise) clientPromise = connectRedis();
  return clientPromise;
}

export function redisSessionKey(token: string): string {
  return `checkout:session:${token}`;
}
