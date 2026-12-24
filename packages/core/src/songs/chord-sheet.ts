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

/** The longest text and line read: a sheet is a page or two, and anything longer is not one. */
const MAX_TEXT = 40_000;
const MAX_LINE = 400;

/** One piece of a chord's ending: "maj", "sus", "b9"... Read one at a time, so a long word costs nothing. */
const ENDING = /^(?:maj|min|dim|aug|sus|add|omit|no|m|M|[0-9+°ø△#b/-])/;

/** Whether a word is built like a chord: a root, endings the names of chords use, perhaps a bass. */
function looksLikeChord(word: string): boolean {
  if (word.length > 14 || !/^[A-G]/.test(word)) return false;
  let rest = word.slice(1);
  while (rest !== '') {
    const piece = ENDING.exec(rest)?.[0];
    if (piece === undefined) return false;
    rest = rest.slice(piece.length);
    // after a slash comes the bass note
    if (piece === '/' && /^[A-G]/.test(rest)) rest = rest.slice(1);
  }
  return true;
}

/** A chord as the games name it, the nearest one they know when it is fancier, or null when it is no chord. */
export function readChord(text: string): { name: string; exact: boolean } | null {
  const clean = text
    .replace(/[♯＃]/g, '#')
    .replace(/♭/g, 'b')
    .replace(/[()*]/g, '')
    .replace(/Δ/g, 'maj7');
  const known = (s: string): string | null => {
    const n = canonicalChordName(s);
    return n !== null && ukuleleHasChord(n) ? n : null;
  };
  const whole = clean.length <= 14 ? known(clean) : null;
  if (whole !== null) return { name: whole, exact: true };
  // it has to look like a chord before it may be cut down to one ("Bridge" and "Dad" do not)
  if (!looksLikeChord(clean)) return null;
  for (let end = clean.length - 1; end >= 1; end--) {
    const name = known(clean.slice(0, end));
    if (name !== null) return { name, exact: false };
  }
  return null;
}

/** Words in a line of chords that are not chords: a held bar or beat, and "no chord". */
const FILLER = /^(?:[/%.,–-]+|N\.?C\.?)$/i;
/** "x2", "2x", "(×4)": how many times a line is played. */
const TIMES = /^\(?(?:[x×](\d{1,2})|(\d{1,2})[x×])\)?$/i;
const isMark = (word: string): boolean => FILLER.test(word) || TIMES.test(word);

/** Splits text into words, joining a repeat written apart ("x 2"). */
function wordsOf(text: string): string[] {
  const out: string[] = [];
  for (const word of text.split(/\s/)) {
    if (word === '') continue;
    const before = out.at(-1) ?? '';
    if (/^\d{1,2}\)?$/.test(word) && /^\(?[x×]$/i.test(before)) out[out.length - 1] = before + word;
    else out.push(word);
  }
  return out;
}

/** The text inside each pair of square brackets. */
function bracketed(text: string): string[] {
  return text
    .split('[')
    .slice(1)
    .flatMap((piece) => {
      const end = piece.indexOf(']');
      return end < 0 ? [] : [piece.slice(0, end).trim()];
    });
}

/** A setting the sheet states: `{tempo: 96}`, or a line such as "Capo on fret 2" or "Tempo: 96". */
function setting(line: string): { key: string; value: string; directive: boolean } | null {
  if (line.startsWith('{') && line.endsWith('}')) {
    const inside = line.slice(1, -1);
    const at = inside.indexOf(':');
    return at < 0
      ? { key: inside.trim().toLowerCase(), value: '', directive: true }
      : {
          key: inside.slice(0, at).trim().toLowerCase(),
          value: inside.slice(at + 1).trim(),
          directive: true,
        };
  }
  const [first = '', ...rest] = wordsOf(line.replace(/[:=]/g, ' '));
  const key = first.toLowerCase();
  if (!['title', 'tempo', 'bpm', 'capo', 'time'].includes(key) || rest.length === 0) return null;
  return { key, value: rest.filter((w) => !/^(?:on|fret)$/i.test(w)).join(' '), directive: false };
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

  /** The chords among some words, under the names the games use. */
  const named = (words: readonly string[]): string[] =>
    words.flatMap((word) => {
      const c = readChord(word);
      if (c && !c.exact) simplified.add(`${word} → ${c.name}`);
      return c ? [c.name] : [];
    });
  /** Chords with no bar lines to go by: each lasts the time asked for. */
  const spread = (chords: readonly string[]): string[] => {
    if (barsPerChord === 2) return chords.flatMap((c) => [c, c]);
    if (barsPerChord === 1) return [...chords];
    const out: string[] = [];
    for (let i = 0; i < chords.length; i += 2) out.push(chords.slice(i, i + 2).join(','));
    return out;
  };
  /** Chords between bar lines; an empty or `%` bar goes on with the bar before. */
  const barred = (cells: readonly (readonly string[])[]): string[] => {
    const out: string[] = [];
    cells.forEach((words, i) => {
      const edge = i === 0 || i === cells.length - 1;
      // the line's edges are not bars of their own, and neither is a repeat mark
      if ((edge && words.length === 0) || (words.length > 0 && words.every((w) => TIMES.test(w))))
        return;
      const chords = named(words.filter((w) => !isMark(w)));
      const last = out.at(-1) ?? bars.at(-1);
      if (chords.length > 0) out.push(chords.slice(0, beatsPerBar).join(','));
      else if (last !== undefined) out.push(last.split(',').at(-1)!);
    });
    return out;
  };

  for (const raw of text.slice(0, MAX_TEXT).split('\n')) {
    const line = raw.trim().slice(0, MAX_LINE);
    const brackets = line.includes('[');
    const field = brackets ? null : setting(line);
    if (field) {
      const { key, value, directive } = field;
      const n = parseInt(value, 10);
      if ((key === 'title' || key === 't') && value) title = value.slice(0, 80);
      else if ((key === 'tempo' || key === 'bpm') && n >= 30 && n <= 240) bpm = n;
      else if (key === 'capo' && n >= 1 && n <= 11) capo = n;
      else if (key === 'time') beatsPerBar = /^(?:3\/4|6\/8)/.test(value) ? 3 : 4;
      if (directive || !Number.isNaN(n) || key === 'title') continue;
    }
    // what each bar holds; in a bracketed line only the brackets count, the rest is words
    const cells = line
      .replace(/‖/g, '|')
      .split('|')
      .map((cell) => (brackets ? bracketed(cell) : wordsOf(cell.replace(/:/g, ' '))));
    const chords = cells.flat().filter((w) => !isMark(w));
    if (brackets) {
      if (!chords.some((w) => readChord(w) !== null)) continue;
    } else if (chords.length === 0 || !chords.every((w) => readChord(w) !== null)) {
      // a line of words is told from a line of chords by any one word that is not a chord
      continue;
    }
    const found = cells.length > 1 ? barred(cells) : spread(named(chords));
    const mark = TIMES.exec(wordsOf(line).at(-1) ?? '');
    const times = mark ? Math.min(MAX_REPEAT, Math.max(1, Number(mark[1] ?? mark[2]))) : 1;
    for (let i = 0; i < times; i++) bars.push(...found);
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
