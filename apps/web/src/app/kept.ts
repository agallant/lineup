import type { KeyValueStore } from '@lineup/core';

/** Values storage would not take, by the storage they were meant for (one shared map when there is none). */
const refused = new WeakMap<object, Map<string, unknown>>();
const NO_STORE = {};

/**
 * One value kept on the device under a key. When storage is missing or refuses it (a private window, a
 * full device) the value is held for the visit instead, and every screen that reads the key sees it.
 */
export class Kept<T> {
  private readonly held: Map<string, unknown>;

  constructor(
    private readonly store: KeyValueStore | null,
    private readonly key: string,
    /** Makes a usable value of whatever was stored; it gets null when there is nothing. */
    private readonly sanitize: (raw: unknown) => T,
  ) {
    const owner = store ?? NO_STORE;
    this.held = refused.get(owner) ?? new Map<string, unknown>();
    refused.set(owner, this.held);
  }

  /** A fresh copy of the value: changing it changes nothing until it is written. */
  read(): T {
    if (this.held.has(this.key)) return structuredClone(this.held.get(this.key)) as T;
    try {
      return this.sanitize(JSON.parse(this.store?.getItem(this.key) ?? 'null') as unknown);
    } catch {
      return this.sanitize(null);
    }
  }

  /** Forgets the value, stored or held. */
  clear(): void {
    this.held.delete(this.key);
    try {
      this.store?.removeItem(this.key);
    } catch {
      // nothing to do
    }
  }

  write(value: T): void {
    try {
      if (!this.store) throw new Error('no storage');
      this.store.setItem(this.key, JSON.stringify(value));
      this.held.delete(this.key);
    } catch {
      this.held.set(this.key, structuredClone(value));
    }
  }
}
