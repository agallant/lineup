import { guitarFamily, type Judgment, type KeyValueStore } from '@lineup/core';
import { dayKey } from './progress';
import { weekStart } from './themes';

const KEY = 'lineup.skills.v1';
const MAX_WEEKS = 12;
const MAX_KEYS_PER_WEEK = 400;
const MAX_SONGS = 150;
/** Runs kept per song, enough to see whether it is getting better. */
export const MAX_RUNS = 12;

/** What is counted: a chord, a change from one chord to the next, a pitch, or a percussion sound. */
export type SkillKind = 'chord' | 'change' | 'note' | 'lane';

/** Notes played, credit earned, notes with a known timing, and the sum of their timing errors in ms. */
type Tally = [n: number, credit: number, timed: number, sumMs: number];

/** One finished play of a song. */
export interface SongRun {
  day: string;
  accuracy: number;
  speed: number;
}

interface State {
  /** Monday of the week -> "kind|instrument|name" -> tally. */
  weeks: Record<string, Record<string, Tally>>;
  /** "profile|song" -> its last runs, oldest first. */
  songs: Record<string, SongRun[]>;
}

/** One skill over the last few weeks. */
export interface Skill {
  kind: SkillKind;
  instrument: string;
  /** "Am", "C>G7", "66" (a MIDI note), "snare". */
  name: string;
  n: number;
  accuracy: number;
  /** How late (+) or early (−) on average, in ms; null when nothing was matched. */
  lateMs: number | null;
  /** Accuracy this week minus the weeks before, or null without enough of both. */
  trend: number | null;
}

/** The instrument a profile's chords belong to: fingerings differ, so the ukulele and guitar are apart. */
export const skillInstrument = (profileId: string): string =>
  guitarFamily(profileId) ? 'guitar' : profileId === 'ukulele-strum' ? 'ukulele' : profileId;

/** Too few notes to say anything about. */
export const MIN_SKILL_NOTES = 6;

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isTally = (t: unknown): t is Tally => {
  if (!Array.isArray(t) || t.length !== 4 || !t.every(isNum)) return false;
  const [n, credit, timed] = t as Tally;
  return n > 0 && credit >= 0 && credit <= n + 1e-6 && timed >= 0 && timed <= n;
};
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function sanitize(raw: unknown): State {
  const out: State = { weeks: {}, songs: {} };
  if (typeof raw !== 'object' || raw === null) return out;
  const r = raw as Record<string, unknown>;
  if (typeof r['weeks'] === 'object' && r['weeks'] !== null) {
    for (const [week, v] of Object.entries(r['weeks'])) {
      if (!DAY.test(week) || typeof v !== 'object' || v === null) continue;
      const tallies: Record<string, Tally> = {};
      for (const [k, t] of Object.entries(v as Record<string, unknown>)) {
        if (/^(chord|change|note|lane)\|[^|]+\|[^|]+$/.test(k) && isTally(t)) tallies[k] = t;
      }
      out.weeks[week] = tallies;
    }
  }
  if (typeof r['songs'] === 'object' && r['songs'] !== null) {
    for (const [k, v] of Object.entries(r['songs'])) {
      if (!Array.isArray(v)) continue;
      const runs = (v as unknown[]).filter((x): x is SongRun => {
        if (typeof x !== 'object' || x === null) return false;
        const e = x as Record<string, unknown>;
        return (
          typeof e['day'] === 'string' &&
          DAY.test(e['day']) &&
          isNum(e['accuracy']) &&
          e['accuracy'] >= 0 &&
          e['accuracy'] <= 1 &&
          isNum(e['speed'])
        );
      });
      if (runs.length) out.songs[k] = runs.slice(-MAX_RUNS);
    }
  }
  return out;
}

const add = (a: Tally | undefined, b: Tally): Tally =>
  a ? [a[0] + b[0], a[1] + b[1], a[2] + b[2], a[3] + b[3]] : [...b];

/** The skills a run of judged notes exercised. */
export function tallyJudgments(
  profileId: string,
  judgments: readonly Judgment[],
): Record<string, Tally> {
  const instrument = skillInstrument(profileId);
  const out: Record<string, Tally> = {};
  const count = (kind: SkillKind, name: string, j: Judgment): void => {
    const k = `${kind}|${instrument}|${name}`;
    const timed = j.timingError !== null && j.grade !== 'miss';
    out[k] = add(out[k], [1, j.credit, timed ? 1 : 0, timed ? j.timingError! * 1000 : 0]);
  };
  let previous: string | undefined;
  for (const j of [...judgments].sort((a, b) => a.noteIndex - b.noteIndex)) {
    const chord = j.note.expected?.chord;
    if (chord !== undefined) {
      count('chord', chord, j);
      if (previous !== undefined && previous !== chord) count('change', `${previous}>${chord}`, j);
      previous = chord;
    } else if (j.note.pitch !== undefined) count('note', String(Math.round(j.note.pitch)), j);
    else if (j.note.lane !== undefined) count('lane', j.note.lane, j);
  }
  return out;
}

/** How each chord, chord change, note and song has gone lately, kept on this device. */
export class SkillStore {
  private value: State;
  /** Changes storage has refused so far, to make again on top of whatever it holds by then. */
  private pending: ((state: State) => void)[] = [];

  constructor(private readonly store: KeyValueStore | null) {
    this.value = this.read();
  }

  /** Files what a play's notes say about the player. */
  record(profileId: string, judgments: readonly Judgment[], now = new Date()): void {
    // nothing heard at all: the player walked away, which says nothing about their playing
    if (judgments.every((j) => j.reason === 'no-input')) return;
    const judged = tallyJudgments(profileId, judgments);
    this.change((state) => {
      const week = weekStart(now);
      const tallies = (state.weeks[week] ??= {});
      for (const [k, t] of Object.entries(judged)) {
        if (!tallies[k] && Object.keys(tallies).length >= MAX_KEYS_PER_WEEK) continue;
        tallies[k] = add(tallies[k], t);
      }
      state.weeks = Object.fromEntries(
        Object.entries(state.weeks)
          .sort(([a], [b]) => a.localeCompare(b))
          .slice(-MAX_WEEKS),
      );
    });
  }

  /** Files a whole-song run, for the song's line on the insights page. */
  recordSong(
    profileId: string,
    songId: string,
    run: { accuracy: number; speed: number },
    now = new Date(),
  ): void {
    if (run.accuracy <= 0) return;
    this.change((state) => {
      const key = `${profileId}|${songId}`;
      // in order of day: a run saved late may be older than one another tab saved meanwhile
      const runs = [...(state.songs[key] ?? []), { day: dayKey(now), ...run }]
        .sort((a, b) => a.day.localeCompare(b.day))
        .slice(-MAX_RUNS);
      const others = Object.entries(state.songs).filter(([k]) => k !== key);
      // the song played last goes to the end, so the ones left longest are the ones dropped
      state.songs = Object.fromEntries([...others, [key, runs] as const].slice(-MAX_SONGS));
    });
  }

  /** The runs of every song, the song played last first. */
  songs(): { profileId: string; songId: string; runs: SongRun[] }[] {
    return Object.entries(this.value.songs)
      .reverse()
      .map(([k, runs]) => {
        const [profileId = '', songId = ''] = k.split('|');
        return { profileId, songId, runs: runs.map((r) => ({ ...r })) };
      });
  }

  /** Every skill of a kind over the last `weeks` weeks, most played first. */
  skills(kind: SkillKind, now = new Date(), weeks = 4): Skill[] {
    const current = weekStart(now);
    const from = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    from.setDate(from.getDate() - 7 * (weeks - 1));
    const first = weekStart(from);
    const all = new Map<string, { recent?: Tally; before?: Tally }>();
    for (const [week, tallies] of Object.entries(this.value.weeks)) {
      if (week < first || week > current) continue;
      for (const [k, t] of Object.entries(tallies)) {
        if (!k.startsWith(`${kind}|`)) continue;
        const e = all.get(k) ?? {};
        if (week === current) e.recent = add(e.recent, t);
        else e.before = add(e.before, t);
        all.set(k, e);
      }
    }
    return [...all]
      .map(([k, { recent, before }]) => {
        const [, instrument = '', name = ''] = k.split('|');
        const t = add(recent, before ?? [0, 0, 0, 0]);
        const enough =
          recent && before && recent[0] >= MIN_SKILL_NOTES && before[0] >= MIN_SKILL_NOTES;
        return {
          kind,
          instrument,
          name,
          n: t[0],
          accuracy: t[1] / t[0],
          lateMs: t[2] > 0 ? t[3] / t[2] : null,
          trend: enough ? recent[1] / recent[0] - before[1] / before[0] : null,
        };
      })
      .sort((a, b) => b.n - a.n);
  }

  /**
   * Makes a change on top of what is stored now, which may hold another tab's plays, together with any
   * earlier changes that could not be saved.
   */
  private change(make: (state: State) => void): void {
    const todo = [...this.pending, make];
    if (this.store) {
      this.value = this.read();
      for (const f of todo) f(this.value);
    } else make(this.value);
    try {
      this.store?.setItem(KEY, JSON.stringify(this.value));
      this.pending = [];
    } catch {
      // private window / quota: kept in memory, and tried again with the next play
      this.pending = todo;
    }
  }

  private read(): State {
    try {
      return sanitize(JSON.parse(this.store?.getItem(KEY) ?? 'null') as unknown);
    } catch {
      return { weeks: {}, songs: {} };
    }
  }
}

/**
 * How much a chord change holds a player up, 0 for none: strokes missed at the change, and strokes that
 * land late (a tenth of a second late counts like missing half of them). An early stroke is no hold-up.
 */
export const changeCost = (s: Pick<Skill, 'accuracy' | 'lateMs'>): number =>
  1 - s.accuracy + Math.max(0, s.lateMs ?? 0) / 200;

/** The chord changes that slow a player down most, worst first; only ones played enough and not yet easy. */
export function slowChanges(skills: readonly Skill[], limit = 5): Skill[] {
  return skills
    .filter((s) => s.kind === 'change' && s.n >= MIN_SKILL_NOTES && changeCost(s) > 0.12)
    .sort((a, b) => changeCost(b) - changeCost(a))
    .slice(0, limit);
}

/** The songs that got better since a day: their first run since it against their best since. */
export function improvedSongs(
  songs: readonly { profileId: string; songId: string; runs: readonly SongRun[] }[],
  since: string,
  limit = 3,
): { profileId: string; songId: string; from: number; to: number }[] {
  return songs
    .flatMap(({ profileId, songId, runs }) => {
      const lately = runs.filter((r) => r.day >= since);
      if (lately.length === 0) return [];
      // compare with where it stood before the week when that is known
      const before = runs.filter((r) => r.day < since).at(-1) ?? lately[0]!;
      const to = Math.max(...lately.map((r) => r.accuracy));
      return to - before.accuracy >= 0.03 ? [{ profileId, songId, from: before.accuracy, to }] : [];
    })
    .sort((a, b) => b.to - b.from - (a.to - a.from))
    .slice(0, limit);
}
