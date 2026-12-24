import { canonicalChordName } from '../chord-theory';
import { ukuleleHasChord } from '../chords';

/** What a pasted chord sheet turned out to hold. */
export interface ChordSheet {
  title: string | null;
  bpm: number | null;
  beatsPerBar: 3 | 4;
  /** The capo the sheet asks for, or 0. */
  capo: number;
  /** One bar after another: `C | Am,F | G` (chords joined by a comma share a bar). */
  bars: string;
  count: number;
  /** Chords that were simplified to one the games can finger, as "Am7b13 → Am7". */
  simplified: string[];
}

/** The most bars read from a sheet: a long song with every repeat written out. */
export const MAX_SHEET_BARS = 300;
const MAX_REPEAT = 8;

/** A chord as the games name it, the nearest one they know when it is fancier, or null when it is no chord. */
export function readChord(text: string): { name: string; exact: boolean } | null {
  const clean = text
    .replace(/[♯＃]/g, '#')
    .replace(/♭/g, 'b')
    .replace(/[()*]/g, '')
    .replace(/Δ/g, 'maj7');
  if (!/^[A-G][#b]?(?:$|[a-zA-Z0-9+°ø△#/-]{0,10}$)/.test(clean)) return null;
  const known = (s: string): string | null => {
    const n = canonicalChordName(s);
    return n !== null && ukuleleHasChord(n) ? n : null;
  };
  const whole = known(clean);
  if (whole !== null) return { name: whole, exact: true };
  // it has to look like a chord before it may be cut down to one ("Bridge" and "Dad" do not)
  if (
    !/^[A-G][#b]?(?:maj|min|m|M|dim|aug|sus|add|no|omit|[0-9+°ø△#b/-]|[A-G](?=[#b]?$))+$/.test(
      clean,
    )
  )
    return null;
  for (let end = clean.length - 1; end >= 1; end--) {
    const name = known(clean.slice(0, end));
    if (name !== null) return { name, exact: false };
  }
  return null;
}

/** Marks in a line of chords that are not chords: bar lines, repeats of the last chord, beats, no chord. */
const FILLER = /^(?:[|:‖/%\-–.,]+|N\.?C\.?|\(?[x×]\s?\d+\)?|\(?\d+\s?[x×]\)?)$/i;

/** How many times a line is to be played: "x2", "(2x)", "×4" at its end. */
function repeats(line: string): number {
  const m = /(?:[x×]\s?(\d+)|(\d+)\s?[x×])\)?\s*$/i.exec(line);
  return m ? Math.min(MAX_REPEAT, Math.max(1, Number(m[1] ?? m[2]))) : 1;
}

/**
 * Reads the chords of a song from a chord sheet: ChordPro or bracketed text (`[Am]Hello [F]there`), a
 * line of chords above each line of words, or bars (`| C | Am F | G |`). Words and headings are left
 * out. Where bar lines are written they are kept; elsewhere each chord lasts `barsPerChord` bars (a
 * half puts two in a bar). Null when there are no chords in it.
 */
export function parseChordSheet(text: string, barsPerChord: 0.5 | 1 | 2 = 1): ChordSheet | null {
  let title: string | null = null;
  let bpm: number | null = null;
  let capo = 0;
  let beatsPerBar: 3 | 4 = 4;
  const simplified = new Set<string>();
  const bars: string[] = [];

  const chord = (raw: string): string | null => {
    const c = readChord(raw);
    if (c && !c.exact) simplified.add(`${raw} → ${c.name}`);
    return c?.name ?? null;
  };
  /** Chords with no bar lines to go by: each lasts the time asked for. */
  const spread = (chords: readonly string[]): string[] => {
    if (barsPerChord === 2) return chords.flatMap((c) => [c, c]);
    if (barsPerChord === 1) return [...chords];
    const out: string[] = [];
    for (let i = 0; i < chords.length; i += 2) out.push(chords.slice(i, i + 2).join(','));
    return out;
  };
  /** Chords between bar lines; an empty or `%` bar goes on with the bar before. */
  const barred = (line: string): string[] => {
    const out: string[] = [];
    const cells = line
      .replace(/^\s*[|:‖]+/, '')
      .replace(/[|:‖]+\s*$/, '')
      .split(/[|‖]+/);
    for (const cell of cells) {
      const chords = cell
        .split(/[\s,]+/)
        .filter((t) => t !== '' && !FILLER.test(t))
        .flatMap((t) => chord(t) ?? []);
      const last = out.at(-1) ?? bars.at(-1);
      if (chords.length) out.push(chords.slice(0, beatsPerBar).join(','));
      else if (last) out.push(last.split(',').at(-1)!);
    }
    return out;
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '') continue;
    const directive = /^\{\s*([a-z_]+)\s*(?::\s*(.*?))?\s*\}$/i.exec(line);
    const field =
      directive ?? /^(title|tempo|bpm|capo|time)\s*[:=]?\s*(?:on\s+)?(?:fret\s+)?(.+)$/i.exec(line);
    if (field && (directive || !/\[/.test(line))) {
      const [, key = '', value = ''] = field;
      const n = parseInt(value, 10);
      if (/^(title|t)$/i.test(key) && value) title = value.slice(0, 80);
      else if (/^(tempo|bpm)$/i.test(key) && n >= 30 && n <= 240) bpm = n;
      else if (/^capo$/i.test(key) && n >= 1 && n <= 11) capo = n;
      else if (/^time$/i.test(key)) beatsPerBar = /^\s*(3\/4|6\/8)/.test(value) ? 3 : 4;
      if (directive || !Number.isNaN(n) || /^title$/i.test(key)) continue;
    }
    let found: string[] = [];
    const inline = [...line.matchAll(/\[([^\]]+)\]/g)].flatMap((m) => chord(m[1]!.trim()) ?? []);
    if (inline.length > 0) {
      found = line.includes('|')
        ? barred(line.replace(/\[([^\]]+)\]|[^|]/g, ' $1 '))
        : spread(inline);
    } else if (!line.includes('[')) {
      const tokens = line
        .replace(/([|:‖])/g, ' $1 ')
        .split(/\s+/)
        .filter(Boolean);
      const chords = tokens.filter((t) => !FILLER.test(t));
      // a line of words is told from a line of chords by any one word that is not a chord
      if (chords.length === 0 || !chords.every((t) => readChord(t) !== null)) continue;
      found = line.includes('|')
        ? barred(line.replace(/\(?(?:[x×]\s?\d+|\d+\s?[x×])\)?\s*$/i, ''))
        : spread(chords.flatMap((t) => chord(t) ?? []));
    }
    for (let i = 0; i < repeats(line); i++) bars.push(...found);
  }
  if (bars.length === 0) return null;
  const kept = bars.slice(0, MAX_SHEET_BARS);
  return {
    title,
    bpm,
    beatsPerBar,
    capo,
    bars: kept.join(' | '),
    count: kept.length,
    simplified: [...simplified],
  };
}
