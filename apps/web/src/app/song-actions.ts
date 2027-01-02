import { ShelfStore, canKeep, type SongRef } from './shelf';
import type { KeyValueStore } from '@lineup/core';

/**
 * "Working on this" and "Add to a setlist" for the song chosen on a set-up page. `sync` redraws them
 * for the song now chosen; they are hidden for random songs and drills, which have no lasting entry.
 */
export function mountSongActions(
  box: HTMLElement,
  store: KeyValueStore | null,
  song: () => SongRef,
): { sync: () => void } {
  const shelf = new ShelfStore(store);
  box.classList.add('row');
  box.innerHTML = `
    <button data-id="shelf-toggle" aria-pressed="false"></button>
    <label>Setlist <select data-id="setlist-add"></select></label>
    <span class="muted" data-id="actions-status" role="status"></span>`;
  const toggle = box.querySelector<HTMLButtonElement>('[data-id=shelf-toggle]')!;
  const add = box.querySelector<HTMLSelectElement>('[data-id=setlist-add]')!;
  const status = box.querySelector<HTMLElement>('[data-id=actions-status]')!;
  const sync = (): void => {
    const s = song();
    box.hidden = !canKeep(s.songId);
    const on = shelf.onShelf(s);
    toggle.setAttribute('aria-pressed', String(on));
    toggle.textContent = on ? '★ Working on this' : '☆ Work on this';
    add.replaceChildren(
      new Option('Add to…', ''),
      ...shelf.setlists().map((l) => new Option(`${l.title} (${l.songs.length})`, l.id)),
      new Option('New setlist', 'new'),
    );
    status.textContent = '';
  };
  toggle.addEventListener('click', () => {
    shelf.toggle(song());
    sync();
  });
  add.addEventListener('change', () => {
    const id =
      add.value === 'new' ? shelf.create(`Setlist ${shelf.setlists().length + 1}`)?.id : add.value;
    const title = shelf.setlists().find((l) => l.id === id)?.title;
    const ok = id ? shelf.add(id, song()) : false;
    sync();
    status.textContent = ok ? `Added to ${title}.` : 'No room: remove something first.';
  });
  return { sync };
}
