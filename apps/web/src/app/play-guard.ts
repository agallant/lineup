/** Keeps the screen on until the returned function is called; does nothing where that is not supported. */
export function keepScreenOn(): () => void {
  let lock: WakeLockSentinel | null = null;
  let released = false;
  const take = async (): Promise<void> => {
    if (released || lock || document.visibilityState !== 'visible') return;
    try {
      const got = await navigator.wakeLock?.request('screen');
      if (!got) return;
      if (released) return void got.release();
      lock = got;
      // the system drops the lock when the page is hidden: it is taken again on return
      got.addEventListener('release', () => (lock = null));
    } catch {
      // not allowed: the screen may dim, which is harmless
    }
  };
  const onVisible = (): void => void take();
  document.addEventListener('visibilitychange', onVisible);
  void take();
  return () => {
    released = true;
    document.removeEventListener('visibilitychange', onVisible);
    void lock?.release().catch(() => undefined);
    lock = null;
  };
}

export interface PlayGuard {
  /** True from the pause until the song moves again, the count back in included. */
  readonly paused: boolean;
  /** Ends the guard: the screen may sleep again, and paused audio runs on. */
  dispose(): void;
}

/**
 * Pause for a song that is playing. The audio clock drives the song, the clicks, the music and the
 * microphone alike, so suspending it stops everything at the same instant and nothing drifts. The song
 * also pauses by itself when the page is hidden or the system takes the audio away (a phone call), and
 * a count of three leads back in.
 */
export function guardPlay(o: {
  ctx: AudioContext;
  button: HTMLButtonElement;
  panel: HTMLElement;
  /** Called when the song pauses (to let go of held keys). */
  onPause?: () => void;
}): PlayGuard {
  const { ctx, button, panel } = o;
  const awake = keepScreenOn();
  let paused = false;
  let ended = false;
  let countdown: ReturnType<typeof setTimeout> | undefined;
  /** Counts pauses and resumes: audio that wakes late, for an earlier attempt, must not start the song. */
  let attempt = 0;

  const pause = (): void => {
    if (ended) return;
    clearTimeout(countdown);
    attempt++;
    if (!paused) o.onPause?.();
    paused = true;
    button.textContent = 'Resume';
    panel.hidden = false;
    panel.innerHTML = `<p class="big">Paused</p><button class="primary" data-id="resume-play">Resume</button>`;
    panel.querySelector('button')!.addEventListener('click', resume);
    void ctx.suspend().catch(() => undefined);
  };
  const resume = (): void => {
    if (ended || !paused) return;
    clearTimeout(countdown);
    const mine = ++attempt;
    // iOS only lets a tap start audio: wake it now, then hold it still for the count
    void ctx
      .resume()
      .then(() => (paused && !ended ? ctx.suspend() : undefined))
      .catch(() => undefined);
    const count = (n: number): void => {
      if (ended) return;
      if (n === 0) {
        void ctx
          .resume()
          .catch(() => undefined)
          .then(() => {
            if (ended || !paused || ctx.state !== 'running') return;
            if (mine !== attempt) return void ctx.suspend().catch(() => undefined);
            clearTimeout(countdown);
            paused = false;
            panel.hidden = true;
            button.textContent = 'Pause';
          });
        // a call may still hold the audio: offer Resume again rather than pretend to play
        countdown = setTimeout(pause, 800);
        return;
      }
      panel.innerHTML = `<p class="count">${n}</p>`;
      countdown = setTimeout(() => count(n - 1), 600);
    };
    count(3);
  };
  const toggle = (): void => (paused ? resume() : pause());
  const onHidden = (): void => {
    if (document.visibilityState === 'hidden') pause();
  };
  const onState = (): void => {
    // stopped by something other than us, such as a phone call
    if (!paused && !ended && ctx.state !== 'running' && ctx.state !== 'closed') pause();
  };
  button.addEventListener('click', toggle);
  document.addEventListener('visibilitychange', onHidden);
  ctx.addEventListener('statechange', onState);

  return {
    get paused() {
      return paused;
    },
    dispose() {
      if (ended) return;
      ended = true;
      clearTimeout(countdown);
      awake();
      button.removeEventListener('click', toggle);
      document.removeEventListener('visibilitychange', onHidden);
      ctx.removeEventListener('statechange', onState);
      // the microphone shares this clock: leave it running for the set-up page's meter
      if (paused && ctx.state !== 'closed') void ctx.resume().catch(() => undefined);
    },
  };
}
