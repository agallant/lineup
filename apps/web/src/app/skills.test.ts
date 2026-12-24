import { chartFromBeats, type Judgment } from '@lineup/core';
import { describe, expect, it } from 'vitest';
import { SkillStore, changeCost, improvedSongs, slowChanges, tallyJudgments } from './skills';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
const strums = (chords: string[], play: (i: number) => { credit: number; ms: number | null }) =>
  chartFromBeats(
    { title: 'T', bpm: 60 },
    chords.map((chord, beat) => ({ beat, lane: 'down', expected: { chord } })),
  ).notes.map((note, noteIndex): Judgment => {
    const { credit, ms } = play(noteIndex);
    return {
      noteIndex,
      note,
      grade: credit === 0 ? 'miss' : credit === 1 ? 'perfect' : 'good',
      credit,
      timingError: ms === null ? null : ms / 1000,
      reason: null,
      resolvedAt: note.t,
    };
  });

describe('tallyJudgments', () => {
  it('counts a change on the first stroke of the new chord only', () => {
    const t = tallyJudgments(
      'ukulele-strum',
      strums(['C', 'C', 'G7', 'G7', 'C'], (i) => ({ credit: i === 2 ? 0 : 1, ms: 10 })),
    );
    expect(t['change|ukulele|C>G7']).toEqual([1, 0, 0, 0]);
    expect(t['change|ukulele|G7>C']).toEqual([1, 1, 1, 10]);
    expect(t['chord|ukulele|C']![0]).toBe(3);
  });
  it('keeps the ukulele and every guitar tuning apart from each other', () => {
    const j = strums(['C'], () => ({ credit: 1, ms: 0 }));
    expect(Object.keys(tallyJudgments('guitar-strum-dropd', j))).toEqual(['chord|guitar|C']);
  });
});

describe('SkillStore', () => {
  const now = new Date(2026, 11, 24, 12);
  const weekAgo = new Date(2026, 11, 17, 12);
  it('adds up plays, and compares this week with the ones before', () => {
    const store = memory();
    const chords = Array.from({ length: 16 }, (_, i) => (i % 2 ? 'G7' : 'C'));
    new SkillStore(store).record(
      'ukulele-strum',
      strums(chords, () => ({ credit: 0.5, ms: 80 })),
      weekAgo,
    );
    new SkillStore(store).record(
      'ukulele-strum',
      strums(chords, () => ({ credit: 1, ms: 0 })),
      now,
    );
    const change = new SkillStore(store).skills('change', now).find((s) => s.name === 'C>G7')!;
    expect(change).toMatchObject({ n: 16, accuracy: 0.75, lateMs: 40, trend: 0.5 });
  });
  it('forgets weeks out of the window and survives damaged storage', () => {
    const store = memory();
    const s = new SkillStore(store);
    s.record(
      'bass',
      strums(['C'], () => ({ credit: 1, ms: 0 })),
      new Date(2026, 8, 1),
    );
    expect(s.skills('chord', now)).toEqual([]);
    store.setItem('lineup.skills.v1', '{"weeks":{"2026-12-21":{"chord|x|C":[1,9,0,0]}},"songs":3}');
    expect(new SkillStore(store).skills('chord', now)).toEqual([]);
    store.setItem('lineup.skills.v1', 'nonsense');
    expect(new SkillStore(store).songs()).toEqual([]);
  });
  it('keeps plays that storage refused, and saves them when it can again', () => {
    const store = memory();
    let full = true;
    const s = new SkillStore({
      ...store,
      setItem: (k, v) => {
        if (full) throw new Error('full');
        store.setItem(k, v);
      },
    });
    s.record(
      'bass',
      strums(['C'], () => ({ credit: 1, ms: 0 })),
      now,
    );
    // meanwhile another tab saves a play of its own
    new SkillStore(store).recordSong('voice', 'other', { accuracy: 1, speed: 1 }, now);
    full = false;
    s.recordSong('bass', 'x', { accuracy: 1, speed: 1 }, now);
    const again = new SkillStore(store);
    expect(again.skills('chord', now)).toHaveLength(1);
    expect(again.songs().map((x) => x.songId)).toEqual(['x', 'other']);
  });
  it('files a run saved late under its own day', () => {
    const store = memory();
    let full = true;
    const s = new SkillStore({
      ...store,
      setItem: (k, v) => {
        if (full) throw new Error('full');
        store.setItem(k, v);
      },
    });
    s.recordSong('bass', 'x', { accuracy: 0.4, speed: 1 }, weekAgo);
    new SkillStore(store).recordSong('bass', 'x', { accuracy: 0.9, speed: 1 }, now);
    full = false;
    s.recordSong('bass', 'y', { accuracy: 1, speed: 1 }, now);
    const runs = new SkillStore(store).songs().find((x) => x.songId === 'x')!.runs;
    expect(runs.map((r) => r.accuracy)).toEqual([0.4, 0.9]);
  });
  it('ignores a song left playing to an empty room', () => {
    const s = new SkillStore(memory());
    const silent = strums(['C', 'F'], () => ({ credit: 0, ms: null }));
    s.record(
      'ukulele-strum',
      silent.map((j) => ({ ...j, reason: 'no-input' as const })),
      now,
    );
    s.recordSong('ukulele-strum', 'x', { accuracy: 0, speed: 1 }, now);
    expect([s.skills('chord', now), s.songs()]).toEqual([[], []]);
  });
  it('keeps the last runs of a song, latest song first', () => {
    const s = new SkillStore(memory());
    for (let i = 0; i < 20; i++)
      s.recordSong('voice', 'a', { accuracy: (i + 1) / 20, speed: 1 }, now);
    s.recordSong('voice', 'b', { accuracy: 1, speed: 1 }, now);
    expect(s.songs().map((x) => [x.songId, x.runs.length])).toEqual([
      ['b', 1],
      ['a', 12],
    ]);
  });
});

describe('what to work on', () => {
  const skill = (name: string, accuracy: number, lateMs: number | null, n = 10) => ({
    kind: 'change' as const,
    instrument: 'ukulele',
    name,
    n,
    accuracy,
    lateMs,
    trend: null,
  });
  it('ranks missed and late changes, and leaves out easy or barely played ones', () => {
    const list = slowChanges([
      skill('C>F', 0.98, 5),
      skill('C>G', 0.6, 0),
      skill('F>Bb', 0.9, 90),
      skill('A>D', 0.1, 0, 3),
    ]);
    expect(list.map((s) => s.name)).toEqual(['F>Bb', 'C>G']);
    expect(changeCost(skill('x', 1, -80))).toBe(0);
  });
  it('finds songs that got better this week', () => {
    const run = (day: string, accuracy: number) => ({ day, accuracy, speed: 1 });
    const songs = [
      { profileId: 'voice', songId: 'up', runs: [run('2026-12-10', 0.5), run('2026-12-22', 0.9)] },
      { profileId: 'voice', songId: 'flat', runs: [run('2026-12-22', 0.9)] },
      { profileId: 'voice', songId: 'old', runs: [run('2026-12-01', 0.2), run('2026-12-02', 1)] },
    ];
    expect(improvedSongs(songs, '2026-12-21')).toEqual([
      { profileId: 'voice', songId: 'up', from: 0.5, to: 0.9 },
    ]);
  });
});
