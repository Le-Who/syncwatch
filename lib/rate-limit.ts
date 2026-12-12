interface RateLimitRecord {
  count: number;
  resetTime: number;
}

export interface InMemoryRateLimiter {
  check(identifier: string, limit: number, windowMs: number): boolean;
}

export function createInMemoryRateLimiter(options?: {
  now?: () => number;
  maxKeys?: number;
}): InMemoryRateLimiter {
  const now = options?.now ?? (() => Date.now());
  const maxKeys = options?.maxKeys ?? 10_000;
  const records = new Map<string, RateLimitRecord>();

  let earliestReset = Infinity;

  function removeExpired(currentTime: number) {
    if (currentTime < earliestReset) return;
    earliestReset = Infinity;
    for (const [key, record] of records) {
      if (record.resetTime <= currentTime) records.delete(key);
      else earliestReset = Math.min(earliestReset, record.resetTime);
    }
  }

  return {
    check(identifier, limit, windowMs) {
      const currentTime = now();
      const record = records.get(identifier);

      if (!record || record.resetTime <= currentTime) {
        if (!record && records.size >= maxKeys) {
          removeExpired(currentTime);
          if (records.size >= maxKeys) {
            const oldest = records.keys().next();
            if (!oldest.done) records.delete(oldest.value);
          }
        }
        records.delete(identifier);
        const resetTime = currentTime + windowMs;
        earliestReset = Math.min(earliestReset, resetTime);
        records.set(identifier, { count: 1, resetTime });
        return true;
      }

      if (record.count >= limit) return false;
      record.count++;
      return true;
    },
  };
}

const defaultLimiter = createInMemoryRateLimiter();

export function checkRateLimit(
  ip: string,
  limit: number = 20,
  windowMs: number = 60_000,
): boolean {
  return defaultLimiter.check(ip, limit, windowMs);
}

type HeaderSource = Pick<Headers, "get"> | Record<string, unknown>;

function readHeader(headers: HeaderSource, name: string): string | undefined {
  if (typeof (headers as Pick<Headers, "get">).get === "function") {
    return (headers as Pick<Headers, "get">).get(name) ?? undefined;
  }
  const value = (headers as Record<string, unknown>)[name];
  if (Array.isArray(value)) return String(value[0]);
  return typeof value === "string" ? value : undefined;
}

export function getClientIp(
  headers: HeaderSource,
  directAddress: string = "unknown",
): string {
  if (process.env.TRUST_PROXY === "true") {
    const forwardedFor = readHeader(headers, "x-forwarded-for");
    const firstAddress = forwardedFor?.split(",", 1)[0]?.trim();
    if (firstAddress) return firstAddress;
  }
  return directAddress || "unknown";
}

export function getAppRouteClientIp(headers: HeaderSource): string {
  return getClientIp(
    headers,
    readHeader(headers, "x-syncwatch-client-ip") || "unknown",
  );
}
