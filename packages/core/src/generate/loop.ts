import type { Chart } from '../chart';
import type { Judgment } from '../judge/types';
import { phraseBars, slicePart } from './practice';

/** The slowest and fastest a loop may go, as a fraction of the song's own tempo. */
export const LOOP_MIN_SPEED = 0.4;
export const LOOP_MAX_SPEED = 1.2;
/** Accuracy a pass needs to count as clean. */
export const LOOP_CLEAN = 0.9;
/** A pass below this is a struggle; this many in a row slow the loop down by one step. */
export const LOOP_STRUGGLE = 0.6;
const STRUGGLES_TO_SLOW = 3;

/** The length of one bar in seconds of song time. */
export const barSeconds = (chart: Chart): number =>
  (60 / chart.meta.bpm) * (chart.meta.beatsPerBar ?? 4);

/** How many bars a song has, up to the bar its last note starts in. */
export const songBars = (chart: Chart): number =>
  Math.floor((chart.notes.at(-1)!.t + 1e-6) / barSeconds(chart)) + 1;

/**
 * Bars `from` to `to` of a song (counted from 1, both included), moved to start at song time 0. Null
 * when those bars have no notes in them, so there would be nothing to play.
 */
export function sliceBars(chart: Chart, from: number, to: number): Chart | null {
  const len = barSeconds(chart);
  const part = { label: `Bars ${from}–${to}`, from: (from - 1) * len, to: to * len };
  const has = chart.notes.some((n) => n.t >= part.from - 1e-6 && n.t < part.to - 1e-6);
  return has ? slicePart(chart, part) : null;
}

/** A stretch of a song to repeat, and how its tempo climbs. */
export interface LoopPlan {
  /** First and last bar, counted from 1. */
  from: number;
  to: number;
  /** Speed of the first pass and the speed to reach, as fractions of the song's tempo. */
  start: number;
  goal: number;
  /** How much faster each step up is (0.05 is five per cent). */
  step: number;
  /** Clean passes in a row needed to go up a step. */
  clean: number;
}

/** What a pass of the loop led to. */
export interface LoopPass {
  accuracy: number;
  /** The speed it was played at. */
  speed: number;
  clean: boolean;
  /** What happens to the tempo next. `done` is a full set of clean passes at the goal. */
  change: 'faster' | 'slower' | 'same' | 'done';
}

const round = (v: number): number => Math.round(v * 1000) / 1000;

/**
 * Runs a loop's tempo: clean passes in a row move it up a step until the goal, and three passes in a
 * row that fall apart move it down one (never below the starting speed).
 */
export class LoopCoach {
  private at: number;
  private streak = 0;
  private struggles = 0;
  private readonly log: LoopPass[] = [];
  private finished = false;
  /** The goal at the precision speeds are kept in, so it can be reached exactly. */
  private readonly goal: number;

  constructor(readonly plan: LoopPlan) {
    this.goal = round(plan.goal);
    this.at = Math.min(round(plan.start), this.goal);
  }

  /** The speed of the next pass. */
  get speed(): number {
    return this.at;
  }

  /** Clean passes in a row at this speed. */
  get cleanInRow(): number {
    return this.streak;
  }

  /** True once the goal speed has had its clean passes. */
  get done(): boolean {
    return this.finished;
  }

  get passes(): readonly LoopPass[] {
    return this.log;
  }

  /** The fastest speed with a clean pass, or null before the first one. */
  get bestSpeed(): number | null {
    const clean = this.log.filter((p) => p.clean).map((p) => p.speed);
    return clean.length ? Math.max(...clean) : null;
  }

  record(accuracy: number): LoopPass {
    const speed = this.at;
    const clean = accuracy >= LOOP_CLEAN;
    let change: LoopPass['change'] = 'same';
    this.streak = clean ? this.streak + 1 : 0;
    this.struggles = accuracy < LOOP_STRUGGLE ? this.struggles + 1 : 0;
    if (this.streak >= this.plan.clean) {
      this.streak = 0;
      if (this.at >= this.goal) {
        change = 'done';
        this.finished = true;
      } else {
        change = 'faster';
        this.at = round(Math.min(this.goal, this.at + this.plan.step));
      }
    } else if (this.struggles >= STRUGGLES_TO_SLOW) {
      this.struggles = 0;
      const slower = round(
        Math.max(Math.min(this.plan.start, this.goal), this.at - this.plan.step),
      );
      if (slower < this.at) {
        change = 'slower';
        this.at = slower;
      }
    }
    const pass: LoopPass = { accuracy, speed, clean, change };
    this.log.push(pass);
    return pass;
  }
}

/** How one phrase of a finished song went. */
export interface SectionResult {
  from: number;
  to: number;
  notes: number;
  /** Average credit of its notes, 0..1. */
  accuracy: number;
}

/**
 * A finished song phrase by phrase, so a player sees which bars to work on. Empty for a song too short
 * to have two phrases.
 */
export function sectionResults(chart: Chart, judgments: readonly Judgment[]): SectionResult[] {
  const bars = phraseBars(chart);
  const len = barSeconds(chart) * bars;
  const last = songBars(chart);
  const sums = new Map<number, { notes: number; credit: number }>();
  for (const j of judgments) {
    const k = Math.floor((j.note.t + 1e-6) / len);
    const s = sums.get(k) ?? { notes: 0, credit: 0 };
    s.notes++;
    s.credit += j.credit;
    sums.set(k, s);
  }
  if (sums.size < 2) return [];
  return [...sums]
    .sort((a, b) => a[0] - b[0])
    .map(([k, s]) => ({
      from: k * bars + 1,
      to: Math.min(last, (k + 1) * bars),
      notes: s.notes,
      accuracy: s.credit / s.notes,
    }));
}

/** The phrase that went worst, when it is worth practising (under 90%), or null. */
export function weakestSection(sections: readonly SectionResult[]): SectionResult | null {
  const worst = [...sections].sort((a, b) => a.accuracy - b.accuracy)[0];
  return worst && worst.accuracy < LOOP_CLEAN ? worst : null;
}
