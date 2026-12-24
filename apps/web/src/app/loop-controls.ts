import {
  LOOP_MAX_SPEED,
  LOOP_MIN_SPEED,
  sliceBars,
  songBars,
  type Chart,
  type KeyValueStore,
  type LoopPlan,
} from '@lineup/core';

const KEY = 'lineup.loop.v1';

/** How a loop's tempo climbs: remembered between songs (the bars are not). */
export interface LoopTempo {
  start: number;
  goal: number;
  step: number;
  clean: number;
}

export const DEFAULT_TEMPO: LoopTempo = { start: 0.7, goal: 1, step: 0.05, clean: 2 };

const within = (v: unknown, lo: number, hi: number, fallback: number): number =>
  typeof v === 'number' && Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : fallback;

/** A usable tempo plan from whatever was stored or typed; the goal is never slower than the start. */
export function cleanTempo(raw: Partial<Record<keyof LoopTempo, unknown>> | null): LoopTempo {
  const start = within(raw?.start, LOOP_MIN_SPEED, LOOP_MAX_SPEED, DEFAULT_TEMPO.start);
  return {
    start,
    goal: Math.max(start, within(raw?.goal, LOOP_MIN_SPEED, LOOP_MAX_SPEED, DEFAULT_TEMPO.goal)),
    step: within(raw?.step, 0.01, 0.25, DEFAULT_TEMPO.step),
    clean: Math.round(within(raw?.clean, 1, 10, DEFAULT_TEMPO.clean)),
  };
}

/** A bar range that exists in a song: in order, inside it, whatever was typed. */
export function cleanRange(from: number, to: number, bars: number): { from: number; to: number } {
  const fit = (v: number, fallback: number): number =>
    Number.isFinite(v) ? Math.min(bars, Math.max(1, Math.round(v))) : fallback;
  const a = fit(from, 1);
  return { from: a, to: Math.max(a, fit(to, bars)) };
}

export interface LoopControls {
  /** The loop to play, or null when looping is off or the bars chosen are silent. */
  plan(): LoopPlan | null;
  /** Turns the loop on for these bars. */
  set(from: number, to: number): void;
  /** Turns looping off, keeping the bars. */
  off(): void;
  /** Tells the controls the song may have changed; a different one starts again on its first bars. */
  sync(songKey: string): void;
}

/** "Loop a few bars": which bars, how slow to start, and when to speed up. */
export function mountLoopControls(
  box: HTMLElement,
  store: KeyValueStore | null,
  song: () => Chart,
): LoopControls {
  const tempo = ((): LoopTempo => {
    try {
      return cleanTempo(JSON.parse(store?.getItem(KEY) ?? 'null') as LoopTempo | null);
    } catch {
      return { ...DEFAULT_TEMPO };
    }
  })();
  let range = { from: 1, to: 4 };
  let songKey = '';
  const pct = (v: number): string => String(Math.round(v * 100));
  box.innerHTML = `
    <label class="check"><input type="checkbox" data-id="loop-on" /> Loop a few bars, speeding up as you get them clean</label>
    <div data-id="loop-opts" hidden>
      <div class="row">
        <label>From bar <input data-id="loop-from" type="number" min="1" step="1" inputmode="numeric" /></label>
        <label>to bar <input data-id="loop-to" type="number" min="1" step="1" inputmode="numeric" /></label>
        <span class="muted" data-id="loop-bars"></span>
      </div>
      <div class="row">
        <label>Start at <input data-id="loop-start" type="number" min="40" max="120" step="5" inputmode="numeric" /> %</label>
        <label>up to <input data-id="loop-goal" type="number" min="40" max="120" step="5" inputmode="numeric" /> %</label>
        <label>by <input data-id="loop-step" type="number" min="1" max="25" step="1" inputmode="numeric" /> %</label>
        <label>after <input data-id="loop-clean" type="number" min="1" max="10" step="1" inputmode="numeric" /> clean passes</label>
      </div>
      <p class="muted">A pass is clean at 90%. Three rough passes in a row ease the tempo back a step.</p>
      <p class="status error" data-id="loop-error" role="status"></p>
    </div>`;
  const $ = (id: string): HTMLInputElement =>
    box.querySelector<HTMLInputElement>(`[data-id="${id}"]`)!;
  const show = (): void => {
    const bars = songBars(song());
    range = cleanRange(range.from, range.to, bars);
    $('loop-opts').hidden = !$('loop-on').checked;
    $('loop-from').value = String(range.from);
    $('loop-to').value = String(range.to);
    $('loop-from').max = $('loop-to').max = String(bars);
    $('loop-bars').textContent = `of ${bars}`;
    $('loop-start').value = pct(tempo.start);
    $('loop-goal').value = pct(tempo.goal);
    $('loop-step').value = pct(tempo.step);
    $('loop-clean').value = String(tempo.clean);
    $('loop-error').textContent =
      $('loop-on').checked && !sliceBars(song(), range.from, range.to)
        ? 'There are no notes in those bars: choose others.'
        : '';
  };
  const read = (): void => {
    range = cleanRange($('loop-from').valueAsNumber, $('loop-to').valueAsNumber, songBars(song()));
    Object.assign(
      tempo,
      cleanTempo({
        start: $('loop-start').valueAsNumber / 100,
        goal: $('loop-goal').valueAsNumber / 100,
        step: $('loop-step').valueAsNumber / 100,
        clean: $('loop-clean').valueAsNumber,
      }),
    );
    try {
      store?.setItem(KEY, JSON.stringify(tempo));
    } catch {
      // storage blocked: the choices last for this visit
    }
    show();
  };
  for (const i of box.querySelectorAll('input')) i.addEventListener('change', read);
  return {
    plan: () =>
      $('loop-on').checked && sliceBars(song(), range.from, range.to)
        ? { ...range, ...tempo }
        : null,
    set(from, to) {
      range = { from, to };
      $('loop-on').checked = true;
      show();
    },
    off() {
      $('loop-on').checked = false;
      show();
    },
    sync(key) {
      if (key !== songKey) {
        songKey = key;
        range = { from: 1, to: 4 };
        $('loop-on').checked = false;
      }
      show();
    },
  };
}
