import { escapeHtml } from '../audio';
import { exactSongHref } from '../collection';
import {
  KnownChordStore,
  chordSongs,
  chordUnlocks,
  knownChords,
  type ChordInstrument,
  type ChordSong,
} from '../known-chords';
import { RunStore } from '../practice-run';
import { GAMES, ProgressStore, gameOf, starText } from '../progress';
import type { Screen } from '../router';
import { openRoute } from '../run-bar';
import { starsBySong } from '../scoreboard';
import { ScoreStore } from '../scores';
import { safeLocalStorage } from '../settings';
import { ShelfStore, describeSong, type SongRef } from '../shelf';
import { songCards, wireSongFinds } from '../song-cards';
import { SkillStore, skillInstrument } from '../skills';
import { suggestSong } from '../suggest';
import { UserSongStore } from '../user-songs';

/** The profile a game's suggestion is made for, when nothing in it has been played yet. */
const USUAL: Readonly<Record<string, string>> = {
  singline: 'voice',
  windline: 'wind',
  strumline: 'ukulele-strum',
  bassline: 'bass',
  keyline: 'keyboard',
  beatline: 'clap',
};
/** The chords offered to tick before anything has been played. */
const COMMON = [
  'C',
  'G',
  'F',
  'Am',
  'D',
  'Em',
  'A',
  'Dm',
  'E',
  'G7',
  'C7',
  'A7',
  'D7',
  'E7',
  'Bm',
  'Bb',
];
/** More cards than this make a page a phone struggles with; the picker in the game has them all. */
const MAX_CARDS = 200;

/** Your songs: what to play next, what you are working on, what your chords open, and setlists. */
export const songsScreen: Screen = (root) => {
  const storage = safeLocalStorage();
  const entries = new ScoreStore(storage).entries();
  const skills = new SkillStore(storage);
  const shelf = new ShelfStore(storage);
  const marks = new KnownChordStore(storage);
  const mine = new UserSongStore(storage);
  const chordSkills = skills.skills('chord');
  const known = (i: ChordInstrument): Set<string> =>
    knownChords(i, entries, chordSkills, marks.get());
  const perGame = new ProgressStore(storage).get().perGame;

  /** The profile played last in each game, which is the one to suggest for. */
  const latest = new Map<string, { profileId: string; at: string }>();
  for (const { key, best } of entries) {
    const profileId = key.split('|')[0]!;
    const game = gameOf(profileId)?.id;
    const at = best.lastPlayed ?? best.at;
    if (game && at > (latest.get(game)?.at ?? '')) latest.set(game, { profileId, at });
  }
  let instrument: ChordInstrument =
    skillInstrument(latest.get('strumline')?.profileId ?? '') === 'guitar' ? 'guitar' : 'ukulele';

  root.innerHTML = `
    <p><a href="#/">← Home</a></p>
    <h1>Your songs</h1>
    <section class="panel"><h2>Play next</h2><ul class="menu" data-id="suggestions"></ul></section>
    <section class="panel"><h2>Working on</h2><ul class="run-list plain" data-id="shelf"></ul>
      <p class="muted" data-id="shelf-empty">Nothing yet. Tap “Work on this” under a song in any game.</p></section>
    <section class="panel">
      <h2>What your chords open</h2>
      <div class="row chips" role="group" aria-label="Instrument">
        <button data-instrument="ukulele">Ukulele</button><button data-instrument="guitar">Guitar</button>
      </div>
      <p>Tap a chord to say whether you know it. Chords from songs you clear with two stars are ticked for you.</p>
      <div class="row chips" data-id="known" role="group" aria-label="Chords you know"></div>
      <div data-id="unlocks"></div>
    </section>
    <section class="panel"><h2>Setlists</h2>
      <div data-id="setlists"></div>
      <div class="row"><label>New setlist <input type="text" data-id="setlist-name" maxlength="60" placeholder="Sunday jam" /></label>
        <button data-id="setlist-create">Create</button></div>
      <p class="status" data-id="setlist-status" role="status"></p>
    </section>`;
  const $ = <T extends HTMLElement>(id: string): T =>
    root.querySelector<T>(`[data-id="${id}"]`) as T;

  // ---- play next: the games played, most played first; every game for a new player
  const drawSuggestions = (): void => {
    const played = GAMES.filter((g) => g.id !== 'ear' && (perGame[g.id] ?? 0) > 0).sort(
      (a, b) => (perGame[b.id] ?? 0) - (perGame[a.id] ?? 0),
    );
    const games = played.length ? played : GAMES.filter((g) => g.id !== 'ear');
    $('suggestions').innerHTML = games
      .flatMap((g) => {
        const profileId = latest.get(g.id)?.profileId ?? USUAL[g.id]!;
        const i = skillInstrument(profileId);
        const skip = new Set(
          shelf
            .shelf()
            .filter((x) => x.profileId === profileId)
            .map((x) => x.songId),
        );
        const s = suggestSong(profileId, entries, {
          skip,
          ...(i === 'ukulele' || i === 'guitar' ? { known: known(i) } : {}),
        });
        return s
          ? [
              `<li><a class="card" data-suggest="${g.id}" href="${escapeHtml(exactSongHref(s.profileId, s.songId))}"><strong>${escapeHtml(s.title)}</strong>
                <span>${escapeHtml(s.why)}</span><span>${g.label} · difficulty ${s.rating}</span></a></li>`,
            ]
          : [];
      })
      .join('');
  };

  // ---- working on
  const songLink = (s: SongRef): string => {
    const d = describeSong(s, mine);
    return d
      ? `<a href="${escapeHtml(exactSongHref(s.profileId, s.songId))}">${escapeHtml(d.title)}</a> <span class="muted">${gameOf(s.profileId)?.label ?? ''} · difficulty ${d.rating}</span>`
      : '<span class="muted">A song that is no longer here</span>';
  };
  const drawShelf = (): void => {
    const list = shelf.shelf();
    $('shelf-empty').hidden = list.length > 0;
    $('shelf').innerHTML = list
      .map(
        (s, i) =>
          `<li><span>${songLink(s)}</span><button data-off="${i}" aria-label="Take ${escapeHtml(describeSong(s, mine)?.title ?? 'this song')} off the list">Done</button></li>`,
      )
      .join('');
  };
  $('shelf').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('[data-off]');
    const s = b && shelf.shelf()[Number(b.dataset['off'])];
    if (!s) return;
    shelf.toggle(s);
    drawShelf();
    drawSuggestions();
  });

  // ---- chords
  const profileOf = (): string => (instrument === 'guitar' ? 'guitar-strum' : 'ukulele-strum');
  const cards = (songs: readonly ChordSong[]): string => {
    const stars = starsBySong(entries, profileOf());
    return songCards(
      songs.slice(0, MAX_CARDS).map((s) => {
        const n = stars.get(s.id);
        return {
          done: (n ?? 0) >= 3,
          html: `<li class="${n === undefined ? 'new' : n >= 3 ? 'cleared' : ''}"><a href="${escapeHtml(exactSongHref(profileOf(), s.id))}"><span class="stars" aria-label="${n ?? 0} of 3 stars">${starText(n ?? 0)}</span> ${escapeHtml(s.title)}</a></li>`,
        };
      }),
    );
  };
  const drawChords = (): void => {
    const have = known(instrument);
    const { playable, next } = chordUnlocks(have, chordSongs(instrument));
    for (const b of root.querySelectorAll<HTMLButtonElement>('[data-instrument]'))
      b.setAttribute('aria-pressed', String(b.dataset['instrument'] === instrument));
    const names = [...new Set([...COMMON, ...have, ...next.map((n) => n.chord)])];
    $('known').innerHTML = names
      .map(
        (c) =>
          `<button data-chord="${escapeHtml(c)}" aria-pressed="${have.has(c)}">${escapeHtml(c)}</button>`,
      )
      .join('');
    const more = playable.length > MAX_CARDS ? ` The first ${MAX_CARDS} are listed.` : '';
    $('unlocks').innerHTML = `
      <h3 data-id="playable-count">${playable.length} ${playable.length === 1 ? 'song' : 'songs'} you can play now</h3>
      ${more ? `<p class="muted">${more}</p>` : ''}
      ${playable.length ? cards(playable) : '<p class="muted">Tick two or three chords you know to see what they open.</p>'}
      ${
        next.length
          ? `<h3>One chord away</h3>${next
              .map(
                (
                  n,
                ) => `<details data-unlock="${escapeHtml(n.chord)}"><summary><strong>${escapeHtml(n.chord)}</strong> opens ${n.songs.length} more ${n.songs.length === 1 ? 'song' : 'songs'}</summary>
              <p><a href="#/chords?chord=${encodeURIComponent(n.chord)}&amp;instrument=${instrument}">How to finger ${escapeHtml(n.chord)}</a></p>
              ${cards(n.songs)}</details>`,
              )
              .join('')}`
          : ''
      }`;
  };
  const onChord = (e: Event): void => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>(
      '[data-chord], [data-instrument]',
    );
    if (!b) return;
    if (b.dataset['instrument']) instrument = b.dataset['instrument'] as ChordInstrument;
    else marks.set(instrument, b.dataset['chord']!, b.getAttribute('aria-pressed') !== 'true');
    const chord = b.dataset['chord'];
    drawChords();
    drawSuggestions();
    // the buttons were redrawn: keep the keyboard where it was
    if (chord) root.querySelector<HTMLElement>(`[data-chord="${CSS.escape(chord)}"]`)?.focus();
  };
  root.addEventListener('click', onChord);

  // ---- setlists
  const drawSetlists = (open?: string): void => {
    $('setlists').innerHTML =
      shelf
        .setlists()
        .map(
          (l) => `<details data-setlist="${l.id}" ${l.id === open ? 'open' : ''}>
        <summary><strong>${escapeHtml(l.title)}</strong> ${l.songs.length} ${l.songs.length === 1 ? 'song' : 'songs'}</summary>
        <ol class="run-list">${l.songs
          .map(
            (s, i) => `<li><span>${songLink(s)}</span><span class="row">
            <button data-act="up" data-i="${i}" aria-label="Move up" ${i === 0 ? 'disabled' : ''}>↑</button>
            <button data-act="down" data-i="${i}" aria-label="Move down" ${i === l.songs.length - 1 ? 'disabled' : ''}>↓</button>
            <button data-act="drop" data-i="${i}" aria-label="Remove from the setlist">✕</button></span></li>`,
          )
          .join('')}</ol>
        ${l.songs.length ? '' : '<p class="muted">Empty. Choose a song in any game and use “Add to…” under it.</p>'}
        <div class="row"><button class="primary" data-act="play" ${l.songs.length ? '' : 'disabled'}>Play it through</button>
          <button data-act="delete" class="danger">Delete setlist</button></div>
      </details>`,
        )
        .join('') || '<p class="muted">None yet. A setlist is songs to play through in order.</p>';
  };
  $('setlists').addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest<HTMLButtonElement>('button[data-act]');
    const id = b?.closest<HTMLElement>('[data-setlist]')?.dataset['setlist'];
    if (!b || !id) return;
    const i = Number(b.dataset['i']);
    const act = b.dataset['act'];
    if (act === 'up') shelf.move(id, i, -1);
    else if (act === 'down') shelf.move(id, i, 1);
    else if (act === 'drop') shelf.removeAt(id, i);
    else if (act === 'delete') shelf.remove(id);
    else if (act === 'play') {
      const list = shelf.setlists().find((l) => l.id === id);
      const run = new RunStore(storage).start({
        kind: 'setlist',
        title: list?.title ?? '',
        items: (list?.songs ?? []).flatMap((s) => {
          const d = describeSong(s, mine);
          return d
            ? [
                {
                  href: exactSongHref(s.profileId, s.songId),
                  title: d.title,
                  label: '',
                  profileId: s.profileId,
                  songId: s.songId,
                  accuracy: null,
                  times: 1,
                  plays: 0,
                },
              ]
            : [];
        }),
      });
      if (run) return openRoute(run.items[0]!.href);
      $('setlist-status').textContent = 'None of those songs are here any more.';
    }
    drawSetlists(id);
  });
  $('setlist-create').addEventListener('click', () => {
    const input = $<HTMLInputElement>('setlist-name');
    const made = shelf.create(input.value);
    $('setlist-status').textContent = made
      ? `Made “${made.title}”. Add songs from the page of any game.`
      : input.value.trim()
        ? 'No room for another setlist: delete one first.'
        : 'Give it a name first.';
    if (made) input.value = '';
    drawSetlists(made?.id);
  });

  drawSuggestions();
  drawShelf();
  drawChords();
  drawSetlists();
  wireSongFinds(root);
  // the page itself outlives this screen
  return () => root.removeEventListener('click', onChord);
};
