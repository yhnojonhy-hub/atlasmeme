/**
 * Cache em memória com TTL por chave. Suficiente para um único processo (piloto).
 * Em produção com várias réplicas, troque por Redis mantendo esta interface.
 */
type Entry<T> = { value: T; fetchedAt: string; expiresAt: number };
export type CacheStamp = { fetchedAt: string; hit: boolean; ttlMs: number };

const store = new Map<string, Entry<unknown>>();
const pending = new Map<string, Promise<Entry<unknown>>>();

export async function cached<T>(
  key: string,
  ttlMs: number,
  loader: () => Promise<T>,
): Promise<{ value: T } & CacheStamp> {
  const hit = store.get(key) as Entry<T> | undefined;
  if (hit && hit.expiresAt > Date.now()) return { value: hit.value, fetchedAt: hit.fetchedAt, ttlMs, hit: true };
  let load = pending.get(key) as Promise<Entry<T>> | undefined;
  const shared = !!load;
  if (!load) {
    load = Promise.resolve().then(loader).then((value) => {
      const readTime = Date.now();
      const entry = { value, fetchedAt: new Date(readTime).toISOString(), expiresAt: readTime + ttlMs };
      if (pending.get(key) === load) store.set(key, entry);
      return entry;
    }).finally(() => { if (pending.get(key) === load) pending.delete(key); });
    pending.set(key, load);
  }
  const entry = await load;
  return { value: entry.value, fetchedAt: entry.fetchedAt, ttlMs, hit: shared };
}

export function invalidate(prefix: string) {
  for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
  for (const k of pending.keys()) if (k.startsWith(prefix)) pending.delete(k);
}

export const TTL = {
  price: 10_000,
  pairs: 15_000,
  mint: 5 * 60_000,
  health: 30_000,
} as const;
