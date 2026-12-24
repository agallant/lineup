import { chartToMidi, getSong, type MidiFile, type MidiNote } from '@lineup/core';
import { describe, expect, it } from 'vitest';
import { packRows, unpackRows } from '../../pack-songs';
import { barWords } from './lyrics';
import { pickTrack, songsFromFiles } from './midi-import';
import { compileSong, songFromText, songToText } from './user-songs';

const track = (name: string, pitch: number, count: number, drum = false) => ({
  name,
  channel: drum ? 9 : 0,
  drum,
  notes: Array.from(
    { length: count },
    (_, i) => ({ pitch, start: i, end: i + 1 }) as never as MidiNote,
  ),
});
const file = (...tracks: MidiFile['tracks']): MidiFile => ({
  ppq: 1,
  bpm: 100,
  beatsPerBar: 4,
  title: '',
  tracks,
});

describe('several MIDI files at once', () => {
  it('takes the likeliest tune of a file', () => {
    const bass = track('Bass', 40, 60);
    const high = track('Strings', 72, 50);
    const bell = track('Bell', 96, 3);
    const drums = track('Kit', 36, 90, true);
    expect(pickTrack(file(bass, high, bell, drums))).toBe(high);
    expect(pickTrack(file(high, track('Lead vocal', 60, 30)))!.name).toBe('Lead vocal');
    expect(pickTrack(file(drums))).toBe(drums);
    expect(pickTrack(file())).toBeNull();
  });
  it('reads them in order, and names the ones it cannot', () => {
    const tune = chartToMidi(getSong('singline-scale'));
    const { songs, failed } = songsFromFiles([
      { name: '10 Ten.mid', bytes: tune },
      { name: 'broken.mid', bytes: new Uint8Array([1, 2, 3]) },
      { name: '2 Two.midi', bytes: tune },
    ]);
    expect(songs.map((s) => s.title)).toEqual(['2 Two', '10 Ten']);
    expect(failed).toEqual(['broken.mid']);
    for (const s of songs) expect(compileSong({ ...s, id: 'my-a' }).ok).toBe(true);
  });
});

describe('words of a chord song', () => {
  it('arrive with a pasted sheet and travel with the song', () => {
    const r = songFromText('[C]one [F]two\n[G]three');
    if (!r.ok || r.song.kind !== 'chords') throw new Error('expected a chord song');
    expect(barWords(r.song.words)).toEqual(['one', 'two', 'three']);
    const again = songFromText(songToText({ ...r.song, id: 'my-a' }));
    expect(again).toMatchObject({ ok: true, song: { words: r.song.words } });
  });
  it('are left out when there are none', () => {
    const r = songFromText('C F G');
    expect(r.ok && 'words' in r.song).toBe(false);
    expect(barWords(' | | ')).toEqual([]);
    expect(barWords(undefined)).toEqual([]);
  });
});

it('packs the song table without changing it', () => {
  const rows = [
    { title: 'A: "b"', year: 1968, bars: 'C | F G | C' },
    { title: 'É\\', year: 0, bars: 'Am' },
  ];
  expect(unpackRows(packRows(rows))).toEqual(rows);
});
