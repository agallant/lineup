import { drillId } from '@lineup/core';
import { describe, expect, it } from 'vitest';
import { KnownChordStore, chordSongs, chordUnlocks, knownChords, songChords } from './known-chords';
import { RunStore } from './practice-run';
import {
  PracticeStore,
  SESSION_PROFILES,
  planSession,
  sessionCounts,
  type SessionInput,
} from './practice-session';
import { ProgressStore, playListeners } from './progress';
import { ShelfStore, canKeep, describeSong } from './shelf';
import { UserSongStore } from './user-songs';
import type { Skill } from './skills';
import { playerLevel, ratedSongs, suggestSong } from './suggest';
import type { BestScore } from './scores';

const memory = () => {
  const m = new Map<string, string>();
  return {
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
  };
};
const blocked = {
  getItem: () => null,
  setItem: () => {
    throw new Error('full');
  },
  removeItem: () => undefined,
};
const now = new Date(2026, 11, 24, 12);
const entry = (key: string, accuracy: number, at = '2026-12-20T10:00:00Z') => ({
  key,
  best: { score: 1, accuracy, grade: 'A', at } satisfies BestScore,
});
const NONE = { ukulele: {}, guitar: {} };

describe('chords known', () => {
  it('come from songs cleared whole, for the instrument they were played on', () => {
    const known = (key: string, accuracy = 0.85) =>
      [...knownChords('ukulele', [entry(key, accuracy)], [], NONE)].sort();
    expect(known('ukulele-strum|strum-blues|x1')).toEqual(['C', 'F', 'G7']);
    expect(known('ukulele-strum|strum-blues|x1', 0.7)).toEqual([]);
    expect(known('ukulele-strum|strum-blues|x1|part1')).toEqual([]);
    expect(known('ukulele-strum|strum-blues|x1|easier')).toEqual([]);
    expect(known('guitar-strum|strum-blues|x1')).toEqual([]);
    expect(known('ukulele-strum|my-abc|x1')).toEqual([]);
  });
  it('can be ticked and unticked by hand', () => {
    const store = new KnownChordStore(memory());
    store.set('ukulele', 'F', false);
    store.set('ukulele', 'Bb', true);
    const k = knownChords('ukulele', [entry('ukulele-strum|strum-blues|x1', 1)], [], store.get());
    expect([...k].sort()).toEqual(['Bb', 'C', 'G7']);
  });
  it('open songs, and the chord that opens most comes first', () => {
    const songs = [
      { id: 'a', title: 'A', chords: ['C', 'F'] },
      { id: 'b', title: 'B', chords: ['C', 'G'] },
      { id: 'c', title: 'C', chords: ['F', 'G'] },
      { id: 'd', title: 'D', chords: ['C', 'E', 'Bb'] },
      { id: 'e', title: 'E', chords: ['C', 'E'] },
    ];
    const u = chordUnlocks(new Set(['C', 'F']), songs);
    expect(u.playable.map((s) => s.id)).toEqual(['a']);
    expect(u.next.map((n) => [n.chord, n.songs.length])).toEqual([
      ['G', 2],
      ['E', 1],
    ]);
  });
  it('four easy chords already open a good part of the library', () => {
    const u = chordUnlocks(new Set(['C', 'G', 'Am', 'F']), chordSongs('ukulele'));
    expect(u.playable.length).toBeGreaterThan(30);
  });
});

describe('suggestSong', () => {
  it('starts a new player on the learning path', () => {
    expect(suggestSong('voice', [], { now })?.songId).toBe('sing-hot-cross-buns');
  });
  it('steps up from what has been cleared and is steady within a day', () => {
    const cleared = ratedSongs('voice')
      .filter((s) => s.category === 'song' && s.rating === 3)
      .slice(0, 3)
      .map((s) => entry(`voice|${s.id}|normal`, 0.9));
    expect(playerLevel('voice', cleared)).toBe(3);
    const s = suggestSong('voice', cleared, { now })!;
    expect(s.rating).toBeGreaterThanOrEqual(3);
    expect(s.rating).toBeLessThanOrEqual(5);
    expect(suggestSong('voice', cleared, { now })).toEqual(s);
    expect(suggestSong('voice', cleared, { now, skip: new Set([s.songId]) })!.songId).not.toBe(
      s.songId,
    );
  });
  it('prefers chord songs with at most one new chord', () => {
    const known = new Set(['C', 'G', 'Am', 'F']);
    const s = suggestSong('ukulele-strum', [], { now, known })!;
    const chords = ratedSongs('ukulele-strum').find((x) => x.id === s.songId)!.chords;
    expect(chords.filter((c) => !known.has(c)).length).toBeLessThanOrEqual(1);
    expect(s.why).toMatch(/chord/);
  });
});

describe('planSession', () => {
  const input = (over: Partial<SessionInput>): SessionInput => ({
    profileId: 'ukulele-strum',
    minutes: 10,
    entries: [],
    changes: [],
    shelf: [],
    dailies: [],
    now,
    ...over,
  });
  const slow: Skill = {
    kind: 'change',
    instrument: 'ukulele',
    name: 'C>F#m',
    n: 20,
    accuracy: 0.5,
    lateMs: 60,
    trend: null,
  };
  it('gives every instrument a full plan near its length, with nothing twice', () => {
    for (const { id } of SESSION_PROFILES) {
      for (const minutes of [10, 20] as const) {
        const plan = planSession(input({ profileId: id, minutes }));
        const total = plan.reduce((a, i) => a + i.seconds, 0) / 60;
        expect(plan[0]!.label, id).toBe('Warm-up');
        expect(plan.at(-1)!.label).toBe('Ear training');
        expect(plan.length, id).toBe(minutes === 10 ? 5 : 7);
        expect(plan.every((i) => i.times >= 1 && i.times <= 6)).toBe(true);
        expect(new Set(plan.map((i) => i.href)).size).toBe(plan.length);
        expect(total, `${id} ${minutes}`).toBeGreaterThan(minutes * 0.7);
        expect(total, `${id} ${minutes}`).toBeLessThan(minutes * 1.3);
      }
    }
  });
  it('drills the change that slows this player down, on this instrument', () => {
    const plan = planSession(input({ changes: [slow] }));
    expect(plan[1]!.href).toContain(encodeURIComponent(drillId('C', 'F#m')));
    const guitar = planSession(input({ profileId: 'guitar-strum', changes: [slow] }));
    expect(guitar.some((i) => i.href.includes('drill-'))).toBe(false);
  });
  it('reviews a song of the player’s own from the shelf', () => {
    const shelf = [{ profileId: 'ukulele-strum', songId: 'my-a' }];
    const own = { ...ratedSongs('ukulele-strum')[0]!, id: 'my-a', title: 'Mine', seconds: 40 };
    const plan = planSession(input({ shelf, mine: [own] }));
    expect(plan.find((i) => i.label === 'Review')).toMatchObject({ songId: 'my-a' });
  });
  it('still suggests on one instrument what is on the shelf of another', () => {
    const plan = planSession(input({}));
    const fresh = plan.find((i) => i.label === 'New song')!.songId!;
    const elsewhere = [{ profileId: 'guitar-strum', songId: fresh }];
    expect(planSession(input({ shelf: elsewhere })).some((i) => i.songId === fresh)).toBe(true);
  });
  it('reviews the shelf first and adds the challenge to a long session once', () => {
    const shelf = [{ profileId: 'ukulele-strum', songId: 'strum-blues' }];
    const plan = planSession(input({ shelf, minutes: 20 }));
    expect(plan.find((i) => i.label === 'Review')!.href).toContain('strum-blues');
    expect(plan.filter((i) => i.href.includes('daily'))).toHaveLength(1);
    const cleared = planSession(input({ minutes: 20, dailies: ['2026-12-24|strumline'] }));
    expect(cleared.some((i) => i.href.includes('daily'))).toBe(false);
  });
});

describe('RunStore', () => {
  const item = (songId: string, profileId = 'voice') => ({
    href: `#/sing?song=${songId}`,
    title: songId,
    label: '',
    profileId,
    songId: songId === 'any' ? null : songId,
    accuracy: null,
    times: 2,
    plays: 0,
  });
  it('ticks off plays in the right game, keeps the best, and moves on', () => {
    const r = new RunStore(memory());
    r.start({ kind: 'setlist', title: 'S', items: [item('a'), item('b')] }, now);
    r.played({ profileId: 'bass', songId: 'a', accuracy: 1 }, now);
    expect(r.get(now)!.items[0]!.accuracy).toBeNull();
    r.played({ profileId: 'voice', songId: 'b', accuracy: 1 }, now);
    expect(r.get(now)!.items[0]).toMatchObject({ accuracy: null, plays: 0 });
    r.played({ profileId: 'voice', songId: 'a', accuracy: 0.9 }, now);
    r.played({ profileId: 'voice', songId: 'a', accuracy: 0.4 }, now);
    expect(r.get(now)!.items[0]).toMatchObject({ accuracy: 0.9, plays: 2 });
    expect(r.go(1, now)!.index).toBe(1);
    expect(r.go(1, now)).toBeNull();
    r.end();
    expect(r.get(now)).toBeNull();
  });
  it('takes any round where no one song is asked for', () => {
    const r = new RunStore(memory());
    r.start({ kind: 'session', title: 'S', items: [item('any', 'ear')] }, now);
    r.played({ profileId: 'ear', songId: 'ear-notes-easy', accuracy: 0.8 }, now);
    expect(r.get(now)!.items[0]!.plays).toBe(1);
  });
  it('forgets a run left for hours, and one that leads out of the app', () => {
    const store = memory();
    const r = new RunStore(store);
    r.start({ kind: 'setlist', title: 'S', items: [item('a')] }, now);
    expect(r.get(new Date(now.getTime() + 7 * 3600e3))).toBeNull();
    const bad = { ...r.get(now)!, items: [{ ...item('a'), href: 'https://example.com' }] };
    store.setItem('lineup.run.v1', JSON.stringify(bad));
    expect(r.get(now)).toBeNull();
  });
  it('is shared by every screen even when storage takes nothing', () => {
    for (const store of [null, blocked]) {
      new RunStore(store).start({ kind: 'session', title: 'S', items: [item('a')] }, now);
      // the bar above the screens has a store of its own
      const bar = new RunStore(store);
      expect(
        bar.played({ profileId: 'voice', songId: 'a', accuracy: 0.7 }, now)!.items[0]!.plays,
      ).toBe(1);
      expect(new RunStore(store).get(now)!.items[0]!.accuracy).toBe(0.7);
      bar.end();
      expect(new RunStore(store).get(now)).toBeNull();
    }
  });
  it('hears about plays from the progress store', () => {
    const heard: string[] = [];
    const tell = (p: { songId: string }) => heard.push(p.songId);
    playListeners.add(tell);
    new ProgressStore(null).recordPlay({
      profileId: 'voice',
      songId: 'a',
      accuracy: 1,
      rating: 1,
      chromatic: false,
      misses: 0,
      notes: 4,
    });
    playListeners.delete(tell);
    expect(heard).toEqual(['a']);
  });
});

it('keeps a bonus that storage would not take', () => {
  const store = { ...blocked };
  new ProgressStore(store).addBonus(50);
  const later = new ProgressStore(store);
  later.grant('session-first', now);
  expect(new ProgressStore(store).get()).toMatchObject({ xp: 50 });
  expect(new ProgressStore(store).get().achievements).toHaveProperty('session-first');
});

describe('PracticeStore', () => {
  it('counts a day once, and a rest day does not break the streak', () => {
    const p = new PracticeStore(memory());
    p.choose('bass', 20);
    expect(p.finish(new Date(2026, 11, 22, 9))).toBe(true);
    expect(p.finish(new Date(2026, 11, 22, 20))).toBe(false);
    p.finish(now);
    expect(p.streak(now)).toBe(1);
    expect(p.streak(now, { restDay: 3 })).toBe(2);
    expect(p.get()).toMatchObject({ profileId: 'bass', minutes: 20 });
  });
  it('needs half the session played', () => {
    const items = [1, null, null, 0.2].map((accuracy) => ({
      href: '#/',
      title: '',
      label: '',
      profileId: 'voice',
      songId: null,
      accuracy,
      times: 1,
      plays: 0,
    }));
    expect(sessionCounts(items)).toBe(true);
    expect(sessionCounts(items.slice(1, 3))).toBe(false);
  });
});

describe('ShelfStore', () => {
  const song = (songId: string) => ({ profileId: 'voice', songId });
  it('toggles songs, newest first, up to its limit', () => {
    const s = new ShelfStore(memory());
    expect(s.toggle(song('a'))).toBe(true);
    expect(s.toggle(song('a'))).toBe(false);
    for (let i = 0; i < 35; i++) s.toggle(song(`s${i}`));
    expect(s.shelf()).toHaveLength(30);
    expect(s.shelf()[0]!.songId).toBe('s34');
  });
  it('builds and reorders a setlist', () => {
    const s = new ShelfStore(memory());
    expect(s.create('   ')).toBeNull();
    const { id } = s.create('Jam', 5)!;
    expect(s.create('Other', 5)!.id).not.toBe(id);
    for (const x of ['a', 'b', 'c']) s.add(id, song(x));
    expect(s.move(id, 0, -1)).toBe(false);
    s.move(id, 2, -1);
    s.removeAt(id, 0);
    expect(s.setlists()[0]!.songs.map((x) => x.songId)).toEqual(['c', 'b']);
    s.remove(id);
    expect(s.setlists().map((l) => l.title)).toEqual(['Other']);
  });
  it('keeps working when storage refuses writes, and drops damaged entries', () => {
    const s = new ShelfStore(blocked);
    s.toggle(song('a'));
    expect(new ShelfStore(blocked).onShelf(song('a'))).toBe(true);
    const store = memory();
    store.setItem(
      'lineup.shelf.v1',
      '{"shelf":[{"songId":"a"},{"profileId":"voice","songId":"b"},4]}',
    );
    expect(new ShelfStore(store).shelf()).toEqual([song('b')]);
  });
  it('knows when an edited song no longer suits its instrument', () => {
    const store = new UserSongStore(memory());
    const song = store.save({ kind: 'melody', title: 'Tune', bpm: 90, key: 0, notes: 'C4 D4 E4' })!;
    const onWhistle = { profileId: 'wind', songId: song.id };
    expect(describeSong(onWhistle, store)?.title).toBe('Tune');
    store.save({ ...song, kind: 'melody', key: 0, notes: 'C3 D4 E4' });
    expect(describeSong(onWhistle, store)).toBeNull();
    expect(describeSong({ ...onWhistle, profileId: 'voice' }, store)?.title).toBe('Tune');
  });
  it('keeps only songs that can be found again', () => {
    expect(canKeep('strum-blues')).toBe(true);
    expect(canKeep(drillId('C', 'F'))).toBe(false);
    expect(canKeep('random-chords')).toBe(false);
    expect(canKeep('')).toBe(false);
  });
});

it('spells a chord one way', () => {
  const note = (chord: string) => ({ t: 0, duration: 0, expected: { chord } });
  const meta = { title: 'T', bpm: 60, countInBeats: 4 };
  expect(songChords({ version: 1, meta, notes: [note('A#'), note('Bb')] })).toEqual(['Bb']);
});
