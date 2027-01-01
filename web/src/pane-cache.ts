export const MAX_PANE_CACHE_SIZE = 16;

/**
 * Bounded in-memory LRU cache backed by a JS Map.
 * - `peek(key)` reads without mutating recency order (safe during React render).
 * - `get(key)` reads and promotes the key to most-recently-used.
 * - `set(key, value)` inserts/promotes and evicts the least-recently-used entry when > maxSize.
 */
export class BoundedLruCache<K, V> {
  readonly maxSize: number;
  private readonly map = new Map<K, V>();

  constructor(maxSize = MAX_PANE_CACHE_SIZE) {
    this.maxSize = Math.max(1, Math.floor(maxSize));
  }

  get size(): number {
    return this.map.size;
  }

  has(key: K): boolean {
    return this.map.has(key);
  }

  peek(key: K): V | undefined {
    return this.map.get(key);
  }

  get(key: K): V | undefined {
    if (!this.map.has(key)) return undefined;
    const value = this.map.get(key)!;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    if (this.map.has(key)) {
      this.map.delete(key);
    }
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next();
      if (oldest.done) break;
      this.map.delete(oldest.value);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }

  clear(): void {
    this.map.clear();
  }

  keys(): IterableIterator<K> {
    return this.map.keys();
  }
}
