import type { KeyValueStore } from '@lineup/core';

const KEY = 'lineup.capo.v1';
const MAX_SONGS = 300;

/** The easier shapes chosen for a song: the capo's fret, and whether a capo is really on. */
export interface CapoChoice {
  capo: number;
  /** With one the song sounds as written; without, that many semitones lower. */
  on: boolean;
}

/** A choice as a menu value, "c3" (capo on) or "n3" (no capo), and back; "" is as written. */
export const capoValue = (c: CapoChoice | null): string =>
  c ? `${c.on ? 'c' : 'n'}${c.capo}` : '';

export function parseCapo(value: unknown): CapoChoice | null {
  const m = typeof value === 'string' ? /^([cn])([1-7])$/.exec(value) : null;
  return m ? { on: m[1] === 'c', capo: Number(m[2]) } : null;
}

/** The shapes chosen per song and instrument, kept on this device. */
export class CapoStore {
  private memory: Record<string, string> = {};

  constructor(private readonly store: KeyValueStore | null) {}

  get(profileId: string, songId: string): CapoChoice | null {
    return parseCapo(this.read()[`${profileId}|${songId}`]);
  }

  set(profileId: string, songId: string, choice: CapoChoice | null): void {
    const key = `${profileId}|${songId}`;
    const others = Object.entries(this.read()).filter(([k]) => k !== key);
    const next = choice ? [...others, [key, capoValue(choice)] as const] : others;
    this.memory = Object.fromEntries(next.slice(-MAX_SONGS));
    try {
      this.store?.setItem(KEY, JSON.stringify(this.memory));
    } catch {
      // storage blocked: the choice lasts for this visit
    }
  }

  private read(): Record<string, string> {
    try {
      const raw = JSON.parse(this.store?.getItem(KEY) ?? 'null') as unknown;
      if (typeof raw !== 'object' || raw === null) return this.memory;
      return Object.fromEntries(
        Object.entries(raw as Record<string, unknown>).filter(
          (e): e is [string, string] => parseCapo(e[1]) !== null,
        ),
      );
    } catch {
      return this.memory;
    }
  }
}
