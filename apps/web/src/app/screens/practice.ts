import { escapeHtml } from '../audio';
import { hashParam } from '../courses';
import { knownChords, KnownChordStore } from '../known-chords';
import { RunStore, type Run } from '../practice-run';
import {
  PracticeStore,
  SESSION_BONUS,
  SESSION_MINUTES,
  SESSION_PROFILES,
  planSession,
  sessionCounts,
  type PlannedItem,
  type SessionMinutes,
} from '../practice-session';
import { ProgressStore } from '../progress';
import { openRoute } from '../run-bar';
import type { Screen } from '../router';
import { lastPlayedSong } from '../scoreboard';
import { ScoreStore } from '../scores';
import { safeLocalStorage } from '../settings';
import { ShelfStore } from '../shelf';
import { SkillStore, skillInstrument } from '../skills';
import { rateSong } from '../suggest';
import { UserSongStore, chartProfile, userSongsFor } from '../user-songs';

const days = (n: number): string => `${n} ${n === 1 ? 'day' : 'days'}`;

/** The session planned from everything the app knows about the player. */
export function sessionFor(profileId: string, minutes: SessionMinutes): PlannedItem[] {
  const storage = safeLocalStorage();
  const entries = new ScoreStore(storage).entries();
  const skills = new SkillStore(storage);
  const instrument = skillInstrument(profileId);
  return planSession({
    profileId,
    minutes,
    entries,
    changes: skills.skills('change'),
    shelf: new ShelfStore(storage).shelf(),
    mine: userSongsFor(chartProfile(profileId), new UserSongStore(storage)).map(rateSong),
    dailies: new ProgressStore(storage).get().dailies,
    ...(instrument === 'ukulele' || instrument === 'guitar'
      ? {
          known: knownChords(
            instrument,
            entries,
            skills.skills('chord'),
            new KnownChordStore(storage).get(),
          ),
        }
      : {}),
  });
}

/** The end of a session or setlist: what was played, and what finishing it earned. */
function showDone(root: HTMLElement, run: Run): void {
  const storage = safeLocalStorage();
  const practice = new PracticeStore(storage);
  const progress = new ProgressStore(storage);
  const played = run.items.filter((i) => i.accuracy !== null);
  const counts = run.kind === 'session' && sessionCounts(run.items);
  const first = counts && practice.finish();
  if (first) progress.addBonus(SESSION_BONUS);
  const streak = practice.streak(new Date(), progress.get());
  const trophies = first
    ? [
        progress.grant('session-first'),
        streak >= 7 ? progress.grant('session-week') : null,
      ].flatMap((t) => (t ? [t] : []))
    : [];
  const headline =
    run.kind === 'setlist'
      ? `${run.title}: ${played.length} of ${run.items.length} played`
      : counts
        ? 'Today’s practice is done'
        : 'Practice ended early';
  root.innerHTML = `
    <p><a href="#/">← Home</a></p>
    <h1>${escapeHtml(run.kind === 'setlist' ? 'Setlist' : 'Practice')}</h1>
    <section class="panel">
      <p class="big" data-id="done-line" role="status">${escapeHtml(headline)}</p>
      ${
        first
          ? `<div class="reward" data-id="reward">+${SESSION_BONUS} XP · practised ${days(streak)} in a row${trophies
              .map(
                (t) =>
                  `<br />🏆 <strong>${escapeHtml(t.title)}</strong>: ${escapeHtml(t.description)}`,
              )
              .join('')}</div>`
          : counts
            ? `<p class="muted">That is an extra one: today already counted. Practised ${days(streak)} in a row.</p>`
            : run.kind === 'session'
              ? '<p class="muted">A session counts for the day once half of it is played.</p>'
              : ''
      }
      <ol class="run-list">${run.items
        .map(
          (i) =>
            `<li>${i.accuracy !== null ? '✓' : '–'} ${escapeHtml(i.label ? `${i.label}: ${i.title}` : i.title)}${
              i.accuracy !== null
                ? ` <strong>${Math.round(i.accuracy * 100)}%</strong>`
                : ' <span class="muted">not played</span>'
            }</li>`,
        )
        .join('')}</ol>
      <div class="row">
        <a class="button" href="#/practice" data-id="another">${run.kind === 'setlist' ? 'Guided practice' : 'Plan another'}</a>
        <a class="button" href="#/insights">See your insights</a>
      </div>
    </section>`;
}

/** A guided practice session: choose an instrument and a length, look over the plan, and start. */
export const practiceScreen: Screen = (root) => {
  const storage = safeLocalStorage();
  const runs = new RunStore(storage);
  const running = runs.get();
  if (running && hashParam(location.hash, 'done') === running.at) {
    runs.end();
    showDone(root, running);
    return undefined;
  }
  const practice = new PracticeStore(storage);
  const progress = new ProgressStore(storage);
  const saved = practice.get();
  const offered = (id: string | undefined): string | undefined =>
    SESSION_PROFILES.find((p) => p.id === id)?.id;
  let profileId =
    saved.profileId ??
    offered(lastPlayedSong(new ScoreStore(storage).entries())?.profileId) ??
    SESSION_PROFILES[0]!.id;
  let minutes = saved.minutes;
  let plan: PlannedItem[] = [];
  const streak = practice.streak(new Date(), progress.get());

  root.innerHTML = `
    <p><a href="#/">← Home</a></p>
    <h1>Guided practice</h1>
    <p>Warm up, work on what slows you down, learn something new, go back over something old, and train your ear.</p>
    <p data-id="practice-state">${
      practice.doneToday()
        ? `✓ Today’s practice is done. ${days(streak)} in a row.`
        : streak > 0
          ? `${days(streak)} in a row so far. Today is still to do.`
          : 'Finish one today to start a streak.'
    }</p>
    ${
      running
        ? `<section class="panel"><p><strong>${escapeHtml(running.title)}</strong> is under way: ${running.index + 1} of ${running.items.length}.</p>
      <div class="row"><button class="primary" data-id="continue">Continue</button></div></section>`
        : ''
    }
    <section class="panel">
      <div class="row">
        <label>Instrument <select data-id="practice-profile">${SESSION_PROFILES.map(
          (p) => `<option value="${p.id}">${p.label}</option>`,
        ).join('')}</select></label>
        <div class="row chips" role="group" aria-label="Length">${SESSION_MINUTES.map(
          (m) => `<button data-minutes="${m}">${m} minutes</button>`,
        ).join('')}</div>
      </div>
      <h2>The plan <small data-id="plan-time"></small></h2>
      <ol class="run-list" data-id="plan"></ol>
      <div class="row"><button class="primary" data-id="start-session">Start</button></div>
    </section>`;
  const $ = <T extends HTMLElement>(id: string): T =>
    root.querySelector<T>(`[data-id="${id}"]`) as T;
  const draw = (): void => {
    plan = sessionFor(profileId, minutes);
    $<HTMLSelectElement>('practice-profile').value = profileId;
    for (const b of root.querySelectorAll<HTMLButtonElement>('[data-minutes]'))
      b.setAttribute('aria-pressed', String(Number(b.dataset['minutes']) === minutes));
    $('plan-time').textContent =
      `about ${Math.round(plan.reduce((a, i) => a + i.seconds, 0) / 60)} minutes`;
    $('plan').innerHTML = plan
      .map(
        (i) =>
          `<li><span class="muted">${escapeHtml(i.label)}</span> <strong>${escapeHtml(i.title)}</strong>${i.times > 1 ? ` <span class="muted">× ${i.times}</span>` : ''}</li>`,
      )
      .join('');
  };
  $('practice-profile').addEventListener('change', (e) => {
    profileId = (e.target as HTMLSelectElement).value;
    practice.choose(profileId, minutes);
    draw();
  });
  for (const b of root.querySelectorAll<HTMLButtonElement>('[data-minutes]'))
    b.addEventListener('click', () => {
      minutes = b.dataset['minutes'] === '20' ? 20 : 10;
      practice.choose(profileId, minutes);
      draw();
    });
  root.querySelector('[data-id=continue]')?.addEventListener('click', () => {
    if (running) openRoute(running.items[running.index]!.href);
  });
  $('start-session').addEventListener('click', () => {
    practice.choose(profileId, minutes);
    const run = runs.start({
      kind: 'session',
      title: `${minutes}-minute practice`,
      items: plan,
    });
    if (run) openRoute(run.items[0]!.href);
  });
  draw();
  return undefined;
};
