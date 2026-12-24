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
  /** The words that go with each bar, as many as there are bars; empty where there are none. */
  words: string[];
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

/** What a line says around its brackets: before the first one, then after each. */
const outsideBrackets = (text: string): string[] =>
  text.split('[').map((piece, i) => (i === 0 ? piece : piece.slice(piece.indexOf(']') + 1)));

/** One line of words, without bar lines (which separate the bars) or repeat marks. */
const tidy = (words: string): string =>
  words
    .replaceAll('|', ' ')
    .split(/\s/)
    .filter((w) => w !== '' && !TIMES.test(w) && !/^[%/]+$/.test(w))
    .join(' ');

/** The words after each chord of a bracketed line; words before the first chord go with it. */
function wordsByChord(line: string): string[] {
  const [before = '', ...after] = outsideBrackets(line);
  // brackets that are no chord ("[softly]") pass their words to the chord before them
  const names = bracketed(line);
  const out: string[] = [];
  after.forEach((words, i) => {
    if (readChord(names[i] ?? '') !== null) out.push(words);
    else if (out.length > 0) out[out.length - 1] += words;
  });
  if (out.length > 0) out[0] = `${before} ${out[0]!}`;
  return out.map(tidy);
}

/** The words below a line of chords, cut where each chord stands (at the start of the word it is over). */
function wordsUnder(chordLine: string, below: string): string[] {
  const under = below.slice(0, MAX_LINE).trimEnd();
  const isWords =
    under.trim() !== '' &&
    !/[[{|]/.test(under) &&
    setting(under.trim()) === null &&
    !wordsOf(under).every((w) => isMark(w) || readChord(w) !== null);
  if (!isWords) return [];
  const starts: number[] = [];
  for (const m of chordLine.slice(0, MAX_LINE).matchAll(/\S+/g)) {
    if (readChord(m[0]) === null) continue;
    let at = Math.min(m.index, under.length);
    while (at > 0 && at < under.length && /\S/.test(under[at - 1]!)) at--;
    starts.push(starts.length === 0 ? 0 : Math.max(at, starts.at(-1)!));
  }
  return starts.map((from, i) => tidy(under.slice(from, starts[i + 1])));
}

/** A bar as it is read: its chords, joined by commas, and the words over it. */
interface Bar {
  chords: string;
  words: string;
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
 * line of chords above each line of words, or bars (`| C | Am F | G |`). Words are kept beside the
 * bars they start in; headings are left out. Where bar lines are written they are kept; elsewhere each chord lasts `barsPerChord` bars (a
 * half puts two in a bar). Null when there are no chords in it.
 */
export function parseChordSheet(text: string, barsPerChord: 0.5 | 1 | 2 = 1): ChordSheet | null {
  let title: string | null = null;
  let bpm: number | null = null;
  let capo = 0;
  let beatsPerBar: 3 | 4 = 4;
  const simplified = new Set<string>();
  const bars: string[] = [];
  const words: string[] = [];

  /** The chords among some words, under the names the games use. */
  const named = (words: readonly string[]): string[] =>
    words.flatMap((word) => {
      const c = readChord(word);
      if (c && !c.exact) simplified.add(`${word} → ${c.name}`);
      return c ? [c.name] : [];
    });
  /** Chords with no bar lines to go by: each lasts the time asked for, and its words go with it. */
  const spread = (chords: readonly string[], said: readonly string[]): Bar[] => {
    const all = chords.map((c, i): Bar => ({ chords: c, words: said[i] ?? '' }));
    if (barsPerChord === 2) return all.flatMap((b) => [b, { chords: b.chords, words: '' }]);
    if (barsPerChord === 1) return all;
    const out: Bar[] = [];
    for (let i = 0; i < all.length; i += 2) {
      const pair = all.slice(i, i + 2);
      out.push({
        chords: pair.map((b) => b.chords).join(','),
        words: tidy(pair.map((b) => b.words).join(' ')),
      });
    }
    return out;
  };
  /** Chords between bar lines; an empty or `%` bar goes on with the bar before. */
  const barred = (cells: readonly { chords: readonly string[]; words: string }[]): Bar[] => {
    const out: Bar[] = [];
    cells.forEach((cell, i) => {
      const edge = i === 0 || i === cells.length - 1;
      const marks = cell.chords;
      // the line's edges are not bars of their own, and neither is a repeat mark
      if ((edge && marks.length === 0) || (marks.length > 0 && marks.every((w) => TIMES.test(w))))
        return;
      const chords = named(marks.filter((w) => !isMark(w)));
      const last = out.at(-1)?.chords ?? bars.at(-1);
      if (chords.length > 0)
        out.push({ chords: chords.slice(0, beatsPerBar).join(','), words: cell.words });
      else if (last !== undefined) out.push({ chords: last.split(',').at(-1)!, words: cell.words });
    });
    return out;
  };

  const lines = text.slice(0, MAX_TEXT).split('\n');
  lines.forEach((raw, at) => {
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
      if (directive || !Number.isNaN(n) || key === 'title') return;
    }
    // what each bar holds; in a bracketed line only the brackets are chords, the rest is words
    const cells = line
      .replace(/‖/g, '|')
      .split('|')
      .map((cell) =>
        brackets
          ? { chords: bracketed(cell), words: tidy(outsideBrackets(cell).join(' ')) }
          : { chords: wordsOf(cell.replace(/:/g, ' ')), words: '' },
      );
    const chords = cells.flatMap((c) => c.chords).filter((w) => !isMark(w));
    if (brackets) {
      if (!chords.some((w) => readChord(w) !== null)) return;
    } else if (chords.length === 0 || !chords.every((w) => readChord(w) !== null)) {
      // a line of words is told from a line of chords by any one word that is not a chord
      return;
    }
    let found: Bar[];
    if (cells.length > 1) found = barred(cells);
    else if (brackets) found = spread(named(chords), wordsByChord(line));
    else found = spread(named(chords), wordsUnder(raw, lines[at + 1] ?? ''));
    const mark = TIMES.exec(wordsOf(line).at(-1) ?? '');
    const times = mark ? Math.min(MAX_REPEAT, Math.max(1, Number(mark[1] ?? mark[2]))) : 1;
    for (let i = 0; i < times; i++) {
      bars.push(...found.map((b) => b.chords));
      words.push(...found.map((b) => b.words));
    }
  });
  if (bars.length === 0) return null;
  const kept = bars.slice(0, MAX_SHEET_BARS);
  return {
    title,
    bpm,
    beatsPerBar,
    capo,
    bars: kept.join(' | '),
    count: kept.length,
    words: words.slice(0, kept.length),
    simplified: [...simplified],
  };
}
