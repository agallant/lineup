import type { KeyValueStore } from '@lineup/core';
import { Kept } from './kept';

const KEY = 'lineup.run.v1';
/** A run left alone this long is over: the bar must not greet the player days later. */
const STALE_MS = 6 * 3600 * 1000;

/** One thing to do in a run: a song or a round, opened by its route. */
export interface RunItem {
  href: string;
  title: string;
  /** What it is for: "Warm-up", "New song"... */
  label: string;
  /** The profile a finished play must be on to count for this item. */
  profileId: string;
  /** The song that must be played, or null when any will do (a round of ear training). */
  songId: string | null;
  /** The best accuracy played while on this item, or null when nothing has been finished. */
  accuracy: number | null;
  /** How many goes at it are planned, and how many have been finished. */
  times: number;
  plays: number;
}

/** A setlist or a practice session being played through, item by item. */
export interface Run {
  kind: 'setlist' | 'session';
  title: string;
  /** ISO time it began, which also tells one run from another. */
  at: string;
  index: number;
  items: RunItem[];
}

function sanitize(raw: unknown): Run | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const r = raw as Record<string, unknown>;
  if (r['kind'] !== 'setlist' && r['kind'] !== 'session') return null;
  if (typeof r['title'] !== 'string' || typeof r['at'] !== 'string') return null;
  if (!Array.isArray(r['items'])) return null;
  const items: RunItem[] = [];
  for (const x of r['items'] as unknown[]) {
    if (typeof x !== 'object' || x === null) return null;
    const e = x as Record<string, unknown>;
    // only routes of this app: a restored backup must not be able to send the player elsewhere
    if (typeof e['href'] !== 'string' || !e['href'].startsWith('#/')) return null;
    if (typeof e['title'] !== 'string' || typeof e['label'] !== 'string') return null;
    if (typeof e['profileId'] !== 'string') return null;
    if (typeof e['songId'] !== 'string' && e['songId'] !== null) return null;
    const a = e['accuracy'];
    const count = (v: unknown, least: number): number =>
      typeof v === 'number' && Number.isInteger(v) && v >= least && v < 1000 ? v : least;
    items.push({
      href: e['href'],
      title: e['title'],
      label: e['label'],
      profileId: e['profileId'],
      songId: e['songId'],
      accuracy: typeof a === 'number' && a >= 0 && a <= 1 ? a : null,
      times: count(e['times'], 1),
      plays: count(e['plays'], 0),
    });
  }
  const index = r['index'];
  if (typeof index !== 'number' || !Number.isInteger(index) || !items[index]) return null;
  return { kind: r['kind'], title: r['title'], at: r['at'], index, items };
}

/** The run in progress, kept on the device so a reload does not lose the place. */
export class RunStore {
  private readonly kept: Kept<Run | null>;

  constructor(store: KeyValueStore | null) {
    this.kept = new Kept(store, KEY, sanitize);
  }

  get(now = new Date()): Run | null {
    const run = this.kept.read();
    return run && now.getTime() - new Date(run.at).getTime() < STALE_MS ? run : null;
  }

  start(run: Pick<Run, 'kind' | 'title' | 'items'>, now = new Date()): Run | null {
    if (run.items.length === 0) return null;
    return this.write({ ...run, at: now.toISOString(), index: 0 });
  }

  /** A finished play: it counts for the current item when it was that song in that game. */
  played(
    play: { profileId: string; songId: string; accuracy: number },
    now = new Date(),
  ): Run | null {
    const run = this.get(now);
    const item = run?.items[run.index];
    if (!run || !item || item.profileId !== play.profileId) return run;
    if (item.songId !== null && item.songId !== play.songId) return run;
    item.accuracy = Math.max(item.accuracy ?? 0, play.accuracy);
    item.plays++;
    return this.write(run);
  }

  /** Moves to another item; null (nothing changed) past either end. */
  go(by: -1 | 1, now = new Date()): Run | null {
    const run = this.get(now);
    if (!run?.items[run.index + by]) return null;
    return this.write({ ...run, index: run.index + by });
  }

  end(): void {
    this.kept.clear();
  }

  private write(run: Run): Run {
    this.kept.write(run);
    return run;
  }
}
