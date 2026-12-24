import { describe, expect, it } from 'vitest';
import { parseChordSheet, readChord } from './chord-sheet';

describe('readChord', () => {
  it('reads the ways people write chords', () => {
    for (const [text, name] of [
      ['Am', 'Am'],
      ['B♭', 'Bb'],
      ['F♯m', 'F#m'],
      ['Gmaj7', 'Gmaj7'],
      ['D/F#', 'D/F#'],
      ['A#', 'Bb'],
      ['Dmin', 'Dm'],
    ])
      expect(readChord(text!), text).toEqual({ name, exact: true });
  });
  it('simplifies the ones the games do not know', () => {
    expect(readChord('Am11')).toMatchObject({ name: 'Am', exact: false });
    expect(readChord('G7(b9)')).toMatchObject({ name: 'G7', exact: false });
  });
  it('knows a word when it sees one', () => {
    for (const w of ['Bridge', 'Chorus', 'Dad', 'Add', 'Get', 'Am I', 'Bed', 'Face', 'a', 'H', ''])
      expect(readChord(w), w).toBeNull();
  });
});

describe('parseChordSheet', () => {
  it('reads bracketed chords and ChordPro directives', () => {
    const s = parseChordSheet(`{title: A Made-up Song}
{tempo: 96}
{capo: 2}
[Verse 1]
[Am]Walking down the [F]lane
[C]Umbrella in the [G]rain
{comment: slowly}`)!;
    expect(s).toMatchObject({ title: 'A Made-up Song', bpm: 96, capo: 2, count: 4 });
    expect(s.bars).toBe('Am | F | C | G');
  });
  it('reads chords written above the words, and leaves the words out', () => {
    const s = parseChordSheet(`Chorus:
C         G7
A little made-up line
F    C
Am I going home`)!;
    expect(s.bars).toBe('C | G7 | F | C');
  });
  it('keeps the bars it is given, with splits, repeats and held chords', () => {
    expect(parseChordSheet('| C | Am F | % | G / / / |')!.bars).toBe('C | Am,F | F | G');
    expect(parseChordSheet('| C | G | x2')!.bars).toBe('C | G | C | G');
    expect(parseChordSheet('C G x3')!.count).toBe(6);
  });
  it('spreads chords over the time asked for', () => {
    expect(parseChordSheet('[C][F][G]', 0.5)!.bars).toBe('C,F | G');
    expect(parseChordSheet('[C][F]', 2)!.bars).toBe('C | C | F | F');
  });
  it('says which chords it made simpler', () => {
    expect(parseChordSheet('[Am11]x [C]y')!.simplified).toEqual(['Am11 → Am']);
  });
  it('reads a waltz, and never more than it should', () => {
    expect(parseChordSheet('{time: 3/4}\n[C]a')!.beatsPerBar).toBe(3);
    expect(parseChordSheet('C G Am F x99\n'.repeat(50))!.count).toBe(300);
  });
  it('keeps bracketed chords in the bars written round them', () => {
    expect(parseChordSheet('| [C] la la | [Am] la [F] la | [G] la |')!.bars).toBe('C | Am,F | G');
  });
  it('keeps the words beside the bars they start in', () => {
    const inline = parseChordSheet(
      'Oh [Am]walking down the [F]lane\n[softly] [C]umbrella [G]up (x2)',
    )!;
    expect(inline.words).toEqual([
      'Oh walking down the',
      'lane',
      'umbrella',
      'up',
      'umbrella',
      'up',
    ]);
    const above = parseChordSheet(
      'C         G7\nA little made-up line\nF    C\nAm F\nplain words here',
    )!;
    // cut where the chord stands, at the start of a word; a line of chords is nobody's words
    expect(above.bars).toBe('C | G7 | F | C | Am | F');
    expect(above.words).toEqual(['A little', 'made-up line', '', '', '', 'plain words here']);
    expect(parseChordSheet('| [C] la la | % | [G]oh |')!.words).toEqual(['la la', '', 'oh']);
    expect(parseChordSheet('[C]one [F]two [G]three', 0.5)!.words).toEqual(['one two', 'three']);
    expect(parseChordSheet('[C]one [F]two', 2)!.words).toEqual(['one', '', 'two', '']);
  });
  it('takes no longer over a line made to be slow', () => {
    const began = Date.now();
    for (const nasty of ['9', ':', '[', '[\\', 'bpm ', '{_ ', 'A#', 'x '])
      parseChordSheet(nasty.repeat(200_000));
    expect(Date.now() - began).toBeLessThan(1500);
  });
  it('finds nothing where there is nothing', () => {
    expect(parseChordSheet('Just some words\nand [Chorus] a heading')).toBeNull();
    expect(parseChordSheet('')).toBeNull();
  });
});
