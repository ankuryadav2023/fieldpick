// Keeps full tool results in memory for a short time, so the agent can read more fields
// from a result without the tool being run again.

import { randomBytes } from 'node:crypto';

export class ResultCache {
  constructor({ ttlMs = 5 * 60 * 1000, maxChars = 50_000_000, now = Date.now } = {}) {
    this.ttlMs = ttlMs;
    this.maxChars = maxChars;
    this.now = now;
    this.entries = new Map(); // handle -> { result, tool, size, expires }; oldest first
    this.total = 0;
  }

  /** Stores a result and returns its handle, or null when it is too big to keep. */
  put(result, { tool, size }) {
    this.sweep();
    if (size > this.maxChars) return null;
    while (this.total + size > this.maxChars && this.entries.size) this.drop(this.entries.keys().next().value);
    const handle = `r_${randomBytes(3).toString('hex')}`;
    this.entries.set(handle, { result, tool, size, expires: this.now() + this.ttlMs });
    this.total += size;
    // Free it when its time is up, even if nothing else touches the cache until then.
    setTimeout(() => this.sweep(), this.ttlMs + 50).unref?.();
    return handle;
  }

  get(handle) {
    this.sweep();
    return this.entries.get(handle);
  }

  drop(handle) {
    const e = this.entries.get(handle);
    if (!e) return;
    this.total -= e.size;
    this.entries.delete(handle);
  }

  sweep() {
    const t = this.now();
    for (const [handle, e] of this.entries) if (e.expires <= t) this.drop(handle);
  }
}
