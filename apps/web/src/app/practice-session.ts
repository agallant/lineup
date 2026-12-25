import { drillId, getSong, hashSeed, parseDrillId, type KeyValueStore } from '@lineup/core';
import { exactSongHref } from './collection';
import { DAILY_GAMES, dailyFor, dailyKey, type DailyGame } from './daily';
import { Kept } from './kept';
import type { RunItem } from './practice-run';
import { dayKey, streakOf, type StreakRules } from './progress';
import { starsBySong } from './scoreboard';
import type { BestScore } from './scores';
import type { SongRef } from './shelf';
import { skillInstrument, slowChanges, type Skill } from './skills';
import { firstPath, playerLevel, ratedSongs, suggestSong, type RatedSong } from './suggest';

/** Lengths of a session on offer, in minutes. */
export const SESSION_MINUTES = [10, 20] as const;
export type SessionMinutes = (typeof SESSION_MINUTES)[number];
/** XP for finishing a session, once a day. */
export const SESSION_BONUS = 50;

/** The instruments a session can be for. */
export const SESSION_PROFILES: readonly { id: string; label: string }[] = [
  { id: 'ukulele-strum', label: 'Ukulele' },
  { id: 'guitar-strum', label: 'Guitar' },
  { id: 'bass', label: 'Bass' },
  { id: 'keyboard', label: 'Keyboard' },
  { id: 'voice', label: 'Voice' },
  { id: 'wind', label: 'Whistle, recorder, flute' },
  { id: 'clap', label: 'Claps' },
  { id: 'hand-percussion', label: 'Hand drums' },
  { id: 'drum-kit', label: 'Drum kit' },
];

export interface PlannedItem extends RunItem {
  /** Roughly how long it takes, with a moment to set up, in seconds. */
  seconds: number;
}

export interface SessionInput {
  profileId: string;
  minutes: SessionMinutes;
  entries: readonly { key: string; best: BestScore }[];
  changes: readonly Skill[];
  known?: ReadonlySet<string>;
  shelf: readonly SongRef[];
  /** The player's own songs that suit this profile, for going back over the ones on the shelf. */
  mine?: readonly RatedSong[];
  /** Daily challenges already cleared, as `dailyKey` writes them. */
  dailies: readonly string[];
  now?: Date;
}

/** Getting to an item and reading its results, and the gap between two goes at it, in seconds. */
const SETUP = 15;
const BETWEEN = 12;
const EAR_SECONDS = 90;
const MAX_TIMES = 6;

/**
 * A guided session with few pieces and several goes at each: warm-up, a technique drill (the chord
 * change that slows the player most, when there is one), a new song, something to review, and ear
 * training. Twenty minutes gives each more time and adds today's challenge and a second review. A
 * player who has cleared little yet follows the instrument's learning path. No piece comes twice.
 */
export function planSession(o: SessionInput): PlannedItem[] {
  const now = o.now ?? new Date();
  const { profileId } = o;
  const long = o.minutes === 20;
  const songs = ratedSongs(profileId);
  const byId = new Map([...songs, ...(o.mine ?? [])].map((s) => [s.id, s] as const));
  const day = dayKey(now);
  const turn = (id: string): number => hashSeed(`${day}|${id}`);
  const stars = starsBySong(o.entries, profileId, true);
  const starsOf = (id: string): number => stars.get(id) ?? 0;
  const level = playerLevel(profileId, o.entries) ?? 1;
  const longest = long ? 270 : 180;
  const used = new Set<string>();
  const items: PlannedItem[] = [];

  /** Adds a piece, played as many times as fit in about `budget` seconds. */
  const add = (label: string, songId: string, title: string, length: number, budget: number) => {
    used.add(songId);
    const times = Math.min(MAX_TIMES, Math.max(1, Math.round(budget / (length + BETWEEN))));
    items.push({
      href: exactSongHref(profileId, songId),
      title,
      label,
      profileId,
      songId,
      accuracy: null,
      times,
      plays: 0,
      seconds: times * (length + BETWEEN) + SETUP,
    });
  };

  // until a few songs are cleared, the learning path knows better than the ratings what comes next
  const beginner = [...stars.values()].filter((n) => n >= 2).length < 3;
  const path = beginner
    ? firstPath(profileId)
        .map((x) => x.songId)
        .filter((id) => byId.get(id)?.category === 'exercise')
        .sort((a, b) => Number(starsOf(a) >= 2) - Number(starsOf(b) >= 2))
    : [];
  /** An exercise near a difficulty, a different one each day. */
  const exercise = (
    label: string,
    near: number,
    budget: number,
    test: (id: string) => boolean = () => true,
  ): void => {
    const step = path.find((id) => !used.has(id) && test(id));
    const best =
      (step ? byId.get(step) : undefined) ??
      songs
        .filter(
          (s) => s.category === 'exercise' && !used.has(s.id) && s.seconds <= 90 && test(s.id),
        )
        .sort(
          (a, b) =>
            Math.abs(a.rating - near) - Math.abs(b.rating - near) || turn(a.id) - turn(b.id),
        )[0];
    if (best) add(label, best.id, best.title, best.seconds, budget);
  };

  exercise('Warm-up', Math.max(1, level - 2), long ? 120 : 75);

  const drillTime = long ? 180 : 110;
  const instrument = skillInstrument(profileId);
  const slow = slowChanges(o.changes.filter((s) => s.instrument === instrument))[0];
  const [from = '', to = ''] = slow?.name.split('>') ?? [];
  const drill = drillId(from, to);
  if (parseDrillId(drill)) add('Chord change', drill, getSong(drill).meta.title, 40, drillTime);
  else if (instrument === 'ukulele' || instrument === 'guitar')
    exercise('Chord change', level, drillTime, (x) => x.includes('changes') && starsOf(x) < 3);
  else exercise('Technique', level, drillTime, (x) => starsOf(x) < 3);

  /** A song to learn: never one already on the shelf, which comes up for review instead. */
  const fresh = (label: string, budget: number): void => {
    const s = suggestSong(profileId, o.entries, {
      now,
      maxSeconds: longest,
      skip: new Set([
        ...used,
        ...o.shelf.filter((x) => x.profileId === profileId).map((x) => x.songId),
      ]),
      ...(o.known ? { known: o.known } : {}),
    });
    if (s) add(label, s.songId, s.title, s.seconds, budget);
  };
  fresh('New song', long ? 240 : 165);

  // to review: the shelf first, then songs begun or cleared, the ones left longest first
  const last = new Map<string, string>();
  for (const { key, best } of o.entries) {
    const [p, id = ''] = key.split('|');
    const at = best.lastPlayed ?? best.at;
    if (p === profileId && at > (last.get(id) ?? '')) last.set(id, at);
  }
  const byAge = (a: string, b: string): number =>
    (last.get(a) ?? '').localeCompare(last.get(b) ?? '');
  const review = [
    ...o.shelf
      .filter((s) => s.profileId === profileId)
      .map((s) => s.songId)
      .sort(byAge),
    ...[...last.keys()]
      .filter((id) => starsOf(id) >= 1 && byId.get(id)?.category === 'song')
      .sort(byAge),
  ].flatMap((id) => {
    const s = byId.get(id);
    return s && s.seconds <= longest ? [s] : [];
  });
  /** Something to go back over, or another new song for a player with nothing behind them yet. */
  const again = (budget: number): void => {
    const s = review.find((x) => !used.has(x.id));
    if (s) add('Review', s.id, s.title, s.seconds, budget);
    else fresh('Another song', budget);
  };
  again(long ? 180 : 120);

  // the drum kit and the guitar have no challenge of their own: theirs opens another sound set
  const challenge = DAILY_GAMES.find((g) => DAILY_PROFILE[g] === profileId);
  if (long) {
    if (challenge && !o.dailies.includes(dailyKey(challenge, now))) {
      const d = dailyFor(challenge, now);
      items.push({
        href: d.href,
        title: d.label.replace(/^[^:]+: /, ''),
        label: 'Today’s challenge',
        profileId,
        songId: d.id,
        accuracy: null,
        times: 2,
        plays: 0,
        seconds: 120,
      });
    } else exercise('Technique', level + 1, 120);
    again(180);
  }
  items.push({
    href: '#/ear',
    title: 'ten questions',
    label: 'Ear training',
    profileId: 'ear',
    songId: null,
    accuracy: null,
    times: 1,
    plays: 0,
    seconds: EAR_SECONDS,
  });
  return items;
}

const DAILY_PROFILE: Readonly<Record<DailyGame, string>> = {
  singline: 'voice',
  windline: 'wind',
  strumline: 'ukulele-strum',
  beatline: 'clap',
};

/** A session counts for the day when at least half of it was played. */
export const sessionCounts = (items: readonly RunItem[]): boolean =>
  items.length > 0 && items.filter((i) => i.accuracy !== null).length * 2 >= items.length;

const KEY = 'lineup.practice.v1';
const MAX_DAYS = 400;

interface PracticeState {
  days: string[];
  profileId: string | null;
  minutes: SessionMinutes;
}

function sanitize(raw: unknown): PracticeState {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const days = Array.isArray(r['days']) ? (r['days'] as unknown[]) : [];
  return {
    days: days
      .filter((d): d is string => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d))
      .slice(-MAX_DAYS),
    profileId: SESSION_PROFILES.some((p) => p.id === r['profileId'])
      ? (r['profileId'] as string)
      : null,
    minutes: r['minutes'] === 20 ? 20 : 10,
  };
}

/** The days a practice session was finished, and the choices made last time. */
export class PracticeStore {
  private readonly kept: Kept<PracticeState>;

  constructor(store: KeyValueStore | null) {
    this.kept = new Kept(store, KEY, sanitize);
  }

  get(): PracticeState {
    return this.kept.read();
  }

  choose(profileId: string, minutes: SessionMinutes): void {
    this.kept.write({ ...this.get(), profileId, minutes });
  }

  doneToday(now = new Date()): boolean {
    return this.get().days.includes(dayKey(now));
  }

  /** Marks today's session done; true the first time in a day. */
  finish(now = new Date()): boolean {
    const s = this.get();
    if (s.days.includes(dayKey(now))) return false;
    this.kept.write({ ...s, days: [...s.days, dayKey(now)].slice(-MAX_DAYS) });
    return true;
  }

  /** Days in a row with a finished session; a rest day never breaks it. */
  streak(now = new Date(), rules: StreakRules = {}): number {
    return streakOf(this.get().days, now, rules);
  }
}
