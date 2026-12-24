import {
  canonicalChordName,
  chartChords,
  getSong,
  guitarFamily,
  songsFor,
  type Chart,
  type KeyValueStore,
} from '@lineup/core';
import type { BestScore } from './scores';
import type { Skill } from './skills';

const KEY = 'lineup.chords-known.v1';

export type ChordInstrument = 'ukulele' | 'guitar';

/** The chords a player ticked (true) or unticked (false) by hand, over what their playing shows. */
export type KnownOverrides = Record<ChordInstrument, Record<string, boolean>>;

/** Accuracy on a song that shows its chords are known (two stars). */
const CLEARED = 0.8;
/** Or a chord strummed this often, this well, wherever it came up. */
const SKILL_NOTES = 16;
const SKILL_ACCURACY = 0.85;

/** The chords marked by hand, kept on this device. */
export class KnownChordStore {
  constructor(private readonly store: KeyValueStore | null) {}

  get(): KnownOverrides {
    const out: KnownOverrides = { ukulele: {}, guitar: {} };
    try {
      const raw = JSON.parse(this.store?.getItem(KEY) ?? 'null') as Record<string, unknown> | null;
      for (const i of ['ukulele', 'guitar'] as const) {
        const marks = raw?.[i];
        if (typeof marks !== 'object' || marks === null) continue;
        for (const [name, v] of Object.entries(marks))
          if (typeof v === 'boolean' && canonicalChordName(name) !== null) out[i][name] = v;
      }
    } catch {
      // damaged or blocked storage: nothing is marked
    }
    return out;
  }

  set(instrument: ChordInstrument, chord: string, known: boolean): void {
    const all = this.get();
    all[instrument][chord] = known;
    try {
      this.store?.setItem(KEY, JSON.stringify(all));
    } catch {
      // storage blocked: the mark is lost, which only changes suggestions
    }
  }
}

/** The chord names in a chart, spelt one way (Bb and A# are one chord). */
export const songChords = (chart: Chart): string[] => [
  ...new Set(chartChords(chart).map((c) => canonicalChordName(c) ?? c)),
];

/**
 * The chords a player can play on an instrument: those of every song cleared with two stars as written,
 * those they strum well anywhere, and the ones they ticked themselves (or not, if they unticked them).
 */
export function knownChords(
  instrument: ChordInstrument,
  entries: readonly { key: string; best: BestScore }[],
  skills: readonly Skill[],
  overrides: KnownOverrides,
): Set<string> {
  const known = new Set<string>();
  for (const { key, best } of entries) {
    const [profileId = '', songId = '', ...variant] = key.split('|');
    const own =
      profileId === 'ukulele-strum' ? 'ukulele' : guitarFamily(profileId) ? 'guitar' : null;
    if (own !== instrument || (best.bestAccuracy ?? best.accuracy) < CLEARED) continue;
    // one phrase, an easier version, other shapes or an untimed run does not show the whole song's chords
    if (variant.some((v) => /^(part\d+|capo\d|easier|mixed|step)$/.test(v))) continue;
    try {
      for (const c of songChords(getSong(songId))) known.add(c);
    } catch {
      // one of the player's own songs, or one this version no longer has
    }
  }
  for (const s of skills) {
    if (s.kind !== 'chord' || s.instrument !== instrument) continue;
    if (s.n >= SKILL_NOTES && s.accuracy >= SKILL_ACCURACY)
      known.add(canonicalChordName(s.name) ?? s.name);
  }
  for (const [name, on] of Object.entries(overrides[instrument])) {
    if (on) known.add(name);
    else known.delete(name);
  }
  return known;
}

export interface ChordSong {
  id: string;
  title: string;
  chords: string[];
}

const chordSongCache = new Map<ChordInstrument, ChordSong[]>();

/** Every built-in chord song (not the exercises) with the chords it needs. */
export function chordSongs(instrument: ChordInstrument): ChordSong[] {
  let list = chordSongCache.get(instrument);
  if (!list) {
    list = songsFor('ukulele-strum')
      .filter((s) => s.category === 'song')
      .map((s) => ({ id: s.id, title: s.chart.meta.title, chords: songChords(s.chart) }))
      .filter((s) => s.chords.length > 0);
    chordSongCache.set(instrument, list);
  }
  return list;
}

/** Songs playable with the chords known, and what each further chord would open. */
export interface ChordUnlocks {
  playable: ChordSong[];
  /** A chord to learn next and the songs that need only it, the one that opens most first. */
  next: { chord: string; songs: ChordSong[] }[];
}

export function chordUnlocks(
  known: ReadonlySet<string>,
  songs: readonly ChordSong[],
  limit = 5,
): ChordUnlocks {
  const playable: ChordSong[] = [];
  const oneAway = new Map<string, ChordSong[]>();
  for (const s of songs) {
    const missing = s.chords.filter((c) => !known.has(c));
    if (missing.length === 0) playable.push(s);
    else if (missing.length === 1)
      oneAway.set(missing[0]!, [...(oneAway.get(missing[0]!) ?? []), s]);
  }
  const next = [...oneAway]
    .map(([chord, list]) => ({ chord, songs: list }))
    .sort((a, b) => b.songs.length - a.songs.length || a.chord.localeCompare(b.chord))
    .slice(0, limit);
  return { playable, next };
}
