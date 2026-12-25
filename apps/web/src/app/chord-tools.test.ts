import { chartChords, getSong } from '@lineup/core';
import { describe, expect, it } from 'vitest';
import { CapoStore, capoValue, parseCapo } from './capo';
import { knownChords } from './known-chords';
import { buildPacks } from './packs';
import { isPlainVariant, variantLabel } from './scoreboard';
import { compileSong, songFromText, songToText } from './user-songs';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};

describe('pasting a chord sheet', () => {
  const sheet = '{title: Rainy Lane}\n{capo: 2}\n[Am11]Walking [F]on\n[C]and [G]on';
  it('becomes a chord song that plays, and says what to check', () => {
    const r = songFromText(sheet);
    if (!r.ok || r.song.kind !== 'chords') throw new Error('expected a chord song');
    expect(r.song).toMatchObject({ title: 'Rainy Lane', bars: 'Am | F | C | G', bpm: 90 });
    expect(r.note).toBe(
      '4 bars of chords. The sheet gives no tempo, so set it. The sheet asks for a capo on fret 2. Made simpler: Am11 → Am.',
    );
    const made = compileSong({ ...r.song, id: 'my-a' });
    if (!made.ok) throw new Error(made.error);
    expect(chartChords(made.charts[0]!.chart)).toEqual(['Am', 'F', 'C', 'G']);
  });
  it('fits two chords in a bar when asked', () => {
    const r = songFromText(sheet, 0.5);
    expect(r.ok && r.song.kind === 'chords' && r.song.bars).toBe('Am,F | C,G');
  });
  it('cuts a very long sheet at a bar line', () => {
    const r = songFromText('F#maj7 G#maj7 A#maj7 C#maj7 x8\n'.repeat(40));
    if (!r.ok || r.song.kind !== 'chords') throw new Error('expected a chord song');
    expect(r.song.bars.length).toBeLessThanOrEqual(4000);
    expect(r.song.bars).toMatch(/maj7$/);
  });
  it('still reads ABC tunes and songs copied from the app', () => {
    const abc = songFromText('X:1\nT:Tune\nM:4/4\nL:1/4\nK:C\nC D E F | G A B c |');
    expect(abc.ok && abc.song.kind).toBe('melody');
    const text = songToText({
      id: 'my-a',
      kind: 'chords',
      title: 'Mine',
      bpm: 80,
      bars: 'C,F | G',
      pattern: 'D . D . D . D .',
      beatsPerBar: 4,
    });
    expect(songFromText(text)).toMatchObject({ ok: true, song: { bars: 'C,F | G' } });
  });
});

describe('capo choices', () => {
  it('are kept per song and instrument', () => {
    const store = memory();
    new CapoStore(store).set('guitar-strum', 'a', { capo: 3, on: true });
    const s = new CapoStore(store);
    expect(s.get('guitar-strum', 'a')).toEqual({ capo: 3, on: true });
    expect(s.get('ukulele-strum', 'a')).toBeNull();
    s.set('guitar-strum', 'a', null);
    expect(s.get('guitar-strum', 'a')).toBeNull();
  });
  it('read only what they wrote', () => {
    expect(parseCapo(capoValue({ capo: 5, on: false }))).toEqual({ capo: 5, on: false });
    for (const v of ['', 'c0', 'c9', 'x3', 3, null]) expect(parseCapo(v)).toBeNull();
  });
  it('earn the song its stars, but not the chords it was written in', () => {
    expect(isPlainVariant('x1|capo3')).toBe(true);
    expect(variantLabel('x1|capo3')).toBe('easier shapes');
    const best = { score: 1, accuracy: 1, grade: 'A', at: '2026-12-20T10:00:00Z' };
    const entries = [{ key: 'ukulele-strum|strum-blues|x1|capo3', best }];
    expect(knownChords('ukulele', entries, [], { ukulele: {}, guitar: {} }).size).toBe(0);
  });
});

describe('packs by chords', () => {
  const packs = new Map(buildPacks([]).map((p) => [p.id, p] as const));
  it('hold songs with that many chords', () => {
    const count = (id: string) =>
      packs.get(id)!.songs.map((s) => chartChords(getSong(s.songId)).length);
    expect(count('one-two-chords').every((n) => n === 1 || n === 2)).toBe(true);
    expect(count('three-chords').every((n) => n === 3)).toBe(true);
  });
  it('a first song in every style takes a few of each', () => {
    const n = packs.get('genre-firsts')!.songs.length;
    expect(n).toBe(24);
  });
  it('the campfire has its strummed songs', () => {
    expect(packs.get('campfire')!.songs.filter((s) => s.songId.startsWith('pop-'))).toHaveLength(
      12,
    );
  });
});
