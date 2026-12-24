import { midiToMelody, midiToRhythm, parseMidi, type MidiFile, type MidiTrack } from '@lineup/core';
import type { NewUserSong } from './user-songs';

/** Names a melody track tends to go by. */
const TUNE = /melody|tune|vocal|voice|lead|sing|solo|flute|whistle/i;

const average = (t: MidiTrack): number =>
  t.notes.reduce((a, n) => a + n.pitch, 0) / Math.max(1, t.notes.length);

/**
 * The track most likely to be the tune: one named like it, or else the highest of the tracks with a
 * good share of the notes (a bass line is low, and a countermelody short). Drums when that is all there is.
 */
export function pickTrack(file: MidiFile): MidiTrack | null {
  const melodic = file.tracks.filter((t) => !t.drum && t.notes.length > 0);
  const most = Math.max(0, ...melodic.map((t) => t.notes.length));
  const named = melodic.find((t) => TUNE.test(t.name) && t.notes.length >= 4);
  if (named) return named;
  return (
    melodic.filter((t) => t.notes.length >= most / 4).sort((a, b) => average(b) - average(a))[0] ??
    file.tracks.find((t) => t.drum && t.notes.length > 0) ??
    null
  );
}

/** A track as a song to save, and what to say about it. Throws in plain words when it holds no song. */
export function songFromTrack(
  file: MidiFile,
  track: MidiTrack,
  name: string,
): { song: NewUserSong; note: string } {
  const title = (file.title || name || 'MIDI tune').slice(0, 80);
  const bpm = Math.min(240, Math.max(30, Math.round(file.bpm)));
  if (track.drum) {
    const r = midiToRhythm(track, file.ppq, file.beatsPerBar);
    return {
      song: {
        kind: 'rhythm',
        title,
        bpm,
        profile: 'drum-kit',
        lanes: r.lanes,
        stepsPerBeat: r.stepsPerBeat,
      },
      note: `Read ${r.bars} ${r.bars === 1 ? 'bar' : 'bars'} of drums.`,
    };
  }
  const m = midiToMelody(track, file.ppq);
  return {
    song: { kind: 'melody', title, bpm, key: m.key, notes: m.notes },
    note:
      m.kept < m.found ? `Used the first ${m.kept} of ${m.found} notes.` : `Read ${m.kept} notes.`,
  };
}

/** The name of a file without its ending. */
export const tuneName = (file: string): string => file.replace(/\.midi?$/i, '');

/** Reads several MIDI files, each as its likeliest tune. A file that cannot be used is named, not fatal. */
export function songsFromFiles(files: readonly { name: string; bytes: Uint8Array }[]): {
  songs: NewUserSong[];
  failed: string[];
} {
  const songs: NewUserSong[] = [];
  const failed: string[] = [];
  for (const { name, bytes } of [...files].sort((a, b) =>
    a.name.localeCompare(b.name, undefined, { numeric: true }),
  )) {
    try {
      const file = parseMidi(bytes);
      const track = pickTrack(file);
      if (!track) throw new Error('no notes');
      // the file's own name tells tunes in a folder apart better than a title they may all share
      songs.push({
        ...songFromTrack(file, track, tuneName(name)).song,
        title: tuneName(name).slice(0, 80),
      });
    } catch {
      failed.push(name);
    }
  }
  return { songs, failed };
}
