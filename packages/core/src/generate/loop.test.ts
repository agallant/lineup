import { describe, expect, it } from 'vitest';
import { chartFromBeats, rescaleChart } from '../chart';
import type { Judgment } from '../judge/types';
import { getSong, strumChart } from '../songs';
import { chartChords } from '../chords';
import { chordChangeDrill, drillId, parseDrillId } from './drill';
import {
  LoopCoach,
  sectionResults,
  sliceBars,
  songBars,
  weakestSection,
  type LoopPlan,
} from './loop';

const song = chartFromBeats(
  { title: 'Eight bars', bpm: 120 },
  Array.from({ length: 32 }, (_, beat) => ({ beat, lane: 'hit' })),
);
const plan: LoopPlan = { from: 1, to: 2, start: 0.7, goal: 0.8, step: 0.05, clean: 2 };

describe('bars', () => {
  it('counts and cuts bars, whatever the speed or meter', () => {
    expect(songBars(song)).toBe(8);
    expect(songBars(rescaleChart(song, 0.5))).toBe(8);
    const cut = sliceBars(song, 3, 4)!;
    expect(cut.notes).toHaveLength(8);
    expect(cut.notes[0]!.t).toBe(0);
    const waltz = chartFromBeats(
      { title: 'W', bpm: 90, beatsPerBar: 3 },
      Array.from({ length: 12 }, (_, beat) => ({ beat })),
    );
    expect(songBars(waltz)).toBe(4);
    expect(sliceBars(waltz, 2, 2)!.notes).toHaveLength(3);
  });
  it('has nothing to loop in silent bars', () => {
    const gap = chartFromBeats({ title: 'Gap', bpm: 120 }, [{ beat: 0 }, { beat: 12 }]);
    expect(sliceBars(gap, 2, 3)).toBeNull();
  });
});

describe('LoopCoach', () => {
  it('goes up after clean passes in a row, and finishes at the goal', () => {
    const c = new LoopCoach(plan);
    expect(c.record(0.95).change).toBe('same');
    expect(c.record(0.95).change).toBe('faster');
    expect(c.speed).toBe(0.75);
    c.record(1);
    c.record(1);
    expect(c.speed).toBe(0.8);
    c.record(1);
    expect(c.done).toBe(false);
    expect(c.record(1).change).toBe('done');
    expect(c.done).toBe(true);
    expect(c.bestSpeed).toBe(0.8);
  });
  it('a rough pass starts the count again', () => {
    const c = new LoopCoach(plan);
    c.record(0.95);
    c.record(0.8);
    c.record(0.95);
    expect(c.speed).toBe(0.7);
    expect(c.cleanInRow).toBe(1);
  });
  it('eases off after three passes that fall apart, never below the start', () => {
    const c = new LoopCoach(plan);
    c.record(1);
    c.record(1);
    for (let i = 0; i < 3; i++) c.record(0.3);
    expect(c.speed).toBe(0.7);
    for (let i = 0; i < 3; i++) c.record(0.3);
    expect(c.speed).toBe(0.7);
  });
  it('reaches a goal typed with odd decimals', () => {
    const c = new LoopCoach({ ...plan, start: 0.7, goal: 0.7224, clean: 1 });
    c.record(1);
    expect(c.record(1).change).toBe('done');
  });
  it('never overshoots a goal that is not a whole number of steps away', () => {
    const c = new LoopCoach({ ...plan, start: 0.78, clean: 1 });
    c.record(1);
    expect(c.speed).toBe(0.8);
  });
});

describe('sections', () => {
  const judge = (credit: (i: number) => number): Judgment[] =>
    song.notes.map((note, noteIndex) => ({
      noteIndex,
      note,
      grade: 'good',
      credit: credit(noteIndex),
      timingError: 0,
      reason: null,
      resolvedAt: note.t,
    }));
  it('finds the phrase that went worst', () => {
    const s = sectionResults(
      song,
      judge((i) => (i >= 8 && i < 16 ? 0.25 : 1)),
    );
    expect(s.map((x) => [x.from, x.to])).toEqual([
      [1, 2],
      [3, 4],
      [5, 6],
      [7, 8],
    ]);
    expect(weakestSection(s)).toMatchObject({ from: 3, to: 4, accuracy: 0.25 });
  });
  it('suggests nothing after a clean song', () => {
    expect(
      weakestSection(
        sectionResults(
          song,
          judge(() => 1),
        ),
      ),
    ).toBeNull();
  });
});

describe('chord change drills', () => {
  it('names a drill by its chords and builds it from the id', () => {
    const id = drillId('F#m', 'G/B');
    expect(parseDrillId(id)).toEqual({ a: 'F#m', b: 'G/B' });
    expect(chartChords(getSong(id))).toEqual(['F#m', 'G/B']);
  });
  it('spells chords one way, however a song writes them', () => {
    expect(parseDrillId(drillId('E', 'G#m'))).toEqual({ a: 'E', b: 'Abm' });
    expect(parseDrillId(drillId('A#', 'Bb'))).toBeNull();
  });
  it('refuses ids that are not two different chords', () => {
    for (const id of ['drill-C~C', 'drill-C', 'drill-H~C', 'drill-C~G7|x', 'strum-blues'])
      expect(parseDrillId(id)).toBeNull();
  });
  it('ends with changes inside the bar', () => {
    const inBar9 = sliceBars(chordChangeDrill('C', 'G7'), 9, 9)!;
    expect(inBar9.notes.map((n) => n.expected!.chord)).toEqual(['C', 'C', 'G7', 'G7']);
  });
});

describe('split bars', () => {
  const meta = { title: 'S', bpm: 100 };
  it('shares a bar between chords joined by a comma', () => {
    const c = strumChart(meta, 'C,G7 | Am', 'D . D . D . D .');
    expect(c.notes.map((n) => n.expected!.chord)).toEqual([
      'C',
      'C',
      'G7',
      'G7',
      'Am',
      'Am',
      'Am',
      'Am',
    ]);
  });
  it('refuses more chords than beats and unknown chords', () => {
    expect(() => strumChart(meta, 'C,F,G,Am,C', 'D . D . D . D .')).toThrow(/too many/);
    expect(() => strumChart(meta, 'C,H', 'D . D . D . D .')).toThrow(/no ukulele fingering/);
  });
});
