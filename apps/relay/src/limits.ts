/**
 * In-memory limits for a single server instance. Running several instances needs a shared
 * store (Postgres) for these; that is recorded as debt in the phase-3 plan.
 */

import { isIPv6 } from "node:net";

/**
 * The key a client IP is limited under. One IPv6 host usually owns a whole /64, so IPv6
 * addresses count per /64; IPv4 (also IPv4-mapped IPv6) counts per address.
 */
export function ipLimitKey(ip: string): string {
  if (!isIPv6(ip)) return ip;
  let v = ip.toLowerCase().split("%")[0]!;
  // A dotted IPv4 tail (::ffff:1.2.3.4, 1::2:3:4:5:6.7.8.9) becomes two hex groups.
  const dotted = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(v);
  if (dotted) {
    const [p, q, r, t] = dotted.slice(1).map(Number) as [number, number, number, number];
    v = v.slice(0, dotted.index) + ((p << 8) | q).toString(16) + ":" + ((r << 8) | t).toString(16);
  }
  const [head = "", tail] = v.split("::");
  const left = head ? head.split(":") : [];
  const right = tail === undefined ? [] : tail ? tail.split(":") : [];
  const groups = (tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill("0"), ...right]).map(
    (g) => parseInt(g, 16),
  );
  // IPv4-mapped (::ffff:a.b.c.d, in any notation) counts as that IPv4 address.
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [x, y] = [groups[6]!, groups[7]!];
    return [x >> 8, x & 255, y >> 8, y & 255].join(".");
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(":")}::/64`;
}

/** Sliding-window counter: allows `limit` hits per key in any `windowMs`. */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys = 100_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Records a hit; returns false when the key is over its limit (the hit is not counted). */
  hit(key: string): boolean {
    const t = this.now();
    const recent = (this.hits.get(key) ?? []).filter((x) => t - x < this.windowMs);
    if (recent.length >= this.limit) {
      this.hits.set(key, recent);
      return false;
    }
    recent.push(t);
    this.hits.set(key, recent);
    if (this.hits.size > this.maxKeys) this.prune(t);
    return true;
  }

  private prune(t: number): void {
    for (const [k, v] of this.hits) {
      if (v.every((x) => t - x >= this.windowMs)) this.hits.delete(k);
    }
    // Still too many live keys (spray attack): drop the oldest half rather than grow forever.
    if (this.hits.size > this.maxKeys) {
      let n = Math.floor(this.hits.size / 2);
      for (const k of this.hits.keys()) {
        if (n-- <= 0) break;
        this.hits.delete(k);
      }
    }
  }
}

/** Short-lived server-side state between two steps of a flow (OPAQUE login, recovery...). */
export class TtlStore<T> {
  private readonly items = new Map<string, { value: T; expires: number }>();

  constructor(
    private readonly ttlMs: number,
    private readonly maxItems = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  /** Returns false when full (the caller answers "try later" instead of growing memory). */
  put(key: string, value: T): boolean {
    const t = this.now();
    if (this.items.size >= this.maxItems) {
      for (const [k, v] of this.items) if (v.expires <= t) this.items.delete(k);
      if (this.items.size >= this.maxItems) return false;
    }
    this.items.set(key, { value, expires: t + this.ttlMs });
    return true;
  }

  /** Single use: the entry is removed whether or not it was still valid. */
  take(key: string): T | undefined {
    const item = this.items.get(key);
    this.items.delete(key);
    if (!item || item.expires <= this.now()) return undefined;
    return item.value;
  }
}
