import { getSong, parseDrillId, rateChart, type KeyValueStore } from '@lineup/core';
import { gameOf } from './progress';
import { lookupUserSong, type UserSongStore } from './user-songs';

const KEY = 'lineup.shelf.v1';
export const MAX_SHELF = 30;
export const MAX_SETLISTS = 20;
export const MAX_SETLIST_SONGS = 40;

/** A song in the game it is played in. */
export interface SongRef {
  profileId: string;
  songId: string;
}

export interface Setlist {
  id: string;
  title: string;
  songs: SongRef[];
}

interface State {
  shelf: SongRef[];
  setlists: Setlist[];
}

export const sameSong = (a: SongRef, b: SongRef): boolean =>
  a.profileId === b.profileId && a.songId === b.songId;

function readRefs(raw: unknown, max: number): SongRef[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((r): r is SongRef => {
      if (typeof r !== 'object' || r === null) return false;
      const e = r as Record<string, unknown>;
      return (
        typeof e['songId'] === 'string' &&
        /^[^|]{1,100}$/.test(e['songId']) &&
        typeof e['profileId'] === 'string' &&
        gameOf(e['profileId']) !== null
      );
    })
    .map(({ profileId, songId }) => ({ profileId, songId }))
    .slice(0, max);
}

function sanitize(raw: unknown): State {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>;
  const lists = Array.isArray(r['setlists']) ? (r['setlists'] as unknown[]) : [];
  return {
    shelf: readRefs(r['shelf'], MAX_SHELF),
    setlists: lists
      .flatMap((l) => {
        if (typeof l !== 'object' || l === null) return [];
        const e = l as Record<string, unknown>;
        return typeof e['id'] === 'string' &&
          /^set-[a-z0-9]{1,16}$/.test(e['id']) &&
          typeof e['title'] === 'string'
          ? [
              {
                id: e['id'],
                title: e['title'].slice(0, 60),
                songs: readRefs(e['songs'], MAX_SETLIST_SONGS),
              },
            ]
          : [];
      })
      .slice(0, MAX_SETLISTS),
  };
}

/** The songs a player is working on, and their setlists, kept on this device. */
export class ShelfStore {
  private memory: State = { shelf: [], setlists: [] };
  private blocked = false;

  constructor(private readonly store: KeyValueStore | null) {
    this.blocked = store === null;
  }

  shelf(): SongRef[] {
    return this.read().shelf;
  }

  onShelf(song: SongRef): boolean {
    return this.read().shelf.some((s) => sameSong(s, song));
  }

  /** Puts a song on the shelf or takes it off; true when it is on it now. A full shelf drops its oldest. */
  toggle(song: SongRef): boolean {
    const s = this.read();
    const on = s.shelf.some((x) => sameSong(x, song));
    s.shelf = on
      ? s.shelf.filter((x) => !sameSong(x, song))
      : [{ ...song }, ...s.shelf].slice(0, MAX_SHELF);
    this.write(s);
    return !on;
  }

  setlists(): Setlist[] {
    return this.read().setlists;
  }

  /** Starts an empty setlist, or returns null when there is no room or no title. */
  create(title: string, now = Date.now()): Setlist | null {
    const s = this.read();
    const name = title.trim().slice(0, 60);
    if (!name || s.setlists.length >= MAX_SETLISTS) return null;
    let n = now;
    while (s.setlists.some((l) => l.id === `set-${n.toString(36)}`)) n++;
    const list: Setlist = { id: `set-${n.toString(36)}`, title: name, songs: [] };
    s.setlists.push(list);
    this.write(s);
    return list;
  }

  /** Adds a song at the end; false when the list is full or gone. */
  add(id: string, song: SongRef): boolean {
    return this.change(id, (songs) =>
      songs.length < MAX_SETLIST_SONGS ? [...songs, { ...song }] : null,
    );
  }

  removeAt(id: string, index: number): boolean {
    return this.change(id, (songs) => songs.filter((_, i) => i !== index));
  }

  /** Swaps a song with the one before (-1) or after (+1) it. */
  move(id: string, index: number, by: -1 | 1): boolean {
    return this.change(id, (songs) => {
      const to = index + by;
      if (!songs[index] || !songs[to]) return null;
      const next = [...songs];
      [next[index], next[to]] = [next[to]!, next[index]!];
      return next;
    });
  }

  remove(id: string): void {
    const s = this.read();
    s.setlists = s.setlists.filter((l) => l.id !== id);
    this.write(s);
  }

  private change(id: string, edit: (songs: SongRef[]) => SongRef[] | null): boolean {
    const s = this.read();
    const list = s.setlists.find((l) => l.id === id);
    const songs = list ? edit(list.songs) : null;
    if (!list || !songs) return false;
    list.songs = songs;
    this.write(s);
    return true;
  }

  private write(s: State): void {
    this.memory = s;
    try {
      this.store?.setItem(KEY, JSON.stringify(s));
      this.blocked = this.store === null;
    } catch {
      // private window / quota: keep working in memory
      this.blocked = true;
    }
  }

  private read(): State {
    if (this.blocked) return structuredClone(this.memory);
    try {
      return sanitize(JSON.parse(this.store?.getItem(KEY) ?? 'null') as unknown);
    } catch {
      return { shelf: [], setlists: [] };
    }
  }
}

/** A song's title and difficulty, whoever wrote it; null when it no longer exists. */
export function describeSong(
  song: SongRef,
  mine: UserSongStore,
): { title: string; rating: number } | null {
  const own = lookupUserSong(song.songId, mine);
  if (own) return own;
  try {
    const chart = getSong(song.songId);
    return { title: chart.meta.title, rating: rateChart(chart).score };
  } catch {
    return null;
  }
}

/** Whether a song can be kept: random songs and drills are made afresh, not chosen from a menu. */
export const canKeep = (songId: string): boolean =>
  songId !== '' && !/^(random-|gen-)/.test(songId) && parseDrillId(songId) === null;
