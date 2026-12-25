import type { Chart } from './chart';
import { chartChords, chordFrets } from './chords';
import { ROOT_NAMES, parseChordName } from './chord-theory';
import { guitarFamily } from './guitar';

const mod12 = (n: number): number => ((n % 12) + 12) % 12;

/** A chord's name moved by semitones ("G/B" up 2 is "A/C#"); a name that is no chord is returned as it is. */
export function transposeChordName(name: string, semitones: number): string {
  const c = parseChordName(name);
  if (!c) return name;
  const root = ROOT_NAMES[mod12(c.root + semitones)]!;
  const bass = c.bass === null ? '' : `/${ROOT_NAMES[mod12(c.bass + semitones)]!}`;
  return `${root}${c.quality.id}${bass}`;
}

/** Bars of chords as text (`C | Am,F | G`), every chord moved by semitones; the layout is kept. */
export const transposeBars = (bars: string, semitones: number): string =>
  bars.replace(/[^\s|,]+/g, (name) => transposeChordName(name, semitones));

/** A chord song with every chord moved by semitones. Notes that are not chords are left alone. */
export function transposeChords(chart: Chart, semitones: number): Chart {
  if (mod12(semitones) === 0) return chart;
  return {
    ...chart,
    notes: chart.notes.map((n) =>
      n.expected?.chord === undefined
        ? n
        : {
            ...n,
            expected: { ...n.expected, chord: transposeChordName(n.expected.chord, semitones) },
          },
    ),
  };
}

/** Whether a song's chords can be moved: a chord song that does not spell out its own frets. */
export const canMoveChords = (chart: Chart): boolean =>
  chart.notes.some((n) => n.expected?.chord !== undefined) &&
  chart.notes.every((n) => n.expected?.frets === undefined);

/**
 * How much work a fingering is: a point a finger, more for a barre, for sitting up the neck and for a
 * wide stretch. Open C on a guitar is 3, an F barre about 7.
 */
export function shapeEffort(frets: readonly (number | null)[]): number {
  const held = frets.flatMap((f, i) => (f !== null && f > 0 ? [{ f, i }] : []));
  if (held.length === 0) return 0;
  const low = Math.min(...held.map((h) => h.f));
  const at = held.filter((h) => h.f === low).map((h) => h.i);
  const between = frets.slice(at[0], at.at(-1)! + 1);
  const barre = at.length > 1 && between.every((f) => f !== null && f >= low);
  // two neighbouring strings under one finger are no barre to speak of on four strings
  const wide = barre && at.length > 2;
  const fingers = barre && (wide || held.length > 4) ? 1 + held.length - at.length : held.length;
  const stretch = Math.max(...held.map((h) => h.f)) - low;
  return fingers + (wide ? 3 : 0) + Math.max(0, low - 2) + Math.max(0, stretch - 2);
}

/** How hard a song's shapes are on an instrument: their average effort, leaning toward the hardest one. */
export function chordsEffort(chords: readonly string[], profileId: string): number {
  const each = chords.map((c) => {
    const frets = chordFrets(profileId, c);
    return frets ? shapeEffort(frets) : 12;
  });
  if (each.length === 0) return 0;
  return each.reduce((a, b) => a + b, 0) / each.length + Math.max(...each) / 2;
}

/** The same song in other shapes: with a capo it sounds as written, without one it sounds lower. */
export interface EasierShapes {
  /** The capo's fret, which is also how many semitones lower the song sounds without it. */
  capo: number;
  chords: string[];
  effort: number;
}

/** The highest fret a capo is worth putting on. */
export const maxCapo = (profileId: string): number => (guitarFamily(profileId) ? 7 : 5);

/**
 * The capo positions that make a song's shapes clearly easier on an instrument, easiest first (a low
 * capo wins a near tie). Empty when it is already about as easy as it gets.
 */
export function easierShapes(chart: Chart, profileId: string, limit = 3): EasierShapes[] {
  if (!canMoveChords(chart)) return [];
  const written = chartChords(chart);
  const now = chordsEffort(written, profileId);
  return Array.from({ length: maxCapo(profileId) }, (_, i) => {
    const capo = i + 1;
    const chords = written.map((c) => transposeChordName(c, -capo));
    return { capo, chords, effort: chordsEffort(chords, profileId) };
  })
    .filter((e) => e.effort <= now - 1)
    .sort((a, b) => a.effort + a.capo * 0.15 - (b.effort + b.capo * 0.15))
    .slice(0, limit);
}
