import type { Chart } from '../chart';
import { canonicalChordName } from '../chord-theory';
import { ukuleleHasChord } from '../chords';
import { strumChart } from '../songs/notation';

/**
 * A drill's id names its two chords, spelt the usual way, so its scores are kept like any song's:
 * `drill-C~G7`. Not every pair makes a drill: `parseDrillId` says whether an id can be played.
 */
export const drillId = (a: string, b: string): string =>
  `drill-${canonicalChordName(a) ?? a}~${canonicalChordName(b) ?? b}`;

/** The two chords of a drill id, or null when it is not one (or names something that is no chord). */
export function parseDrillId(id: string): { a: string; b: string } | null {
  const m = /^drill-([^~|]{1,12})~([^~|]{1,12})$/.exec(id);
  if (!m) return null;
  const [a, b] = [canonicalChordName(m[1]!), canonicalChordName(m[2]!)];
  if (a === null || b === null || a === b || a !== m[1] || b !== m[2]) return null;
  return ukuleleHasChord(a) && ukuleleHasChord(b) ? { a, b } : null;
}

/**
 * A drill for one chord change: two bars of each chord to settle the shapes, then a change every bar,
 * then one every two beats. All down-strokes, so only the change is hard.
 */
export function chordChangeDrill(a: string, b: string): Chart {
  const bars = [a, a, b, b, a, b, a, b, `${a},${b}`, `${a},${b}`, `${a},${b}`, a];
  return strumChart(
    {
      title: `Change drill: ${a} and ${b}`,
      artist: 'Lineup',
      bpm: 72,
      instruments: ['ukulele-strum'],
    },
    bars.join(' | '),
    'D . D . D . D .',
  );
}
