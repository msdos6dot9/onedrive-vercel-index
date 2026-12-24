import Redis from 'ioredis'

interface CacheEntry {
  value: string
  expiresAt: number
}

const memoryCache = new Map<string, CacheEntry>()

let redisClient: Redis | null = null
let redisDisabled = false

function getRedisClient(): Redis | null {
  const redisUrl = process.env.REDIS_URL
  if (!redisUrl || redisDisabled) {
    return null
  }
  if (!redisClient) {
    try {
      redisClient = new Redis(redisUrl, {
        lazyConnect: true,
        maxRetriesPerRequest: 1,
        connectTimeout: 3000,
        enableOfflineQueue: false,
      })
      redisClient.on('error', err => {
        console.warn('[b2Cache] Redis error, falling back to in-memory cache:', err?.message || err)
      })
    } catch (err: any) {
      console.warn('[b2Cache] Failed to initialize Redis, using in-memory cache:', err?.message || err)
      redisDisabled = true
      return null
    }
  }
  return redisClient
}

function getMemoryValue<T>(key: string): T | null {
  const entry = memoryCache.get(key)
  if (!entry) return null
  if (Date.now() > entry.expiresAt) {
    memoryCache.delete(key)
    return null
  }
  try {
    return JSON.parse(entry.value) as T
  } catch {
    memoryCache.delete(key)
    return null
  }
}

function setMemoryValue<T>(key: string, value: T, ttlSeconds: number): void {
  if (ttlSeconds <= 0) return
  // Bound memory cache size defensively for long-lived instances.
  if (memoryCache.size > 100) {
    const firstKey = memoryCache.keys().next().value
    if (firstKey) memoryCache.delete(firstKey)
  }
  memoryCache.set(key, {
    value: JSON.stringify(value),
    expiresAt: Date.now() + ttlSeconds * 1000,
  })
}

export async function cacheGetJson<T>(key: string): Promise<T | null> {
  const client = getRedisClient()
  if (client) {
    try {
      if (client.status === 'wait') {
        await client.connect()
      }
      const raw = await client.get(key)
      if (raw) {
        return JSON.parse(raw) as T
      }
      return null
    } catch {
      // Fall back to in-memory cache when Redis is unreachable.
    }
  }
  return getMemoryValue<T>(key)
}

export async function cacheSetJson<T>(key: string, value: T, ttlSeconds: number): Promise<void> {
  if (ttlSeconds <= 0) return
  setMemoryValue(key, value, ttlSeconds)

  const client = getRedisClient()
  if (client) {
    try {
      if (client.status === 'wait') {
        await client.connect()
      }
      await client.set(key, JSON.stringify(value), 'EX', ttlSeconds)
    } catch {
      // Already stored in memory cache.
    }
  }
}

export async function cacheDel(key: string): Promise<void> {
  memoryCache.delete(key)
  const client = getRedisClient()
  if (client) {
    try {
      if (client.status === 'wait') {
        await client.connect()
      }
      await client.del(key)
    } catch {
      // Ignore cleanup failures.
    }
  }
}
