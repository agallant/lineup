import type { Judgment } from '@lineup/core';
import { describe, expect, it } from 'vitest';
import { comboMilestone, feedbackFor } from './game/feedback';
import { sectionsHtml } from './game/sections';
import { cleanRange, cleanTempo, DEFAULT_TEMPO } from './loop-controls';
import { LoopRun, loopLabel } from './loop-run';
import { chartFromBeats } from '@lineup/core';

const chart = chartFromBeats(
  { title: 'T', bpm: 120 },
  Array.from({ length: 32 }, (_, beat) => ({ beat, lane: 'hit' })),
);
const j = (over: Partial<Judgment>): Judgment => ({
  noteIndex: 0,
  note: chart.notes[0]!,
  grade: 'good',
  credit: 0.6,
  timingError: 0,
  reason: null,
  resolvedAt: 0,
  ...over,
});
const score = (accuracy: number) => ({
  score: 0,
  combo: 0,
  maxCombo: 0,
  multiplier: 1,
  counts: { perfect: 0, good: 0, miss: 0 },
  judged: 8,
  accuracy,
});

describe('loop settings', () => {
  it('makes any bar range usable', () => {
    expect(cleanRange(5, 2, 8)).toEqual({ from: 5, to: 5 });
    expect(cleanRange(NaN, NaN, 8)).toEqual({ from: 1, to: 8 });
    expect(cleanRange(-3, 99, 8)).toEqual({ from: 1, to: 8 });
  });
  it('keeps the tempo sensible, with the goal never below the start', () => {
    expect(cleanTempo(null)).toEqual(DEFAULT_TEMPO);
    expect(cleanTempo({ start: 0.9, goal: 0.5, step: 0, clean: NaN })).toEqual({
      start: 0.9,
      goal: 0.9,
      step: 0.01,
      clean: 2,
    });
  });
});

describe('LoopRun', () => {
  it('says what each pass did and when the loop is finished', () => {
    const run = new LoopRun({ from: 5, to: 8, start: 0.9, goal: 1, step: 0.1, clean: 1 });
    expect(loopLabel(run.coach)).toBe('Bars 5–8 · 90% speed · 0 of 1 clean');
    expect(run.pass(chart, score(0.7), 10)).toBe(false);
    expect(run.message).toBe('70%: again');
    expect(run.pass(chart, score(0.95), 10)).toBe(false);
    expect(run.message).toBe('95%: clean! Up to 100%');
    expect(run.pass(chart, score(1), 10)).toBe(true);
    expect(run.seconds).toBe(30);
  });
});

describe('feedback', () => {
  it('says which way a good note was off, and why a note was missed', () => {
    expect(feedbackFor(j({ grade: 'perfect' })).text).toBe('Perfect');
    expect(feedbackFor(j({ timingError: 0.06 })).text).toBe('Late');
    expect(feedbackFor(j({ timingError: -0.06 })).text).toBe('Early');
    expect(feedbackFor(j({ timingError: null })).text).toBe('Good');
    expect(feedbackFor(j({ grade: 'miss', reason: 'wrong-chord' })).text).toBe('Wrong chord');
    expect(feedbackFor(j({ grade: 'miss', reason: 'no-input' })).text).toBe('Miss');
  });
  it('marks a combo milestone once', () => {
    expect(comboMilestone(9, 10)).toBe(10);
    expect(comboMilestone(10, 11)).toBeNull();
    expect(comboMilestone(8, 26)).toBe(25);
    expect(comboMilestone(30, 0)).toBeNull();
  });
});

describe('phrase by phrase', () => {
  const all = (credit: (i: number) => number) =>
    chart.notes.map((note, noteIndex) => j({ note, noteIndex, credit: credit(noteIndex) }));
  it('offers to loop the weakest phrase', () => {
    const html = sectionsHtml(
      chart,
      all((i) => (i < 8 ? 0.2 : 1)),
    );
    expect(html).toContain('data-from="1" data-to="2"');
    expect(html).toContain('Loop bars 1–2 until clean');
  });
  it('offers nothing after a clean song', () => {
    expect(
      sectionsHtml(
        chart,
        all(() => 1),
      ),
    ).not.toContain('loop-weak');
  });
});
