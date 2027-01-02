import { escapeHtml } from './audio';
import { RunStore, type Run } from './practice-run';
import { playListeners } from './progress';
import { safeLocalStorage } from './settings';

/** Opens a route, also when it is the one already open (the same song twice in a setlist). */
export function openRoute(href: string): void {
  if (location.hash === href) window.dispatchEvent(new HashChangeEvent('hashchange'));
  else location.hash = href;
}

/** Where a finished run is summed up. */
const doneRoute = (run: Run): string => `#/practice?done=${run.kind}`;

/**
 * The bar above every screen while a setlist or practice session is being played: which item this is,
 * whether it has been played, and the way to the next one. It steps aside while a song is on the stage.
 */
export function mountRunBar(before: HTMLElement): void {
  const store = new RunStore(safeLocalStorage());
  const bar = document.createElement('section');
  bar.id = 'run-bar';
  bar.setAttribute('aria-label', 'Practice in progress');
  bar.hidden = true;
  before.before(bar);

  const draw = (): void => {
    const run = store.get();
    const item = run?.items[run.index];
    bar.hidden = !run || !item || /^#\/practice\b/.test(location.hash);
    if (!run || !item) return;
    const last = run.index === run.items.length - 1;
    const played = item.plays >= item.times;
    const state = [
      played ? '✓' : '',
      item.times > 1 ? `${item.plays} of ${item.times} plays` : '',
      item.accuracy !== null ? `best ${Math.round(item.accuracy * 100)}%` : '',
    ].filter(Boolean);
    bar.innerHTML = `
      <p><span class="muted">${escapeHtml(run.title)} · ${run.index + 1} of ${run.items.length}</span><br />
        <strong>${escapeHtml(item.label ? `${item.label}: ${item.title}` : item.title)}</strong>
        <span data-id="run-state" role="status">${state.length ? ` ${state.join(' · ')}` : ''}</span></p>
      <div class="row">
        <button data-id="run-open">Open it</button>
        <button data-id="run-next" class="${played ? 'primary' : ''}">${last ? 'Finish' : item.plays > 0 ? 'Next' : 'Skip'}</button>
        <button data-id="run-end">End</button>
      </div>`;
    // the page may have wandered off to another screen: a way back to the item
    bar.querySelector<HTMLElement>('[data-id=run-open]')!.hidden = location.hash === item.href;
    const on = (id: string, f: () => void) =>
      bar.querySelector(`[data-id=${id}]`)!.addEventListener('click', f);
    on('run-open', () => openRoute(item.href));
    on('run-next', () => {
      const next = store.go(1);
      openRoute(next ? next.items[next.index]!.href : doneRoute(run));
      draw();
    });
    on('run-end', () => openRoute(doneRoute(run)));
  };
  playListeners.add((play) => {
    if (store.get()) {
      store.played(play.profileId, play.accuracy);
      draw();
    }
  });
  window.addEventListener('hashchange', draw);
  draw();
}
