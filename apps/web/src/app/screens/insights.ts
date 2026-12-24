import { drillId, getProfile, getSong, midiLabel, parseDrillId } from '@lineup/core';
import { escapeHtml } from '../audio';
import { exactSongHref } from '../collection';
import { ProgressStore, recentDays } from '../progress';
import type { Screen } from '../router';
import { safeLocalStorage } from '../settings';
import {
  MIN_SKILL_NOTES,
  SkillStore,
  improvedSongs,
  slowChanges,
  type Skill,
  type SongRun,
} from '../skills';
import { weekStart } from '../themes';
import { UserSongStore, lookupUserSong } from '../user-songs';

const pct = (v: number): string => `${Math.round(v * 100)}%`;

/** What an instrument id is called on this page. */
const INSTRUMENTS: Readonly<Record<string, string>> = {
  ukulele: 'Ukulele',
  guitar: 'Guitar',
  voice: 'Voice',
  wind: 'Winds',
  bass: 'Bass',
  keyboard: 'Keyboard',
};

const instrumentName = (id: string): string => {
  if (INSTRUMENTS[id]) return INSTRUMENTS[id];
  try {
    return getProfile(id).name;
  } catch {
    return id;
  }
};

/** "42 ms late", or nothing when the timing is close enough not to matter. */
const lateText = (ms: number | null): string =>
  ms === null || Math.abs(ms) < 15
    ? ''
    : ` · ${Math.abs(Math.round(ms))} ms ${ms > 0 ? 'late' : 'early'}`;

const trendText = (t: number | null): string =>
  t === null || Math.abs(t) < 0.03
    ? ''
    : t > 0
      ? ` · <span class="up">up ${Math.round(t * 100)} points this week</span>`
      : ` · <span class="down">down ${Math.round(-t * 100)} points this week</span>`;

/** The route that opens a drill of one chord change on the instrument it was played on. */
export const drillHref = (instrument: string, from: string, to: string): string =>
  exactSongHref(instrument === 'guitar' ? 'guitar-strum' : 'ukulele-strum', drillId(from, to));

const skillRow = (s: Skill, label: string): string =>
  `<li><span>${escapeHtml(label)}</span><span class="bar" aria-hidden="true"><span style="width:${pct(s.accuracy)}"></span></span><span>${pct(s.accuracy)}</span>
    <span class="muted">${s.n} played${lateText(s.lateMs)}${trendText(s.trend)}</span></li>`;

/** A song's recent runs as small columns, oldest first. */
const runsHtml = (runs: readonly SongRun[]): string =>
  `<span class="runs" role="img" aria-label="Accuracy of the last ${runs.length} plays: ${runs
    .map((r) => pct(r.accuracy))
    .join(
      ', ',
    )}">${runs.map((r) => `<span style="height:${pct(Math.max(0.06, r.accuracy))}"></span>`).join('')}</span>`;

/** Insights: what is holding you back, what is getting better, and a drill for it. */
export const insightsScreen: Screen = (root) => {
  const storage = safeLocalStorage();
  const now = new Date();
  const skills = new SkillStore(storage);
  const log = new ProgressStore(storage).get().log;
  const mine = new UserSongStore(storage);
  const title = (id: string): string => {
    const own = lookupUserSong(id, mine);
    if (own) return own.title;
    try {
      return getSong(id).meta.title;
    } catch {
      return '';
    }
  };

  // Monday to today, against the whole week before
  const monday = weekStart(now);
  const fortnight = recentDays(log, now, 14);
  const lastMonday = weekStart(new Date(now.getFullYear(), now.getMonth(), now.getDate() - 7, 12));
  const sum = (days: typeof fortnight) => ({
    minutes: Math.round(days.reduce((a, d) => a + d.seconds, 0) / 60),
    plays: days.reduce((a, d) => a + d.plays, 0),
    days: days.filter((d) => d.plays > 0).length,
  });
  const thisWeek = sum(fortnight.filter((d) => d.day >= monday));
  const lastWeek = sum(
    recentDays(log, now, 21).filter((d) => d.day >= lastMonday && d.day < monday),
  );
  const songs = skills.songs().filter((s) => title(s.songId) !== '');
  const better = improvedSongs(songs, monday);

  const changes = skills.skills('change', now);
  const slow = slowChanges(changes);
  const chords = skills.skills('chord', now).filter((s) => s.n >= MIN_SKILL_NOTES);
  const notes = [...skills.skills('note', now), ...skills.skills('lane', now)].filter(
    (s) => s.n >= MIN_SKILL_NOTES,
  );
  const several = new Set([...slow, ...chords, ...notes].map((s) => s.instrument)).size > 1;
  const byAccuracy = (a: Skill, b: Skill): number => a.accuracy - b.accuracy;
  const named = (s: Skill, name: string): string =>
    several ? `${name} (${instrumentName(s.instrument)})` : name;
  const nothing = changes.length + chords.length + notes.length + songs.length === 0;

  root.innerHTML = `
    <p><a href="#/">← Home</a></p>
    <h1>Insights</h1>
    <section class="panel">
      <h2>This week</h2>
      <p class="big" data-id="week-line">${thisWeek.minutes} ${thisWeek.minutes === 1 ? 'minute' : 'minutes'} on ${thisWeek.days} ${thisWeek.days === 1 ? 'day' : 'days'}, ${thisWeek.plays} ${thisWeek.plays === 1 ? 'song' : 'songs'}</p>
      <p class="muted">Last week: ${lastWeek.minutes} ${lastWeek.minutes === 1 ? 'minute' : 'minutes'} on ${lastWeek.days} ${lastWeek.days === 1 ? 'day' : 'days'}, ${lastWeek.plays} ${lastWeek.plays === 1 ? 'song' : 'songs'}.</p>
      ${
        better.length
          ? `<h3>Most improved</h3><ul data-id="improved">${better
              .map(
                (b) =>
                  `<li><a href="${exactSongHref(b.profileId, b.songId)}">${escapeHtml(title(b.songId))}</a>: ${pct(b.from)} to ${pct(b.to)}</li>`,
              )
              .join('')}</ul>`
          : ''
      }
    </section>
    ${
      nothing
        ? `<section class="panel"><p data-id="empty">Nothing to show yet. Play a few songs and this page shows which chords, changes and notes to work on. It counts songs played from now on.</p></section>`
        : ''
    }
    ${
      changes.length
        ? `<section class="panel">
      <h2>Chord changes slowing you down</h2>
      ${
        slow.length
          ? `<ul class="skills changes" data-id="slow-changes">${slow
              .map((s) => {
                const [from = '', to = ''] = s.name.split('>');
                return `<li><strong>${escapeHtml(named(s, `${from} → ${to}`))}</strong>
                  <span class="muted">${pct(s.accuracy)} on the change${lateText(s.lateMs)} · ${s.n} times${trendText(s.trend)}</span>
                  ${
                    parseDrillId(drillId(from, to))
                      ? `<a class="button" href="${escapeHtml(drillHref(s.instrument, from, to))}">Drill it</a>`
                      : ''
                  }</li>`;
              })
              .join('')}</ul>`
          : '<p data-id="no-slow">None stand out over the last four weeks. Nice.</p>'
      }
      <p class="muted">Measured on the first stroke after each change. Unless you turn on chord checking, that is timing only: a wrong chord strummed on time still counts.</p>
    </section>`
        : ''
    }
    ${
      chords.length
        ? `<section class="panel"><h2>Chords <small>last four weeks</small></h2>
      <ul class="skills" data-id="chord-skills">${[...chords]
        .sort(byAccuracy)
        .slice(0, 12)
        .map((s) => skillRow(s, named(s, s.name)))
        .join('')}</ul></section>`
        : ''
    }
    ${
      notes.length
        ? `<section class="panel"><h2>Notes and sounds <small>least accurate first</small></h2>
      <ul class="skills" data-id="note-skills">${[...notes]
        .sort(byAccuracy)
        .slice(0, 10)
        .map((s) => skillRow(s, named(s, s.kind === 'note' ? midiLabel(Number(s.name)) : s.name)))
        .join('')}</ul></section>`
        : ''
    }
    ${
      songs.length
        ? `<section class="panel"><h2>Songs over time <small>latest first</small></h2>
      <ul class="skills songs" data-id="song-runs">${songs
        .slice(0, 15)
        .map(
          (s) =>
            `<li><a href="${exactSongHref(s.profileId, s.songId)}">${escapeHtml(title(s.songId))}</a>${runsHtml(s.runs)}<span>${pct(s.runs.at(-1)!.accuracy)}</span></li>`,
        )
        .join('')}</ul></section>`
        : ''
    }
  `;
  return undefined;
};
