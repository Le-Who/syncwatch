import { getRedisClient } from "./redis-rate-limit";

const localLeases = new Map<string, Promise<void>>();

export async function acquireHydrationLease(roomId: string) {
  const redis = getRedisClient();
  if (!redis) {
    while (localLeases.has(roomId)) await localLeases.get(roomId);
    const { promise, resolve } = Promise.withResolvers<void>();
    localLeases.set(roomId, promise);
    return {
      token: undefined,
      current: async () => localLeases.get(roomId) === promise,
      release: async () => {
        if (localLeases.get(roomId) === promise) localLeases.delete(roomId);
        resolve();
      },
    };
  }

  const key = "hydrate_lock:" + roomId;
  const token = crypto.randomUUID();
  const deadline = Date.now() + 12_000;
  while ((await redis.set(key, token, "PX", 12_000, "NX")) !== "OK") {
    if (Date.now() >= deadline) throw new Error("Room hydration is busy");
    await new Promise((resolve) =>
      setTimeout(resolve, 50 + Math.random() * 50),
    );
  }
  return {
    token,
    current: async () => (await redis.get(key)) === token,
    release: async () => {
      await redis
        .eval(
          'if redis.call("GET", KEYS[1]) == ARGV[1] then return redis.call("DEL", KEYS[1]) end',
          1,
          key,
          token,
        )
        .catch((error) => console.error("Failed to release room lease", error));
    },
  };
}
