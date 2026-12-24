import type { Judgment } from '@lineup/core';

/** What flashes over the stage when a note is judged. */
export interface Feedback {
  text: string;
  kind: 'perfect' | 'good' | 'miss';
}

/** Off by more than this (seconds) and a "good" says which way. */
const LEAN = 0.02;

/** The word for a judged note: Perfect, Early, Late, Good, or what went wrong. */
export function feedbackFor(j: Judgment): Feedback {
  if (j.grade === 'perfect') return { text: 'Perfect', kind: 'perfect' };
  if (j.grade === 'good') {
    const off = j.timingError ?? 0;
    return { text: off > LEAN ? 'Late' : off < -LEAN ? 'Early' : 'Good', kind: 'good' };
  }
  const why =
    j.reason === 'wrong-chord'
      ? 'Wrong chord'
      : j.reason === 'wrong-pitch'
        ? 'Wrong note'
        : j.reason === 'wrong-lane'
          ? 'Wrong sound'
          : 'Miss';
  return { text: why, kind: 'miss' };
}

const MILESTONES = [500, 400, 300, 200, 150, 100, 50, 25, 10];

/** The combo milestone passed between two combo counts, or null. */
export const comboMilestone = (before: number, after: number): number | null =>
  MILESTONES.find((m) => before < m && after >= m) ?? null;

/**
 * Shows feedback in an element over the stage. One word at a time: with several notes judged in the
 * same frame the worst one shows, since that is the one to fix.
 */
export function mountFeedback(
  el: HTMLElement,
  reducedMotion = matchMedia('(prefers-reduced-motion: reduce)').matches,
): (judgments: readonly Judgment[], combo: number) => void {
  let lastCombo = 0;
  let hide: ReturnType<typeof setTimeout> | undefined;
  return (judgments, combo) => {
    if (judgments.length === 0) return;
    const worst = [...judgments].sort((a, b) => a.credit - b.credit)[0]!;
    const milestone = comboMilestone(lastCombo, combo);
    lastCombo = combo;
    const f = feedbackFor(worst);
    el.textContent = milestone ? `${milestone} in a row!` : f.text;
    el.className = `hit-text on ${milestone ? 'combo' : f.kind}`;
    if (!reducedMotion && typeof el.animate === 'function') {
      el.animate([{ transform: 'scale(1.35)' }, { transform: 'scale(1)' }], {
        duration: milestone ? 260 : 130,
        easing: 'ease-out',
      });
    }
    clearTimeout(hide);
    hide = setTimeout(() => el.classList.remove('on'), milestone ? 1100 : 550);
  };
}
