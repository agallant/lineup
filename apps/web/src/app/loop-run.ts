import { LoopCoach, type Chart, type LoopPass, type ScoreState } from '@lineup/core';
import { escapeHtml } from './audio';
import { playResultFor, rewardHtml } from './game/reward';
import type { ProgressStore } from './progress';

const pct = (v: number): string => `${Math.round(v * 100)}%`;

/** The line beside the score while looping: "Bars 5–8 · 75% speed · 1 of 2 clean". */
export function loopLabel(coach: LoopCoach): string {
  const { from, to, clean } = coach.plan;
  const bars = from === to ? `Bar ${from}` : `Bars ${from}–${to}`;
  return `${bars} · ${pct(coach.speed)} speed · ${coach.cleanInRow} of ${clean} clean`;
}

/** What to say about the pass just finished, while the next one counts in. */
export function passText(pass: LoopPass, coach: LoopCoach): string {
  const got = `${pct(pass.accuracy)}`;
  if (pass.change === 'faster') return `${got}: clean! Up to ${pct(coach.speed)}`;
  if (pass.change === 'slower') return `${got}: easing back to ${pct(coach.speed)}`;
  return pass.clean ? `${got}: clean!` : `${got}: again`;
}

/** A loop in progress: its coach, and what the last pass left behind for the results. */
export class LoopRun {
  readonly coach: LoopCoach;
  /** Song seconds played over every pass. */
  seconds = 0;
  message = '';
  private last: { chart: Chart; score: ScoreState } | null = null;

  constructor(plan: LoopCoach['plan']) {
    this.coach = new LoopCoach(plan);
  }

  /** Files a finished pass; true when the loop has reached its goal. */
  pass(chart: Chart, score: ScoreState, seconds: number): boolean {
    this.seconds += seconds;
    this.last = { chart, score };
    this.message = passText(this.coach.record(score.accuracy), this.coach);
    return this.coach.done;
  }

  get lastPass(): { chart: Chart; score: ScoreState } | null {
    return this.last;
  }
}

export interface LoopResultsOptions {
  container: HTMLElement;
  run: LoopRun;
  title: string;
  progress: ProgressStore;
  profileId: string;
  songId: string;
  onAgain: () => void;
  onWhole: () => void;
  onBack: () => void;
}

/**
 * The end of a loop: how far the tempo climbed, pass by pass. The whole loop counts as one easy play for
 * XP, streak and practice minutes, so repeating two bars is worth doing but not a way to farm points.
 */
export function showLoopResults(o: LoopResultsOptions): void {
  const { run, container } = o;
  const { coach } = run;
  const last = run.lastPass;
  let reward = '';
  if (last) {
    const played = playResultFor(
      o.profileId,
      o.songId,
      last.chart,
      last.score,
      undefined,
      coach.passes.at(-1)!.speed,
    );
    const outcome = o.progress.recordPlay({
      ...played,
      rating: Math.min(played.rating, 2),
      seconds: run.seconds,
    });
    reward = rewardHtml(last.score.accuracy, outcome);
  }
  const { from, to, goal } = coach.plan;
  const best = coach.bestSpeed;
  const headline = coach.done
    ? `Clean at ${pct(goal)}. Try it in the whole song.`
    : best !== null
      ? `Clean up to ${pct(best)} so far.`
      : 'No clean pass yet: start slower, or loop fewer bars.';
  container.innerHTML = `
    <section class="panel results">
      <h2>${escapeHtml(o.title)}: ${from === to ? `bar ${from}` : `bars ${from}–${to}`}</h2>
      <p class="big" data-id="loop-headline" role="status">${headline}</p>
      ${reward}
      <ol class="passes" data-id="passes">${coach.passes
        .slice(-20)
        .map(
          (p) =>
            `<li class="${p.clean ? 'clean' : ''}"><span>${pct(p.speed)} speed</span><strong>${pct(p.accuracy)}</strong></li>`,
        )
        .join('')}</ol>
      <div class="row">
        <button data-id="loop-again" class="primary">Loop again</button>
        <button data-id="loop-whole">Play the whole song</button>
        <button data-id="back">Back to setup</button>
      </div>
    </section>`;
  const R = (id: string) => container.querySelector<HTMLButtonElement>(`[data-id="${id}"]`)!;
  R('loop-again').addEventListener('click', o.onAgain);
  R('loop-whole').addEventListener('click', o.onWhole);
  R('back').addEventListener('click', o.onBack);
}
