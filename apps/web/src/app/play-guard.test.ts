import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { guardPlay } from './play-guard';

/** Just enough of an audio context: it can be held by a phone call, which makes resume wait. */
class FakeAudio extends EventTarget {
  state = 'running';
  held = false;
  waiting: (() => void)[] = [];
  suspend() {
    this.state = 'suspended';
    return Promise.resolve();
  }
  resume() {
    if (this.held) return new Promise<void>((done) => this.waiting.push(done));
    this.state = 'running';
    return Promise.resolve();
  }
}
class FakeElement extends EventTarget {
  hidden = true;
  textContent = '';
  innerHTML = '';
  readonly inner = new EventTarget();
  querySelector() {
    return this.inner;
  }
}

describe('guardPlay', () => {
  const doc = Object.assign(new EventTarget(), { visibilityState: 'visible' });
  const setup = () => {
    const ctx = new FakeAudio();
    const button = new FakeElement();
    const panel = new FakeElement();
    const onPause = vi.fn();
    const guard = guardPlay({
      ctx: ctx as unknown as AudioContext,
      button: button as unknown as HTMLButtonElement,
      panel: panel as unknown as HTMLElement,
      onPause,
    });
    return {
      ctx,
      button,
      panel,
      onPause,
      guard,
      tap: () => button.dispatchEvent(new Event('click')),
    };
  };
  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('document', doc);
    vi.stubGlobal('navigator', {});
    doc.visibilityState = 'visible';
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('holds the clock while paused, and counts back in', async () => {
    const { ctx, guard, panel, onPause, tap } = setup();
    tap();
    expect([ctx.state, guard.paused, panel.hidden]).toEqual(['suspended', true, false]);
    expect(onPause).toHaveBeenCalledTimes(1);
    tap();
    await vi.advanceTimersByTimeAsync(1000);
    // still counting: the clock has not moved on and keys are still refused
    expect([ctx.state, guard.paused]).toEqual(['suspended', true]);
    await vi.advanceTimersByTimeAsync(1000);
    expect([ctx.state, guard.paused, panel.hidden]).toEqual(['running', false, true]);
    await vi.advanceTimersByTimeAsync(5000);
    expect(guard.paused).toBe(false);
  });
  it('pauses by itself when the page is hidden or the audio is taken', () => {
    const a = setup();
    doc.visibilityState = 'hidden';
    doc.dispatchEvent(new Event('visibilitychange'));
    expect(a.guard.paused).toBe(true);
    a.guard.dispose();
    doc.visibilityState = 'visible';
    const b = setup();
    b.ctx.state = 'interrupted';
    b.ctx.dispatchEvent(new Event('statechange'));
    expect(b.guard.paused).toBe(true);
  });
  it('stays paused when a call still holds the audio, and works once it is over', async () => {
    const { ctx, guard, panel, button, tap } = setup();
    tap();
    ctx.held = true;
    tap();
    await vi.advanceTimersByTimeAsync(4000);
    expect([guard.paused, panel.hidden, button.textContent]).toEqual([true, false, 'Resume']);
    ctx.held = false;
    tap();
    await vi.advanceTimersByTimeAsync(4000);
    expect([ctx.state, guard.paused]).toEqual(['running', false]);
  });
  it('does not let an earlier attempt cut the count short', async () => {
    const { ctx, guard, tap } = setup();
    tap();
    ctx.held = true;
    tap();
    await vi.advanceTimersByTimeAsync(4000);
    // the call ends: Resume is tapped again, and only then does the first attempt come through
    ctx.held = false;
    tap();
    await vi.advanceTimersByTimeAsync(600);
    ctx.state = 'running';
    for (const done of ctx.waiting) done();
    await vi.advanceTimersByTimeAsync(10);
    expect([ctx.state, guard.paused]).toEqual(['suspended', true]);
    await vi.advanceTimersByTimeAsync(2000);
    expect([ctx.state, guard.paused]).toEqual(['running', false]);
  });
  it('leaves the shared clock running when the player stops while paused', () => {
    const { ctx, guard, tap } = setup();
    tap();
    guard.dispose();
    expect(ctx.state).toBe('running');
  });
});
