import { describe, expect, it } from 'vitest';
import {
  canMoveChords,
  chordsEffort,
  easierShapes,
  shapeEffort,
  transposeBars,
  transposeChordName,
  transposeChords,
} from './chord-key';
import { chartChords, chordShapesFor } from './chords';
import { getProfile } from './profiles';
import { getSong, strumChart } from './songs';

const song = (bars: string) => strumChart({ title: 'T', bpm: 90 }, bars, 'D . D . D . D .');

describe('moving chords', () => {
  it('moves the root, the quality and the bass', () => {
    expect(transposeChordName('G/B', 2)).toBe('A/C#');
    expect(transposeChordName('F#m7', -1)).toBe('Fm7');
    expect(transposeChordName('C', -13)).toBe('B');
    expect(transposeChordName('hello', 3)).toBe('hello');
    expect(transposeBars('C | Am,F |G', 2)).toBe('D | Bm,G |A');
  });
  it('comes back to where it started', () => {
    const c = song('Eb | Ab | Bb7 | Cm');
    expect(transposeChords(transposeChords(c, -3), 3)).toEqual(c);
    expect(transposeChords(c, 12)).toBe(c);
  });
  it('leaves shape exercises alone: their frets are the point', () => {
    expect(canMoveChords(getSong('ex-ukulele-strum-shape-major'))).toBe(false);
    expect(canMoveChords(getSong('strum-picking'))).toBe(false);
    expect(easierShapes(getSong('ex-ukulele-strum-shape-major'), 'ukulele-strum')).toEqual([]);
  });
});

describe('easier shapes', () => {
  it('rates open chords below barre chords', () => {
    expect(shapeEffort([null, 3, 2, 0, 1, 0])).toBeLessThan(shapeEffort([1, 3, 3, 2, 1, 1]));
    expect(shapeEffort([0, 0, 0, 3])).toBe(2);
    expect(shapeEffort([0, 0, 0, 0])).toBe(0);
  });
  it('finds open shapes for a song in E flat on a guitar', () => {
    const offers = easierShapes(song('Eb | Ab | Bb | Cm'), 'guitar-strum');
    expect(offers.map((e) => [e.capo, e.chords.join(' ')])).toEqual(
      expect.arrayContaining([
        [1, 'D G A Bm'],
        [3, 'C F G Am'],
      ]),
    );
  });
  it('sounds the same with the capo on', () => {
    const profile = getProfile('guitar-strum');
    const { capo, chords } = easierShapes(song('Eb | Ab | Bb | Cm'), 'guitar-strum')[0]!;
    const classes = (names: string[], up: number) =>
      Object.values(chordShapesFor(profile, names)).map((m) =>
        [...new Set(m.map((x) => (x + up) % 12))].sort((a, b) => a - b),
      );
    expect(classes(chords, capo)).toEqual(classes(['Eb', 'Ab', 'Bb', 'Cm'], 0));
  });
  it('has nothing to offer for a song that is already easy, and always offers something easier', () => {
    expect(easierShapes(song('C | Am | F | C7'), 'ukulele-strum')).toEqual([]);
    for (const id of ['ex-ukulele-strum-blues-e', 'pop-radiohead-creep']) {
      const c = getSong(id);
      for (const e of easierShapes(c, 'ukulele-strum'))
        expect(e.effort).toBeLessThan(chordsEffort(chartChords(c), 'ukulele-strum'));
    }
  });
});
