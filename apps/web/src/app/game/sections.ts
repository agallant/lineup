import { sectionResults, weakestSection, type Chart, type Judgment } from '@lineup/core';

/**
 * How each phrase of a song went, as HTML for the results screen, with a button that loops the weakest
 * one. Empty for a song too short to split.
 */
export function sectionsHtml(chart: Chart, judgments: readonly Judgment[]): string {
  const sections = sectionResults(chart, judgments);
  if (sections.length === 0) return '';
  const weak = weakestSection(sections);
  const name = (s: { from: number; to: number }): string =>
    s.from === s.to ? `Bar ${s.from}` : `Bars ${s.from}–${s.to}`;
  return `<h3>Phrase by phrase</h3>
    <ul class="sections" data-id="sections">${sections
      .map((s) => {
        const p = Math.round(s.accuracy * 100);
        return `<li class="${s === weak ? 'weak' : ''}"><span>${name(s)}</span><span class="bar" aria-hidden="true"><span style="width:${p}%"></span></span><span>${p}%</span></li>`;
      })
      .join('')}</ul>${
      weak
        ? `<div class="row"><button data-id="loop-weak" data-from="${weak.from}" data-to="${weak.to}">Loop ${name(weak).toLowerCase()} until clean</button></div>`
        : ''
    }`;
}
