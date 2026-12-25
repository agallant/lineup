import {
  POP_FAVORITES,
  guitarFamily,
  hashSeed,
  rateChart,
  songsFor,
  chartEnd,
  type Chart,
} from '@lineup/core';
import { COURSES, type CourseStep } from './courses';
import { songChords } from './known-chords';
import { dayKey, starsFor } from './progress';
import { isPlainVariant, starsBySong } from './scoreboard';
import type { BestScore } from './scores';

type Entries = readonly { key: string; best: BestScore }[];

/** A song with what choosing between songs needs. */
export interface RatedSong {
  id: string;
  title: string;
  category: 'song' | 'exercise' | 'flute';
  rating: number;
  seconds: number;
  chords: string[];
}

/** Works out what choosing between songs needs. */
export const rateSong = (s: {
  id: string;
  chart: Chart;
  category: RatedSong['category'];
}): RatedSong => ({
  id: s.id,
  title: s.chart.meta.title,
  category: s.category,
  rating: rateChart(s.chart).score,
  seconds: chartEnd(s.chart),
  chords: songChords(s.chart),
});

const cache = new Map<string, RatedSong[]>();

/** A profile's songs with what choosing between them needs, worked out once. */
export function ratedSongs(profileId: string): RatedSong[] {
  let list = cache.get(profileId);
  if (!list) {
    list = songsFor(profileId).map(rateSong);
    cache.set(profileId, list);
  }
  return list;
}

/**
 * The steps a beginner on an instrument starts with. The guitar's own path is barre and power chords, so
 * a new guitarist begins with the same open chords as the ukulele.
 */
export const firstPath = (profileId: string): readonly CourseStep[] =>
  COURSES.find((c) => c.profileId === (guitarFamily(profileId) ? 'ukulele-strum' : profileId))
    ?.steps ?? [];

/** The difficulty a player is at in a game: the middle of the three hardest songs they have two stars on. */
export function playerLevel(profileId: string, entries: Entries): number | null {
  const stars = starsBySong(entries, profileId, true);
  const cleared = ratedSongs(profileId)
    .filter((s) => (stars.get(s.id) ?? 0) >= 2)
    .map((s) => s.rating)
    .sort((a, b) => b - a)
    .slice(0, 3);
  return cleared.length ? cleared[cleared.length >> 1]! : null;
}

export interface Suggestion {
  profileId: string;
  songId: string;
  title: string;
  rating: number;
  seconds: number;
  /** Why this one, in a few words. */
  why: string;
}

export interface SuggestOptions {
  /** The chords the player knows; only used for chord songs. */
  known?: ReadonlySet<string>;
  /** Songs not to suggest (already in the session, or on the shelf). */
  skip?: ReadonlySet<string>;
  /** Leave out songs longer than this. */
  maxSeconds?: number;
  now?: Date;
}

/**
 * The next song for a player in one game: one they nearly cleared, or a new one about half a step above
 * where they are that asks for at most a chord or so they do not know. Equal choices take turns by the
 * day, so the suggestion is steady within a day and fresh the next.
 */
export function suggestSong(
  profileId: string,
  entries: Entries,
  o: SuggestOptions = {},
): Suggestion | null {
  const now = o.now ?? new Date();
  const level = playerLevel(profileId, entries);
  const all = ratedSongs(profileId);
  const pick = (s: RatedSong, why: string): Suggestion => ({
    profileId,
    songId: s.id,
    title: s.title,
    rating: s.rating,
    seconds: s.seconds,
    why,
  });
  const allowed = (s: RatedSong): boolean =>
    !o.skip?.has(s.id) && (o.maxSeconds === undefined || s.seconds <= o.maxSeconds);
  const stars = starsBySong(entries, profileId, true);
  if (level === null && !(o.known && o.known.size > 2)) {
    // nothing cleared yet: the learning path knows best where to begin
    for (const step of firstPath(profileId)) {
      const s = all.find((x) => x.id === step.songId);
      if (s && allowed(s) && (stars.get(s.id) ?? 0) < 2) return pick(s, step.focus);
    }
  }
  // the best whole-song accuracy so far on each song, to tell "nearly there" from "new"
  const reached = new Map<string, number>();
  for (const { key, best } of entries) {
    const [p, id = '', ...v] = key.split('|');
    if (p === profileId && isPlainVariant(v.join('|')))
      reached.set(id, Math.max(reached.get(id) ?? 0, best.bestAccuracy ?? best.accuracy));
  }
  const target = (level ?? 2) + 0.5;
  const day = dayKey(now);
  let best: { s: RatedSong; cost: number; missing: string[] } | null = null;
  for (const s of all) {
    if (s.category !== 'song' || !allowed(s) || (stars.get(s.id) ?? 0) >= 2) continue;
    const missing = o.known ? s.chords.filter((c) => !o.known!.has(c)) : [];
    const cost =
      Math.abs(s.rating - target) +
      1.5 * missing.length +
      // someone building up chords wants a chord song, not a picked tune
      (o.known?.size && s.chords.length === 0 ? 1 : 0) -
      ((reached.get(s.id) ?? 0) >= 0.5 ? 0.6 : 0) -
      (POP_FAVORITES.has(s.id) ? 0.2 : 0) +
      (hashSeed(`${day}|${s.id}`) % 1000) / 2500;
    if (!best || cost < best.cost) best = { s, cost, missing };
  }
  if (!best) return null;
  const { s, missing } = best;
  const got = reached.get(s.id) ?? 0;
  const why =
    got >= 0.5 && starsFor(got) < 2
      ? `You reached ${Math.round(got * 100)}% last time: 80% clears it`
      : missing.length === 1
        ? `One new chord: ${missing[0]}`
        : missing.length > 1
          ? `New chords: ${missing.slice(0, 3).join(', ')}`
          : o.known && s.chords.length
            ? 'Uses only chords you know'
            : level !== null && s.rating > level
              ? 'A small step up'
              : 'About your level';
  return pick(s, why);
}
