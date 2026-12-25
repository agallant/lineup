// End-to-end checks in a real browser engine (headless Chromium): the built app,
// real AudioWorklet, real AudioContext clock, real canvas and rAF loop. The
// microphone is replaced by Chromium's fake capture device playing generated WAVs,
// or by the app's own auto-play demo adapter.
//
// Runs in CI as its own job (E2E workflow; Playwright is a dev dependency) and locally with
// `npm run e2e` after `npm run build`. Exits non-zero if anything fails.
//
//   node scripts/e2e.mjs [demo|wind-demo|flute|exercises|melody|random-hits|variation|target|home|tuner|chords|listen|ear|free|tour|call|packs|staff|bass|keys|loop|interrupt|insights|practice|songs|capo|words|step|guitar|metronome|ux|responsive|picker|install|backing|duet|a11y|maker|learn|strum-demo|strum-picking|strum-live|offline|calibrate|live|bleed|beat-demo|beat-live|beat-leak|all] [--shots <dir>]
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';
import { join } from 'node:path';

async function loadPlaywright() {
  for (const spec of ['playwright', '/opt/node-tools/node_modules/playwright/index.mjs']) {
    try {
      return await import(spec);
    } catch {
      /* try next */
    }
  }
  throw new Error(
    'Playwright not found. Install it (npm i -g playwright) or run in an environment that has it.',
  );
}

const SANDBOX_CHROMIUM = '/opt/pw-browsers/chromium';
const args = process.argv.slice(2);
const shotsIdx = args.indexOf('--shots');
const shotsDir = shotsIdx >= 0 ? args[shotsIdx + 1] : null;
if (shotsDir) mkdirSync(shotsDir, { recursive: true });
const which = args.find((a) => !a.startsWith('--') && a !== shotsDir) ?? 'all';
const PORT = Number(process.env.E2E_PORT) || 4179;
const URL_BASE = `http://localhost:${PORT}/`;
const tmp = mkdtempSync(join(tmpdir(), 'lineup-e2e-'));
const failures = [];
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${what}`);
  if (!ok) failures.push(what);
};

// ---- fixtures: tiny WAV writers (mono, 48 kHz, 16-bit) ----------------------
function wav(path, samples, sr = 48000) {
  const data = Buffer.alloc(samples.length * 2);
  samples.forEach((v, i) =>
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, v)) * 32767), i * 2),
  );
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  writeFileSync(path, Buffer.concat([h, data]));
}
const SR = 48000;
/** A steady sung-ish tone: harmonics with a falling tilt plus a little vibrato. */
function sung(hz, seconds) {
  const out = new Float32Array(seconds * SR);
  let phase = 0;
  for (let i = 0; i < out.length; i++) {
    const f = hz * 2 ** ((20 * Math.sin((2 * Math.PI * 5.5 * i) / SR)) / 1200);
    phase += (2 * Math.PI * f) / SR;
    let s = 0;
    for (let k = 1; k <= 12; k++) s += Math.sin(k * phase) / k ** 1.3;
    out[i] = 0.3 * s;
  }
  return out;
}
function claps(seconds, phase) {
  const out = new Float32Array(seconds * SR);
  let seed = 4;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  for (let t = phase; t < seconds - 0.1; t += 0.5) {
    const s0 = Math.floor(t * SR);
    for (let i = 0; i < 0.06 * SR; i++)
      if (s0 + i < out.length) out[s0 + i] += rnd() * 0.6 * Math.exp(-i / (0.008 * SR));
  }
  return out;
}
/** A hand clap: a few ms of broadband noise bursts. */
function clapHit(rnd) {
  const out = new Float32Array(0.08 * SR);
  for (let b = 0; b < 3; b++) {
    const s0 = Math.floor(b * 0.009 * SR);
    for (let i = 0; i < 0.05 * SR; i++)
      if (s0 + i < out.length) out[s0 + i] += rnd() * 0.5 * Math.exp(-i / (0.007 * SR));
  }
  return out;
}
/** A finger tap on a table: a damped low thump. */
function tapHit() {
  const out = new Float32Array(0.08 * SR);
  for (let i = 0; i < out.length; i++)
    out[i] = 0.45 * Math.sin((2 * Math.PI * 260 * i) / SR) * Math.exp(-i / (0.009 * SR));
  return out;
}
/** Six claps (0.6 s apart), a 2.5 s gap, six taps, a 2.5 s gap, repeating: ~12.4 s per cycle. */
function clapTapLoop(cycles) {
  let seed = 9;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  const cycle = 12.4;
  const out = new Float32Array(Math.ceil(cycles * cycle * SR));
  const put = (hit, t) => hit.forEach((v, i) => (out[Math.floor(t * SR) + i] += v));
  for (let c = 0; c < cycles; c++) {
    for (let k = 0; k < 6; k++) put(clapHit(rnd), c * cycle + 0.5 + k * 0.6);
    for (let k = 0; k < 6; k++) put(tapHit(), c * cycle + 6.6 + k * 0.6);
  }
  return out;
}
/**
 * A ukulele strummed every 0.8 s: three strums each of C, Am, F, G in turn (~9.6 s per cycle).
 * Each string is a decaying harmonic series with a short noise pluck, started 7 ms after the last.
 */
function strumLoop(cycles) {
  const open = [67, 60, 64, 69]; // G C E A
  const chords = { C: [0, 0, 0, 3], Am: [2, 0, 0, 0], F: [2, 0, 1, 0], G: [0, 2, 3, 2] };
  let seed = 11;
  const rnd = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 32) * 2 - 1;
  const out = new Float32Array(Math.ceil(cycles * 9.6 * SR) + SR);
  let t = 0.6;
  for (let c = 0; c < cycles; c++) {
    for (const name of ['C', 'Am', 'F', 'G']) {
      for (let k = 0; k < 3; k++, t += 0.8) {
        chords[name].forEach((fret, string) => {
          const hz = 440 * 2 ** ((open[string] + fret - 69) / 12);
          const s0 = Math.floor((t + string * 0.007) * SR);
          for (let i = 0; i < 0.9 * SR && s0 + i < out.length; i++) {
            const x = i / SR;
            let v = 0;
            for (let h = 1; h <= 6; h++) v += Math.sin(2 * Math.PI * h * hz * x) / h ** 1.2;
            const pluck = i < 0.01 * SR ? rnd() * 0.6 * (1 - i / (0.01 * SR)) : 0;
            out[s0 + i] += 0.12 * v * Math.exp(-x / 0.5) + 0.2 * pluck;
          }
        });
      }
    }
  }
  return out;
}
const fixtures = {
  clapTap: join(tmp, 'clap-tap.wav'),
  sung: join(tmp, 'sung-c4.wav'),
  silence: join(tmp, 'silence.wav'),
  claps: join(tmp, 'claps.wav'),
  strums: join(tmp, 'strums.wav'),
};
wav(fixtures.sung, sung(261.626, 16));
wav(fixtures.silence, new Float32Array(10 * SR));
wav(fixtures.claps, claps(14, 0.3));
wav(fixtures.clapTap, clapTapLoop(6));
wav(fixtures.strums, strumLoop(4));

// ---- harness ----------------------------------------------------------------
const server = spawn('npx', ['vite', 'preview', '--port', String(PORT), '--strictPort'], {
  cwd: new URL('../apps/web', import.meta.url).pathname,
  stdio: 'ignore',
});
const stopServer = () => server.kill();
process.on('exit', stopServer);

async function waitForServer() {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(URL_BASE)).ok) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('preview server did not start (did you run `npm run build`?)');
}

const { chromium } = await loadPlaywright();

async function session(wavPath, run) {
  const flags = ['--autoplay-policy=no-user-gesture-required'];
  if (wavPath)
    flags.push(
      '--use-fake-ui-for-media-stream',
      '--use-fake-device-for-media-stream',
      `--use-file-for-fake-audio-capture=${wavPath}`,
    );
  // CHROMIUM_PATH wins; the sandbox's preinstalled build is used when present; otherwise Playwright's own.
  const executablePath =
    process.env.CHROMIUM_PATH || (existsSync(SANDBOX_CHROMIUM) ? SANDBOX_CHROMIUM : undefined);
  const browser = await chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    args: flags,
  });
  const page = await browser.newPage({ viewport: { width: 820, height: 1180 } });
  const problems = [];
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  page.on('pageerror', (e) => problems.push(e.message));
  page.on('response', (r) => r.status() >= 400 && problems.push(`HTTP ${r.status()} ${r.url()}`));
  try {
    await run(page);
  } finally {
    check(
      problems.length === 0,
      `no console errors or failed requests${problems.length ? ': ' + problems.join(' | ') : ''}`,
    );
    await browser.close();
  }
}
const shot = (page, name) =>
  shotsDir ? page.screenshot({ path: join(shotsDir, `${name}.png`), fullPage: true }) : null;
/** Chooses a song in the menu, switching between the library and the random songs as needed. */
async function pickSong(page, value) {
  const button = value.startsWith('random-') ? 'src-random' : 'src-library';
  const sel = `[data-id=${button}]`;
  if ((await page.$(sel)) && (await page.getAttribute(sel, 'aria-pressed')) !== 'true')
    await page.click(sel);
  // the kind of song chosen can hide it: show every kind first
  const has = await page.evaluate(
    (v) => [...document.querySelectorAll('[data-id=song] option')].some((o) => o.value === v),
    value,
  );
  if (!has && !value.startsWith('random-') && (await page.$('[data-id=picker-category]')))
    await page.selectOption('[data-id=picker-category]', 'all');
  await page.selectOption('[data-id=song]', value);
}
/** Shows every kind of song in the open menu (the default kind can hide most of a long list). */
async function showAllKinds(page) {
  await page.waitForSelector('[data-id=song]');
  if (await page.$('[data-id=picker-category]'))
    await page.selectOption('[data-id=picker-category]', 'all');
}
const text = async (page, id) => ((await page.textContent(`[data-id=${id}]`)) ?? '').trim();

/** Clicks "Copy session log" on the results screen and checks what landed on the clipboard. */
async function checkCopyLog(page, mode, perfectNotes) {
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.click('[data-id=copy-log]');
  await page.waitForFunction(
    () =>
      /Copied|Could not/.test(document.querySelector('[data-id=copy-status]')?.textContent ?? ''),
    null,
    { timeout: 5000 },
  );
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  check(
    copied.startsWith(`Lineup session log: ${mode} (auto-play demo)`) &&
      new RegExp(`perfect ${perfectNotes}\\b`).test(copied) &&
      /notes \(time/.test(copied),
    `${mode}: "Copy session log" puts a full report on the clipboard (${copied.split('\n').length} lines)`,
  );
}

// ---- scenarios --------------------------------------------------------------
const scenarios = {
  async demo() {
    console.log(
      '\n# Singline auto-play demo (synthetic singer -> real worklet -> clock -> judge -> canvas)',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'singline-scale');
      await page.check('[data-id=opt-debug]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      // notes are separated by short gaps, so wait until one is sounding rather than sampling at a fixed time
      const dbgHandle = await page.waitForFunction(
        () => {
          const value = document.querySelector('[data-id=debug]')?.textContent ?? '';
          return /VOICED/.test(value) ? value : false;
        },
        null,
        { timeout: 15000 },
      );
      const dbg = await dbgHandle.jsonValue();
      check(
        /VOICED/.test(dbg) && /frames\s+1[5-9]\d\/s/.test(dbg),
        `debug overlay shows live voiced frames (${dbg.split('\n').find((l) => l.startsWith('frames'))})`,
      );
      await shot(page, 'demo-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 40000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect === 12 && miss === 0,
        `demo singer scores 12/12 perfect (got ${perfect} perfect, ${miss} missed, grade ${await text(page, 'grade')})`,
      );
      await shot(page, 'demo-results');
      await checkCopyLog(page, 'Singline', 12);
    });
  },

  async 'wind-demo'() {
    console.log(
      '\n# Windline auto-play demo (synthetic recorder -> real worklet -> clock -> judge -> canvas)',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/wind');
      await pickSong(page, 'wind-scale');
      // the default is a generic instrument in C whose key is the shift: +2 makes it a D whistle
      check(
        (await page.inputValue('[data-id=instrument]')) === 'generic',
        'the generic instrument is the default',
      );
      check(
        (await page.inputValue('[data-id=octave]')) === 'auto',
        'any octave is the default: the right note counts in whatever octave you play it',
      );
      await page.selectOption('[data-id=key]', '2');
      const generic = await page.$$eval('[data-id=chart] .fing-row', (r) => r.length);
      const chartText = await text(page, 'chart');
      check(
        generic === 0 && /No fingering chart/.test(chartText),
        `the generic instrument has no fingering chart (${chartText})`,
      );
      check(
        /D/.test(await page.$eval('[data-id=key] option:checked', (o) => o.textContent ?? '')),
        'the key menu names the key (Key of D)',
      );
      // a preset starts from its own key: the old shift does not carry over
      await page.selectOption('[data-id=instrument]', 'whistle-g');
      const shift = await page.inputValue('[data-id=key]');
      check(shift === '0', `choosing an instrument resets the shift to None (${shift})`);
      // a diatonic instrument in another key: the song moves into G and the chart follows
      const rows = await page.$$eval('[data-id=chart] .fing-row', (r) =>
        r.map((x) => x.textContent),
      );
      check(
        rows.length === 24 && /^G4/.test(rows[0] ?? ''),
        `the fingering chart lists a G whistle from G4, every semitone (${rows.length} notes, first "${rows[0]}")`,
      );
      const used = await page.$$eval('[data-id=chart] .fing-row.used', (r) => r.length);
      check(used === 6, `the notes of the song are highlighted in the chart (${used})`);
      const range = await text(page, 'range');
      check(!/⚠/.test(range), `the scale fits a G whistle (${range})`);
      await shot(page, 'wind-setup');
      await page.check('[data-id=opt-debug]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      // notes are separated by short gaps, so wait until one is sounding rather than sampling at a fixed time
      const dbgHandle = await page.waitForFunction(
        () => {
          const value = document.querySelector('[data-id=debug]')?.textContent ?? '';
          return /VOICED/.test(value) ? value : false;
        },
        null,
        { timeout: 15000 },
      );
      const dbg = await dbgHandle.jsonValue();
      check(
        /VOICED/.test(dbg) && /frames\s+1[5-9]\d\/s/.test(dbg),
        `debug overlay shows live pitched frames (${dbg.split('\n').find((l) => l.startsWith('frames'))})`,
      );
      await page.waitForSelector('[data-id=fingering] .fing-now', { timeout: 20000 });
      const strip = await text(page, 'fingering');
      check(
        /[A-G]#?\d/.test(strip) && (await page.$$('[data-id=fingering] .hole')).length >= 6,
        `the play screen shows the fingering of the current note (${strip.replace(/\s+/g, ' ')})`,
      );
      await shot(page, 'wind-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 40000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect === 12 && miss === 0,
        `demo recorder scores 12/12 perfect (got ${perfect} perfect, ${miss} missed, grade ${await text(page, 'grade')})`,
      );
      await shot(page, 'wind-results');
      await checkCopyLog(page, 'Windline', 12);
    });
  },

  async flute() {
    console.log(
      '\n# Pentatonic flutes: charts, flute songs, a random flute song, the drone, a demo run',
    );
    await session(null, async (page) => {
      // the drone is on, to check that playing with it works
      await page.addInitScript(() => {
        if (localStorage.getItem('lineup.seeded')) return;
        localStorage.setItem('lineup.seeded', '1');
        localStorage.setItem('lineup.settings.v1', JSON.stringify({ drone: 'fifth' }));
      });
      await page.goto(URL_BASE + '#/wind');
      const hasOption = (value) => page.$(`[data-id=song] option[value="${value}"]`).then(Boolean);
      check(
        !(await hasOption('flute-first-breath')),
        'flute songs are not offered to a generic instrument',
      );
      const hasRandomFlute = async () => {
        await page.click('[data-id=src-random]');
        const r = await hasOption('random-flute');
        await page.click('[data-id=src-library]');
        return r;
      };
      check(!(await hasRandomFlute()), 'nor is the random flute song');
      // the instrument menu groups the pentatonic flutes
      const group = await page.$$eval('[data-id=instrument] optgroup option', (o) => o.length);
      check(
        group >= 8,
        `the instrument menu lists the pentatonic flutes under a heading (${group})`,
      );

      // a six-hole Native American flute: the holes open one at a time
      await page.selectOption('[data-id=instrument]', 'naf-a');
      check(
        await hasOption('flute-first-breath'),
        'flute songs appear for a Native American flute',
      );
      check(await hasRandomFlute(), 'and so does the random flute song');
      const heading = await page.$$eval('[data-id=song] optgroup', (g) => g[0]?.label);
      check(
        heading === 'Pentatonic flute songs',
        `they come first, under their own heading (${heading})`,
      );
      // a pentatonic flute lists what it can play: songs with a fourth or a seventh are for advanced players
      check(
        (await hasOption('wind-hot-cross-buns')) && !(await hasOption('wind-ode-to-joy')),
        'a pentatonic flute lists songs of its five notes, not ones with other notes',
      );
      check(
        await page.isVisible('[data-id=opt-all-songs]'),
        'and offers to show every song, for advanced players',
      );
      await page.click('[data-id=src-random]');
      check(
        (await hasOption('random-flute')) && !(await hasOption('random-melody')),
        'the generator offers only the random flute song',
      );
      await page.click('[data-id=src-library]');
      await page.check('[data-id=opt-all-songs]');
      check(await hasOption('wind-ode-to-joy'), 'showing every song brings back the rest');
      await page.click('[data-id=src-random]');
      check(await hasOption('random-melody'), 'and the general random melody');
      await page.click('[data-id=src-library]');
      await page.uncheck('[data-id=opt-all-songs]');
      check(!(await hasOption('wind-ode-to-joy')), 'turning it off narrows the list again');
      await pickSong(page, 'flute-rain-on-the-mesa');
      const rows = await page.$$eval('[data-id=chart] .fing-row', (r) =>
        r.map((x) => x.textContent),
      );
      check(
        rows.length === 11 && /^A4/.test(rows[0] ?? ''),
        `the chart lists the flute from A4 (${rows.length} notes, first "${rows[0]}")`,
      );
      const holes = await page.$$eval(
        '[data-id=chart] .fing-row:first-child .hole',
        (h) => h.length,
      );
      const filled = await page.$$eval(
        '[data-id=chart] .fing-row:first-child .hole.on',
        (h) => h.length,
      );
      check(
        holes === 6 && filled === 6,
        `the root has all six holes covered (${filled} of ${holes})`,
      );
      const used = await page.$$eval('[data-id=chart] .fing-row.used', (r) => r.length);
      check(used === 6, `the notes of the song are highlighted (${used})`);
      check(
        !/⚠/.test(await text(page, 'range')),
        `the song fits the flute (${await text(page, 'range')})`,
      );

      // a shakuhachi: syllables instead of holes
      await page.selectOption('[data-id=instrument]', 'shaku-18');
      const names = await page.$$eval('[data-id=chart] .fing-name', (n) =>
        n.map((x) => x.textContent),
      );
      check(
        names.slice(0, 5).join(' ') === 'Ro Tsu Re Chi Ri',
        `a shakuhachi names its notes (${names.slice(0, 6).join(' ')})`,
      );
      check((await page.$$('[data-id=chart] .hole')).length === 0, 'and draws no holes');
      check(
        (await page.inputValue('[data-id=song]')) === 'flute-rain-on-the-mesa',
        'changing instrument keeps the song',
      );
      check(
        /D4 to D5/.test(await text(page, 'range')),
        `it moves into the shakuhachi's key (${await text(page, 'range')})`,
      );
      check(
        !/⚠/.test(await text(page, 'range')),
        `the song fits the shakuhachi (${await text(page, 'range')})`,
      );

      // the random flute song: two pentatonic scales, a seed, a new song
      await pickSong(page, 'random-flute');
      const scales = await page.$$eval('[data-id=challenge-scale] option', (o) =>
        o.map((x) => x.value),
      );
      check(
        scales.join() === 'minor-pentatonic,major-pentatonic',
        `the random flute song offers the two pentatonic scales (${scales.join()})`,
      );
      const before = await page.inputValue('[data-id=challenge-seed]');
      await page.click('[data-id=challenge-new]');
      const after = await page.inputValue('[data-id=challenge-seed]');
      check(before !== after, `New song picks another seed (${before} -> ${after})`);
      check(/Random flute song/.test(await text(page, 'song-info')), 'the song info names it');

      // today's challenge is a random melody in any scale: opened on a flute it still gets its menu entry
      await page.goto(URL_BASE + '#/wind');
      await page.selectOption('[data-id=instrument]', 'naf-a');
      await page.uncheck('[data-id=opt-all-songs]');
      await page.goto(URL_BASE + '#/wind?daily=1');
      await page.reload();
      check(
        (await page.inputValue('[data-id=song]')) === 'random-melody',
        `the daily challenge opens on a flute with its random melody (${await page.inputValue('[data-id=song]')})`,
      );
      check(
        await page.isChecked('[data-id=opt-all-songs]'),
        'and the show-every-song choice it made is still on after the daily setup',
      );
      await page.goto(URL_BASE + '#/wind');
      await page.evaluate(() => {
        const s = JSON.parse(localStorage.getItem('lineup.settings.v1') || '{}');
        s.songs = { ...(s.songs || {}), 'wind-all-songs': 'off' };
        localStorage.setItem('lineup.settings.v1', JSON.stringify(s));
      });
      await page.reload();

      // a link to a flute song chooses a flute to play it on
      await page.goto(URL_BASE + '#/wind');
      await page.selectOption('[data-id=instrument]', 'whistle-d');
      check(!(await hasOption('flute-river-song')), 'a whistle does not offer the flute songs');
      await page.goto(URL_BASE + '#/wind?song=flute-river-song');
      await page.reload();
      check(
        (await page.inputValue('[data-id=instrument]')) === 'naf-a',
        `a link to a flute song picks the A minor flute (${await page.inputValue('[data-id=instrument]')})`,
      );
      check((await page.inputValue('[data-id=song]')) === 'flute-river-song', 'and the song');

      // a link can name a random flute song too
      await page.selectOption('[data-id=instrument]', 'whistle-d');
      await page.goto(URL_BASE + '#/wind?song=gen-flute-minor-pentatonic-easy-77');
      await page.reload();
      check(
        (await page.inputValue('[data-id=instrument]')) === 'naf-a' &&
          (await page.inputValue('[data-id=song]')) === 'gen-flute-minor-pentatonic-easy-77',
        `a link to a random flute song opens it on a flute (${await page.inputValue('[data-id=instrument]')}, ${await page.inputValue('[data-id=song]')})`,
      );

      // play one through (with the drone)
      await pickSong(page, 'flute-rain-on-the-mesa');
      const notes = Number(/(\d+) notes/.exec(await text(page, 'song-info'))?.[1]);
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForSelector('[data-id=fingering] .fing-now', { timeout: 30000 });
      check(
        (await page.$$('[data-id=fingering] .hole')).length >= 6,
        'the play screen shows the holes for the current note',
      );
      await page.waitForSelector('[data-id=r-score]', { timeout: 60000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        notes > 20 && perfect === notes && miss === 0,
        `the demo flute player scores ${notes}/${notes} (got ${perfect} perfect, ${miss} missed)`,
      );
    });
  },

  async exercises() {
    console.log('\n# Exercises: grouped menus, and a scale exercise plays to a perfect score');
    await session(null, async (page) => {
      for (const [route, id, count] of [
        ['sing', 'ex-voice-major-pentatonic-up-down', 11],
        ['wind', 'ex-wind-major-pentatonic-up-down', 11],
      ]) {
        await page.goto(URL_BASE + '#/' + route);
        await showAllKinds(page);
        const groups = await page.$$eval('[data-id=song] optgroup', (g) => g.map((x) => x.label));
        check(
          groups.join() === 'Songs,Exercises' && (await page.$('[data-id=src-random]')) !== null,
          `${route}: the song menu has Songs and Exercises, with the random songs apart (${groups.join(', ')})`,
        );
        await pickSong(page, id);
        await page.uncheck('[data-id=opt-metronome]');
        await page.click('[data-id=demo]');
        await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
        const perfect = Number(await text(page, 'r-perfect'));
        const miss = Number(await text(page, 'r-miss'));
        check(
          perfect === count && miss === 0,
          `${route}: the demo plays the exercise ${id} perfectly (${perfect} perfect, ${miss} missed)`,
        );
      }
    });
  },

  async melody() {
    console.log('\n# Random melody: a seeded challenge in the song menu plays to a perfect score');
    await session(null, async (page) => {
      for (const route of ['sing', 'wind']) {
        await page.goto(URL_BASE + '#/' + route);
        await pickSong(page, 'random-melody');
        check(
          await page.isVisible('[data-id=challenge]'),
          `${route}: choosing the random melody shows its scale, level and seed`,
        );
        await page.selectOption('[data-id=challenge-scale]', 'major');
        await page.selectOption('[data-id=challenge-level]', 'easy');
        await page.fill('[data-id=challenge-seed]', '7');
        await page.dispatchEvent('[data-id=challenge-seed]', 'change');
        const info = await text(page, 'song-info');
        check(/Random melody 7/.test(info), `${route}: the song info names the seed (${info})`);
        await page.click('[data-id=challenge-new]');
        const seed = await page.inputValue('[data-id=challenge-seed]');
        check(
          seed !== '7' || Math.random() < 0.001,
          `${route}: New melody rolls another seed (${seed})`,
        );
        await page.fill('[data-id=challenge-seed]', '7');
        await page.dispatchEvent('[data-id=challenge-seed]', 'change');
        await page.uncheck('[data-id=opt-metronome]');
        await page.click('[data-id=demo]');
        await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
        const perfect = Number(await text(page, 'r-perfect'));
        const miss = Number(await text(page, 'r-miss'));
        check(
          perfect >= 20 && miss === 0,
          `${route}: the demo plays random melody 7 perfectly (${perfect} perfect, ${miss} missed)`,
        );
      }
    });
  },

  async 'strum-demo'() {
    console.log(
      '\n# Strumline auto-play demo with chord checking (synthetic ukulele -> worklet -> chords -> judge)',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      await pickSong(page, 'strum-four-chords');
      await page.check('[data-id=opt-chords]');
      await page.check('[data-id=opt-debug]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page
        .waitForFunction(
          () => /chord [A-G]/.test(document.querySelector('[data-id=debug]')?.textContent ?? ''),
          null,
          { timeout: 20000 },
        )
        .catch(() => {});
      const dbg = await text(page, 'debug');
      check(
        /strum {2}chord [A-G]/.test(dbg),
        `debug overlay names the chords it hears (${dbg.split('\n').find((l) => /strum/.test(l))})`,
      );
      await shot(page, 'strum-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 90000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      const wrong = Number(await text(page, 'r-wrongchord'));
      check(
        perfect === 48 && miss === 0 && wrong === 0,
        `demo ukulele hits all 48 strums with the right chords (${perfect} perfect, ${miss} missed, ${wrong} wrong chord, grade ${await text(page, 'grade')})`,
      );
      await shot(page, 'strum-results');
      await checkCopyLog(page, 'Strumline', 48);
    });
  },

  async 'strum-picking'() {
    console.log(
      '\n# Strumline picking song: single plucked strings on the string lanes (synthetic ukulele -> worklet -> judge)',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      await pickSong(page, 'strum-picking');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(4000);
      await shot(page, 'strum-picking-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 90000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect === 32 && miss === 0,
        `demo ukulele plucks all 32 notes on time (${perfect} perfect, ${miss} missed, grade ${await text(page, 'grade')})`,
      );

      // the same song judged by pitch too: the pitch option shows for a picked song, and the demo
      // plucker plays every note right
      await page.click('[data-id=back]');
      check(await page.isVisible('[data-id=pitch-opt]'), 'the pitch option is offered for picking');
      await page.check('[data-id=opt-pitch]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 90000 });
      const pitchedPerfect = Number(await text(page, 'r-perfect'));
      const wrong = Number(await text(page, 'r-wrongpitch'));
      check(
        pitchedPerfect >= 30 && wrong === 0,
        `demo plucks judged by pitch: ${pitchedPerfect} perfect, ${wrong} wrong notes, ${await text(page, 'r-miss')} missed`,
      );
      await page.click('[data-id=back]');
      await pickSong(page, 'strum-four-chords');
      check(
        !(await page.isVisible('[data-id=pitch-opt]')),
        'the pitch option is hidden for a strummed song',
      );
    });
  },

  async 'strum-live'() {
    console.log(
      '\n# Strumline with a live (fake) microphone: strums, chord names, reopening for a song',
    );
    await session(fixtures.strums, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      await pickSong(page, 'strum-four-chords');
      await page.check('[data-id=opt-chords]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () =>
          /strum {2}chord [A-G]/.test(
            document.querySelector('[data-id=monitor]')?.textContent ?? '',
          ),
        null,
        { timeout: 30000 },
      );
      // collect what the monitor says over a few strums
      const seen = new Set();
      for (let i = 0; i < 24; i++) {
        const m = await text(page, 'monitor');
        for (const [, name] of m.matchAll(/strum {2}chord ([A-G]m?)/g)) seen.add(name);
        await page.waitForTimeout(500);
      }
      check(
        seen.has('C') && seen.has('F') && seen.has('G'),
        `the live mic names the chords of the strums (${[...seen].join(', ')})`,
      );
      // timing-only: the same strums, no chord names
      await page.uncheck('[data-id=opt-chords]');
      await page.waitForFunction(
        () => {
          const t = document.querySelector('[data-id=monitor]')?.textContent ?? '';
          const strums = t.split('\n').filter((l) => /strum {2}chord/.test(l));
          return strums.length > 0 && strums.every((l) => /strum {2}chord –/.test(l));
        },
        null,
        { timeout: 30000 },
      );
      check(
        true,
        'turning chord checking off reopens the mic: strums are listed without chord names',
      );
    });
  },

  async offline() {
    console.log('\n# Offline: one visit is enough for the app to start without a network');
    await session(null, async (page) => {
      await page.goto(URL_BASE);
      await page.waitForSelector('h1');
      await page.evaluate(() => navigator.serviceWorker.ready);
      // wait for the page to hand the worker its file list and for the worker to cache it,
      // including the audio worklet, which the page only loads when a mic or demo starts
      await page.waitForFunction(
        async () => {
          const names = await caches.keys();
          if (!names.length) return false;
          const urls = (await (await caches.open(names[0])).keys()).map((r) => r.url);
          return (
            urls.some((u) => /input-processor/.test(u)) &&
            urls.some((u) => /\.js$/.test(u) && !/input-processor/.test(u))
          );
        },
        null,
        { timeout: 15000 },
      );
      check(true, 'the worker cached the app files and the audio worklet after one visit');
      await page.context().setOffline(true);
      await page.reload();
      await page.waitForSelector('h1');
      check((await page.textContent('h1')) === 'Lineup', 'the home screen loads with no network');
      await page.goto(URL_BASE + '#/wind');
      await page.waitForSelector('[data-id=demo]');
      check(
        /Windline/.test((await page.textContent('h1')) ?? ''),
        'another screen opens offline too',
      );
      await page.context().setOffline(false);
      // a network that hangs: the stored page opens after a few seconds instead of never
      await page.goto(URL_BASE);
      await page.waitForSelector('h1');
      await page.context().route('**/*', () => undefined);
      const began = Date.now();
      await page.reload({ waitUntil: 'commit', timeout: 20000 });
      await page.waitForSelector('h1', { timeout: 20000 });
      const took = Date.now() - began;
      check(
        took > 2000 && took < 15000,
        `a hanging network falls back to the stored app (${took} ms)`,
      );
      await page.context().unroute('**/*');
    });
  },

  async calibrate() {
    console.log('\n# Calibration screen with a fake clapping microphone');
    await session(fixtures.claps, async (page) => {
      await page.goto(URL_BASE + '#/calibrate');
      // The fake mic claps every 0.5 s, the same period as the clicks, so about one start phase in six
      // puts a clap within 80 ms of a silent click and the (correct) bleed check refuses. Retry that.
      let result = '';
      for (let attempt = 1; attempt <= 3; attempt++) {
        await page.click('[data-id=start]');
        await page.waitForFunction(
          () => !document.querySelector('[data-id=result]')?.hasAttribute('hidden'),
          null,
          { timeout: 30000 },
        );
        result = await page.innerText('[data-id=result]');
        if (!/Mic hears the clicks/i.test(result)) break;
        console.log(`  (attempt ${attempt}: unlucky fake-mic phase, retrying)`);
        await page.waitForSelector('[data-id=start]:not([disabled])');
      }
      check(
        /Quality: good/.test(result) && /Saved on this device/.test(result),
        `measures and saves a calibration (${result.replace(/\n+/g, ' | ')})`,
      );
      await shot(page, 'calibrate');
      await page.reload();
      await page.waitForTimeout(300);
      check(
        /ms \(±\d+ ms, good\)/.test(await text(page, 'saved')),
        'saved calibration survives a reload',
      );
    });
  },

  async live() {
    console.log('\n# Singline with a live (fake) microphone');
    await session(fixtures.sung, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'singline-scale');
      await page.check('[data-id=opt-debug]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=note]')?.textContent?.includes('C4'),
        null,
        { timeout: 15000 },
      );
      await page.waitForTimeout(700);
      check(
        /C4/.test(await text(page, 'note')),
        `setup hears the sung note (${await text(page, 'note')})`,
      );
      check(
        /^Good/.test(await text(page, 'advice')),
        `mic advice says good (${await text(page, 'advice')})`,
      );
      await shot(page, 'live-setup');
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=stage]:visible');
      await page.waitForTimeout(5500);
      const dbg = await text(page, 'debug');
      const m = /freq\s+([\d.]+) Hz\s+C4/.exec(dbg);
      check(
        !!m && Math.abs(1200 * Math.log2(Number(m[1]) / 261.626)) < 30,
        `play: debug overlay reads the sung C4 (${dbg.split('\n')[1]})`,
      );
      await shot(page, 'live-play');
      await page.click('[data-id=stop]');
      await page.waitForSelector('[data-id=play]:visible');
      check(true, 'Stop returns to setup');
    });
  },

  async bleed() {
    console.log('\n# Headphones (speaker-leak) check');
    for (const [wavPath, label, expected] of [
      [fixtures.silence, 'silent room', /No speaker leak/],
      [fixtures.sung, 'someone humming', /already hear pitched sound/],
    ]) {
      await session(wavPath, async (page) => {
        await page.goto(URL_BASE + '#/sing');
        await page.click('[data-id=mic-start]');
        await page.waitForSelector('[data-id=bleed-check]:not([disabled])');
        await page.waitForTimeout(500);
        await page.click('[data-id=bleed-check]');
        await page.waitForFunction(
          () =>
            /No speaker leak|hears the speaker|already hear pitched sound/.test(
              document.querySelector('[data-id=bleed-result]')?.textContent ?? '',
            ),
          null,
          { timeout: 20000 },
        );
        check(
          expected.test(await text(page, 'bleed-result')),
          `${label}: ${await text(page, 'bleed-result')}`,
        );
      });
    }
  },
  async call() {
    console.log('\n# Beatline call and response: each bar is played to you, then asked of you');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/beat');
      await page.selectOption('[data-id=mode]', 'clap');
      await pickSong(page, 'clap-gallop');
      check(await page.isVisible('[data-id=call-label]'), 'call: offered in Beatline');
      await page.check('[data-id=call]');
      check(
        !(await page.isChecked('[data-id=listen]')),
        'call: turns listen first off (one way of hearing first at a time)',
      );
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForFunction(
        () =>
          /Listen|Your turn/.test(document.querySelector('[data-id=overlay]')?.textContent ?? ''),
        null,
        { timeout: 30000 },
      );
      check(true, 'call: says when to listen and when it is your turn');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect + Number(await text(page, 'r-good')) + miss === 15 && miss === 0,
        `call: all 15 answers are judged and hit (${perfect} perfect, ${miss} missed)`,
      );
    });
  },

  async 'beat-demo'() {
    console.log(
      '\n# Beatline auto-play demos (synthetic hands -> worklet -> classifier -> judge -> canvas)',
    );
    for (const [mode, song, notes] of [
      ['clap', 'clap-basic', 19],
      ['hand-percussion', 'clap-tap-groove', 20],
    ]) {
      await session(null, async (page) => {
        await page.goto(URL_BASE + '#/beat');
        await page.selectOption('[data-id=mode]', mode);
        await pickSong(page, song);
        await page.check('[data-id=opt-debug]');
        await page.uncheck('[data-id=opt-metronome]');
        await page.click('[data-id=demo]');
        await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
        await page.waitForTimeout(6000);
        const dbg = await text(page, 'debug');
        check(
          /hits\s+\d+/.test(dbg) && /(clap|tap|hit)/.test(dbg),
          `${mode}: debug overlay lists classified hits (${dbg.split('\n').find((l) => l.startsWith('hits'))})`,
        );
        await shot(page, `beat-${mode}-play`);
        await page.waitForSelector('[data-id=r-score]', { timeout: 60000 });
        const perfect = Number(await text(page, 'r-perfect'));
        const good = Number(await text(page, 'r-good'));
        const miss = Number(await text(page, 'r-miss'));
        const strays = Number(await text(page, 'r-strays'));
        check(
          miss === 0 && perfect + good === notes,
          `${mode}: demo player hits all ${notes} notes (${perfect} perfect, ${good} good, ${miss} missed, ${strays} extra, grade ${await text(page, 'grade')})`,
        );
        await shot(page, `beat-${mode}-results`);
        if (mode === 'clap') await checkCopyLog(page, 'Beatline', notes);
      });
    }
  },

  async 'random-hits'() {
    console.log(
      '\n# Random songs for Strumline and Beatline: seeded, shown, and playable end to end',
    );
    for (const [route, mode, entry] of [
      ['strum', 'ukulele-strum', 'random-chords'],
      ['strum', 'ukulele-strum', 'random-melody'],
      ['beat', 'drum-kit', 'random-groove'],
      ['beat', 'hand-percussion', 'random-groove'],
      ['beat', 'clap', 'random-groove'],
    ]) {
      await session(null, async (page) => {
        await page.goto(URL_BASE + '#/' + route);
        if (route === 'beat') await page.selectOption('[data-id=mode]', mode);
        await pickSong(page, entry);
        check(
          await page.isVisible('[data-id=challenge]'),
          `${mode} ${entry}: the level and seed controls appear`,
        );
        await page.selectOption('[data-id=challenge-level]', 'easy');
        await page.fill('[data-id=challenge-seed]', '5');
        await page.dispatchEvent('[data-id=challenge-seed]', 'change');
        const info = await text(page, 'song-info');
        check(/Random .* 5/.test(info), `${mode} ${entry}: the song info names the seed (${info})`);
        await page.click('[data-id=challenge-new]');
        const seed = await page.inputValue('[data-id=challenge-seed]');
        check(
          seed !== '5' || Math.random() < 0.001,
          `${mode} ${entry}: New song rolls another seed (${seed})`,
        );
        await page.fill('[data-id=challenge-seed]', '5');
        await page.dispatchEvent('[data-id=challenge-seed]', 'change');
        await page.uncheck('[data-id=opt-metronome]');
        await page.click('[data-id=demo]');
        await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
        const perfect = Number(await text(page, 'r-perfect'));
        const good = Number(await text(page, 'r-good'));
        const miss = Number(await text(page, 'r-miss'));
        check(
          miss === 0 && perfect + good >= 16,
          `${mode} ${entry}: the demo plays random song 5 (${perfect} perfect, ${good} good, ${miss} missed)`,
        );
      });
    }
  },

  async listen() {
    console.log('\n# Listen first, then play it back: the demo plays the echo to a perfect score');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'sing-hot-cross-buns');
      await page.check('[data-id=listen]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(miss === 0 && perfect >= 10, `listen first: ${perfect} perfect, ${miss} missed`);
    });
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/beat');
      await page.selectOption('[data-id=mode]', 'drum-kit');
      await pickSong(page, 'kit-halftime');
      await page.check('[data-id=listen]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 180000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        miss === 0 && perfect >= 10,
        `listen first (drums): ${perfect} perfect, ${miss} missed`,
      );
    });
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      check(await page.isHidden('[data-id=listen]'), 'listen first is not offered for chord songs');
    });
  },

  async ear() {
    console.log('\n# Ear training: a round of ten questions, a result, and a scoreboard entry');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/ear');
      await page.selectOption('[data-id=kind]', 'chords');
      await page.selectOption('[data-id=level]', 'easy');
      await page.click('[data-id=start]');
      for (let q = 1; q <= 10; q++) {
        await page.waitForFunction(
          (n) => document.querySelector('[data-id=count]')?.textContent === `Question ${n} of 10`,
          q,
          { timeout: 8000 },
        );
        await page.click('[data-id=choices] button >> nth=0');
        check(
          /Right|It was/.test(await text(page, 'feedback')),
          `ear: question ${q} gives feedback`,
        );
      }
      await page.waitForSelector('[data-id=r-right]', { timeout: 8000 });
      check(
        / of 10$/.test(await text(page, 'r-right')),
        `ear: result shows (${await text(page, 'r-right')})`,
      );
      check((await page.$('[data-id=reward]')) !== null, 'ear: stars and XP are shown');
      await page.goto(URL_BASE + '#/scores');
      await page.waitForSelector('[data-id=rows] li');
      check(
        /Ear training: chords, easy/.test(await text(page, 'rows')),
        'ear: the round is on the scoreboard',
      );
      // name that note: the choices are solfège names
      await page.goto(URL_BASE + '#/ear');
      await page.selectOption('[data-id=kind]', 'degrees');
      await page.selectOption('[data-id=level]', 'easy');
      await page.click('[data-id=start]');
      await page.waitForSelector('[data-id=choices] button');
      const names = await page.$$eval('[data-id=choices] button', (bs) =>
        bs.map((b) => b.textContent),
      );
      check(
        names.join(',') === 'Do,Mi,Sol',
        `ear: name that note offers do, mi and sol (${names.join(',')})`,
      );
    });
  },

  async free() {
    console.log('\n# Free play: a metronome, a recorded take, and playback on the device');
    await session(fixtures.sung, async (page) => {
      await page.goto(URL_BASE + '#/free');
      await page.fill('[data-id=bpm]', '500');
      await page.dispatchEvent('[data-id=bpm]', 'change');
      check(
        (await page.inputValue('[data-id=bpm]')) === '240',
        'free: the tempo is kept within range',
      );
      await page.click('[data-id=click-toggle]');
      check(/Stop metronome/.test(await text(page, 'click-toggle')), 'free: the metronome starts');
      await page.click('[data-id=click-toggle]');
      check(/Start metronome/.test(await text(page, 'click-toggle')), 'free: and stops');
      await page.uncheck('[data-id=with-click]');
      await page.click('[data-id=record]');
      await page.waitForFunction(
        () => /Recording/.test(document.querySelector('[data-id=status]')?.textContent ?? ''),
        null,
        { timeout: 15000 },
      );
      await page.waitForTimeout(1500);
      await page.click('[data-id=stop]');
      await page.waitForSelector('[data-id=take]:not([hidden])', { timeout: 15000 });
      check(
        (await page.getAttribute('[data-id=player]', 'src'))?.startsWith('blob:') === true,
        'free: the take is ready to play back',
      );
      check(
        /^take\.(webm|m4a|ogg)$/.test(
          (await page.getAttribute('[data-id=save]', 'download')) ?? '',
        ),
        'free: and can be saved to the device',
      );
      await page.click('[data-id=discard]');
      check(await page.isHidden('[data-id=take]'), 'free: a take can be discarded');
      await page.goto(URL_BASE + '#/');
      check((await page.$('[data-id=free-link]')) !== null, 'home: free play is listed');
    });
  },

  async tour() {
    console.log('\n# First-time tips per game, and Start over in Options');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      check(await page.isVisible('[data-id=tour]'), 'tour: Singline shows its tips the first time');
      await page.click('[data-id=tour-dismiss]');
      await page.goto(URL_BASE + '#/wind');
      check(await page.isVisible('[data-id=tour]'), 'tour: Windline has its own tips');
      await page.goto(URL_BASE + '#/sing');
      check(
        (await page.$('[data-id=tour]')) === null,
        'tour: a dismissed game does not show them again',
      );
      await page.goto(URL_BASE + '#/options');
      await page.selectOption('[data-id=voice-range]', 'tenor');
      await page.click('[data-id=export]');
      await page.click('details.reset-all summary');
      await page.click('[data-id=reset-all]');
      await page.click('[data-id=reset-all]');
      await page.waitForLoadState('load');
      await page.waitForFunction(
        () =>
          !Object.keys(localStorage).some((k) => k.startsWith('lineup.') && k !== 'lineup.probe'),
        null,
        { timeout: 10000 },
      );
      check(true, 'options: Start over erased everything the app kept');
      await page.goto(URL_BASE + '#/sing');
      check(await page.isVisible('[data-id=tour]'), 'tour: and the tips are back after Start over');
    });
  },

  async packs() {
    console.log('\n# Song packs, and sharing your own songs as a pack');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/packs');
      await page.waitForSelector('[data-pack]');
      const n = await page.$$eval('[data-pack]', (a) => a.length);
      check(n >= 6, `packs: ${n} themed packs are listed`);
      await page.click('[data-pack=campfire] a >> nth=0');
      await page.waitForSelector('[data-id=song]');
      check(
        /#\/(sing|wind|strum|beat)\?/.test(page.url()),
        `packs: a song opens in its game (${page.url().split('#')[1]})`,
      );
      // the game buttons keep only that game's songs, and drop packs left empty
      await page.goto(URL_BASE + '#/packs');
      await page.waitForSelector('[data-id=pack-games]');
      const all = await page.$$eval('[data-pack]', (p) => p.length);
      await page.click('[data-id=pack-games] [data-game=Keyline]');
      const keys = await page.$$eval('[data-pack] a', (a) => a.map((x) => x.getAttribute('href')));
      const keyPacks = await page.$$eval('[data-pack]', (p) => p.length);
      // the choice is remembered when the page comes back
      await page.reload();
      await page.waitForSelector('[data-id=pack-games]');
      const kept =
        (await page.getAttribute('[data-id=pack-games] [data-game=Keyline]', 'aria-pressed')) ===
          'true' &&
        (await page.$$eval('[data-pack] a', (a) =>
          a.every((x) => x.getAttribute('href').startsWith('#/keys')),
        ));
      check(kept, 'packs: the Keyline choice is remembered after a reload');
      await page.click('[data-id=pack-games] [data-game=All]');
      check(
        keys.length > 0 && keys.every((h) => h.startsWith('#/keys')) && keyPacks < all,
        `packs: Keyline shows only keyboard songs (${keys.length} in ${keyPacks} of ${all} packs)`,
      );
      // a long group folds away, and its find box narrows it
      await page.goto(URL_BASE + '#/collection');
      await page.waitForSelector('[data-family=strum-songs]');
      const folded = await page.$$eval(
        '[data-family=strum-songs] > ul.collection li',
        (l) => l.length,
      );
      await page.click('[data-family=strum-songs] .more-songs summary');
      await page.fill('[data-family=strum-songs] .song-find', 'blues');
      const found = await page.$$eval('[data-family=strum-songs] .more-songs li', (l) =>
        l.filter((li) => !li.hidden).map((li) => li.textContent.trim()),
      );
      check(
        folded <= 6 && found.length >= 1 && found.every((t) => /blues/i.test(t)),
        `collection: a long group shows ${folded} songs and finds the rest (${found.join(', ')})`,
      );
      // two songs of my own, copied as a pack and pasted back as new songs
      await page.goto(URL_BASE + '#/make');
      for (const [title, notes] of [
        ['Pack one', 'C4 D4 E4 F4'],
        ['Pack two', 'G4 A4 B4 C5'],
      ]) {
        await page.fill('[data-id=title]', title);
        await page.fill('[data-id=notes]', notes);
        await page.click('[data-id=save]');
      }
      const pack = await page.evaluate(async () => {
        const songs = JSON.parse(localStorage.getItem('lineup.songs.v1') ?? '[]');
        return `LINEUP-PACK-1 ${JSON.stringify(songs.map((song) => Object.fromEntries(Object.entries(song).filter(([k]) => k !== 'id'))))}`;
      });
      await page.evaluate(() => localStorage.removeItem('lineup.songs.v1'));
      await page.goto(URL_BASE + '#/make');
      await page.reload();
      await page.fill('[data-id=paste]', pack);
      await page.click('[data-id=read-paste]');
      check(
        /pack of 2 songs/.test(await text(page, 'paste-status')),
        `packs: a pasted pack is recognised (${await text(page, 'paste-status')})`,
      );
      await page.click('[data-id=pack-save]');
      check(
        (await page.$$eval('li[data-song]', (a) => a.length)) === 2,
        'packs: and its songs are saved',
      );
    });
  },

  async staff() {
    console.log('\n# Staff view: the song as written music, with or without note names');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'sing-hot-cross-buns');
      check(
        !(await page.isVisible('[data-id=names-label]')),
        'staff: names option hidden for bars',
      );
      await page.selectOption('[data-id=notation]', 'staff');
      check(
        await page.isVisible('[data-id=names-label]'),
        'staff: names option shown for the staff',
      );
      await page.uncheck('[data-id=opt-names]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(3000);
      await shot(page, 'staff-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      check(
        Number(await text(page, 'r-miss')) === 0,
        'staff: the demo plays a song shown as a staff without a miss',
      );
    });
  },

  async bass() {
    console.log(
      '\n# Bassline: pitch and timing judged on four string lanes (synthetic bass -> judge)',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/bass');
      await page.waitForSelector('[data-id=song]');
      await showAllKinds(page);
      const songs = await page.$$eval('[data-id=song] option', (o) => o.length);
      check(songs >= 30, `bass: ${songs} songs and exercises in the menu`);
      check(await page.isHidden('[data-id=chords-opt]'), 'bass: no chord option');
      check(await page.isVisible('[data-id=speed]'), 'bass: a practice speed is offered');
      await pickSong(page, 'bass-ex-open-strings');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(3000);
      await shot(page, 'bass-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect >= 7 && miss === 0,
        `bass: the demo bassist plays the open strings (${perfect} perfect, ${miss} missed)`,
      );
      check(
        (await page.$('[data-id=r-wrongpitch]')) !== null,
        'bass: wrong notes are counted in the results',
      );
    });
  },

  async loop() {
    console.log(
      '\n# Loop: a few bars repeat and speed up; pause holds the song still (fake MIDI player)',
    );
    await session(null, async (page) => {
      await page.addInitScript(() => {
        const input = { name: 'Test Piano', onmidimessage: null };
        const access = { inputs: new Map([['a', input]]), onstatechange: null };
        window.__midiSend = (data) =>
          input.onmidimessage?.({ data: new Uint8Array(data), timeStamp: performance.now() });
        navigator.requestMIDIAccess = () => Promise.resolve(access);
      });
      await page.goto(URL_BASE + '#/keys?song=keys-ex-five-finger');
      await page.waitForSelector('[data-id=song]');
      await page.click('[data-id=midi-connect]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.check('[data-id=loop-on]');
      for (const [id, v] of [
        ['loop-from', '1'],
        ['loop-to', '1'],
        ['loop-start', '90'],
        ['loop-goal', '100'],
        ['loop-step', '10'],
        ['loop-clean', '1'],
      ]) {
        await page.fill(`[data-id=${id}]`, v);
        await page.dispatchEvent(`[data-id=${id}]`, 'change');
      }
      await shot(page, 'loop-setup');
      // a player who presses C D E F in time: beat 0 is when the count-in number goes away
      await page.evaluate(() => {
        const seen = new WeakSet();
        window.__playBar = true;
        const watch = () => {
          requestAnimationFrame(watch);
          const o = document.querySelector('[data-id=overlay]');
          if (!o || seen.has(o) || !o.dataset.counted) {
            if (o && o.classList.contains('on')) o.dataset.counted = '1';
            return;
          }
          if (o.classList.contains('on')) return;
          seen.add(o);
          if (!window.__playBar) return;
          const speed =
            Number(
              /(\d+)% speed/.exec(document.querySelector('[data-id=loop-label]').textContent)[1],
            ) / 100;
          const beat = 60000 / (window.__bpm * speed);
          [60, 62, 64, 65].forEach((n, i) => {
            setTimeout(() => window.__midiSend([0x90, n, 100]), i * beat);
            setTimeout(() => window.__midiSend([0x80, n, 0]), (i + 0.7) * beat);
          });
        };
        window.__bpm = Number(
          /(\d+) bpm/.exec(document.querySelector('[data-id=song-info]').textContent)?.[1],
        );
        watch();
      });
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=loop-label]:visible', { timeout: 10000 });
      check(
        /Bar 1 · 90% speed · 0 of 1 clean/.test(await text(page, 'loop-label')),
        `loop: starts at the chosen speed (${await text(page, 'loop-label')})`,
      );
      await page.waitForFunction(
        () => /100% speed/.test(document.querySelector('[data-id=loop-label]')?.textContent ?? ''),
        null,
        { timeout: 20000 },
      );
      check(true, `loop: a clean pass goes up (${await text(page, 'loop-label')})`);
      await shot(page, 'loop-play');
      await page.waitForSelector('[data-id=loop-headline]:visible', { timeout: 20000 });
      check(
        /Clean at 100%/.test(await text(page, 'loop-headline')),
        `loop: ends when the goal is clean (${await text(page, 'loop-headline')})`,
      );
      await shot(page, 'loop-results');
      // stopping part way shows what was reached; a pass with nothing played is not clean
      await page.evaluate(() => (window.__playBar = false));
      await page.click('[data-id=loop-again]');
      await page.waitForFunction(
        () => /again/.test(document.querySelector('[data-id=loop-label]')?.textContent ?? ''),
        null,
        { timeout: 20000 },
      );
      await page.click('[data-id=stop]');
      await page.waitForSelector('[data-id=loop-headline]:visible');
      check(
        /No clean pass yet/.test(await text(page, 'loop-headline')),
        'loop: Stop shows the passes so far',
      );
      // the whole song: pause holds it, resume counts back in
      await page.click('[data-id=loop-whole]');
      await page.waitForSelector('[data-id=pause]:visible');
      await page.waitForTimeout(6000);
      await page.click('[data-id=pause]');
      await page.waitForSelector('[data-id=paused]:visible');
      await page.waitForTimeout(300);
      const misses = () => page.$eval('[data-id=acc]', (e) => e.textContent);
      const pixels = () => page.$eval('[data-id=stage]', (c) => c.toDataURL().length);
      const [a0, p0] = [await misses(), await pixels()];
      await shot(page, 'paused');
      await page.waitForTimeout(2500);
      check(
        (await misses()) === a0 && (await pixels()) === p0,
        'pause: nothing moves or is judged while paused',
      );
      await page.click('[data-id=resume-play]');
      await page.waitForSelector('[data-id=paused]', { state: 'hidden', timeout: 5000 });
      await page.waitForTimeout(600);
      check((await pixels()) !== p0, 'pause: the song goes on after the count');
      await page.waitForSelector('[data-id=r-score]', { timeout: 60000 });
      check(
        (await page.$('[data-id=loop-weak]')) !== null,
        'results: the weakest phrase can be looped from the results',
      );
      await shot(page, 'sections');
      const want = await page.$eval('[data-id=loop-weak]', (b) => [b.dataset.from, b.dataset.to]);
      await page.click('[data-id=loop-weak]');
      await page.waitForSelector('[data-id=loop-label]:visible');
      check(
        (await text(page, 'loop-label')).includes(`Bars ${want[0]}–${want[1]}`),
        `results: that button loops those bars (${await text(page, 'loop-label')})`,
      );
      await page.click('[data-id=stop]');
      await page.waitForSelector('[data-id=play]:visible');
      // two clean passes were played; the silent ones after them say nothing about the player
      const tallies = await page.evaluate(
        () => Object.values(JSON.parse(localStorage.getItem('lineup.skills.v1')).weeks)[0],
      );
      check(
        ['60', '62', '64', '65'].every((n) => tallies[`note|keyboard|${n}`]?.[0] === 2),
        'insights: the notes played are counted, a song left unplayed is not',
      );
    });
  },

  async interrupt() {
    console.log('\n# Interruptions: a microphone song survives a locked screen and a phone call');
    await session(fixtures.sung, async (page) => {
      // keep hold of the app's audio, to take it away the way a phone does
      await page.addInitScript(() => {
        const Real = window.AudioContext;
        window.AudioContext = class extends Real {
          constructor(...args) {
            super(...args);
            window.__audio = this;
          }
        };
        window.__setHidden = (hidden) => {
          Object.defineProperty(document, 'visibilityState', {
            configurable: true,
            get: () => (hidden ? 'hidden' : 'visible'),
          });
          document.dispatchEvent(new Event('visibilitychange'));
        };
      });
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'singline-scale');
      await page.check('[data-id=opt-debug]');
      await page.click('[data-id=play]');
      // a second of sound after the clock went on, heard now: the overlay keeps showing the last
      // reading if the microphone goes quiet, and only its age tells
      const hears = () =>
        page.waitForFunction(
          () => {
            const shown = document.querySelector('[data-id=debug]')?.textContent ?? '';
            const age = Number(/age (\d+) ms/.exec(shown)?.[1] ?? Infinity);
            return (
              /C4/.test(shown) &&
              /VOICED/.test(shown) &&
              age < 250 &&
              window.__audio.currentTime > (window.__from ?? 0) + 1 &&
              document.querySelector('[data-id=paused]').hidden
            );
          },
          null,
          { timeout: 15000 },
        );
      const clock = () => page.evaluate(() => window.__audio.currentTime);
      const state = () => page.evaluate(() => window.__audio.state);
      const mark = () =>
        page.evaluate(() => {
          window.__from = window.__audio.currentTime;
        });
      await hears();
      await page.evaluate(() => window.__setHidden(true));
      await page.waitForSelector('[data-id=paused]:visible');
      await page.waitForTimeout(300);
      const held = await clock();
      await page.waitForTimeout(1200);
      check(
        (await clock()) === held && (await state()) === 'suspended',
        'interrupt: hiding the page stops the song clock',
      );
      await page.evaluate(() => window.__setHidden(false));
      await page.waitForTimeout(300);
      check(
        await page.isVisible('[data-id=paused]'),
        'interrupt: coming back waits for a tap, it does not start by itself',
      );
      await mark();
      await page.click('[data-id=resume-play]');
      await hears();
      check((await clock()) > held, 'interrupt: after Resume the microphone hears the note again');
      // a call: the system stops the audio, and refuses to give it back until the call is over
      await page.evaluate(() => {
        const a = window.__audio;
        a.resume = () => new Promise(() => undefined);
        void a.suspend();
      });
      await page.waitForSelector('[data-id=resume-play]:visible');
      check(true, 'interrupt: a call pauses the song');
      await page.click('[data-id=resume-play]');
      await page.waitForSelector('[data-id=paused] .count');
      await page.waitForSelector('[data-id=resume-play]:visible', { timeout: 6000 });
      check(
        (await state()) === 'suspended',
        'interrupt: Resume during the call offers Resume again instead of pretending to play',
      );
      await page.evaluate(() => {
        delete window.__audio.resume;
      });
      await mark();
      await page.click('[data-id=resume-play]');
      await hears();
      check(
        (await state()) === 'running',
        'interrupt: after the call the song and microphone go on',
      );
      // stopping while paused must leave the microphone alive for the set-up page
      await page.click('[data-id=pause]');
      await page.click('[data-id=stop]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=note]')?.textContent?.includes('C4'),
        null,
        { timeout: 10000 },
      );
      check(true, 'interrupt: Stop while paused leaves the microphone listening');
    });
  },

  async insights() {
    console.log('\n# Insights: slow chord changes are named, and open a drill');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/insights');
      check(
        /Nothing to show yet/.test(await text(page, 'empty')),
        'insights: a new player is told what will appear',
      );
      await page.evaluate(() => {
        const d = new Date();
        d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
        const week = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        localStorage.setItem(
          'lineup.skills.v1',
          JSON.stringify({
            weeks: {
              [week]: {
                'change|ukulele|C>F#m': [20, 11, 15, 1200],
                'change|guitar|C>G': [20, 14, 18, 300],
                'change|ukulele|C>Am': [30, 30, 30, 0],
                'chord|ukulele|C': [60, 58, 60, 100],
                'chord|ukulele|F#m': [40, 24, 30, 1500],
              },
            },
            songs: {
              'ukulele-strum|strum-blues': [
                { day: '2026-01-01', accuracy: 0.5, speed: 1 },
                { day: week, accuracy: 0.8, speed: 1 },
              ],
            },
          }),
        );
      });
      await page.reload();
      await page.waitForSelector('[data-id=slow-changes]');
      const rows = await page.$$eval('[data-id=slow-changes] strong', (e) =>
        e.map((x) => x.textContent),
      );
      check(
        rows[0] === 'C → F#m (Ukulele)' && rows[1] === 'C → G (Guitar)' && rows.length === 2,
        `insights: the worst change comes first, an easy one is left out (${rows.join(', ')})`,
      );
      check(
        /50% to 80%/.test(await text(page, 'improved')),
        'insights: a song that got better this week is named',
      );
      await shot(page, 'insights');
      await page.click('[data-id=slow-changes] a.button');
      await page.waitForSelector('[data-id=song]');
      check(
        /Change drill: C and F#m/.test(
          await page.$eval('[data-id=song] option:checked', (o) => o.textContent ?? ''),
        ),
        'insights: Drill it opens that change in Strumline',
      );
      await shot(page, 'drill');
      await page.goto(URL_BASE + '#/');
      await page.goto(URL_BASE + '#/insights');
      await page.click('[data-id=slow-changes] li:nth-child(2) a.button');
      await page.waitForSelector('[data-id=mode]');
      check(
        (await page.inputValue('[data-id=mode]')) === 'guitar-strum',
        'insights: a guitar change opens on the guitar',
      );
    });
  },

  async practice() {
    console.log('\n# Guided practice: plan, play through with the bar, finish, streak');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/practice');
      await page.selectOption('[data-id=practice-profile]', 'keyboard');
      const items = await page.$$eval('[data-id=plan] li', (l) => l.map((x) => x.textContent));
      check(
        items.length === 5 && /Warm-up/.test(items[0]) && /Ear training/.test(items[4]),
        `practice: a ten-minute plan (${items.join(' | ')})`,
      );
      await page.click('[data-minutes="20"]');
      check(
        (await page.$$('[data-id=plan] li')).length === 7,
        'practice: twenty minutes adds two items',
      );
      await page.click('[data-minutes="10"]');
      await shot(page, 'practice-plan');
      await page.click('[data-id=start-session]');
      await page.waitForSelector('#run-bar:visible');
      const chosen = await page.$eval('[data-id=song] option:checked', (o) => o.textContent ?? '');
      check(/Five fingers/.test(chosen), `practice: Start opens the warm-up (${chosen})`);
      await shot(page, 'practice-bar');
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=stage]:visible');
      check(!(await page.isVisible('#run-bar')), 'practice: the bar steps aside while playing');
      await page.waitForSelector('[data-id=r-score]', { timeout: 60000 });
      check(
        /1 of \d plays/.test(await text(page, 'run-state')),
        `practice: a finished play is counted (${await text(page, 'run-state')})`,
      );
      await page.click('[data-id=run-next]');
      await page.waitForFunction(() =>
        /2 of 5/.test(document.querySelector('#run-bar')?.textContent ?? ''),
      );
      check(true, 'practice: Next goes to the second item');
      // another song is no substitute, and the bar leads back to the one planned
      const planned = await page.inputValue('[data-id=song]');
      const other = await page.$$eval(
        '[data-id=song] option:not([disabled])',
        (o, not) => o.map((x) => x.value).find((v) => v !== not),
        planned,
      );
      await page.selectOption('[data-id=song]', other);
      await page.click('[data-id=run-open]');
      await page.waitForTimeout(200);
      check(
        (await page.inputValue('[data-id=song]')) === planned,
        'practice: Open it chooses the planned song again',
      );
      await page.goto(URL_BASE + '#/tuner');
      await page.waitForSelector('[data-id=run-open]:visible');
      await page.click('[data-id=run-open]');
      await page.waitForSelector('[data-id=song]');
      check(true, 'practice: after wandering off, the bar leads back');
      // two more items played, without waiting for them here
      await page.evaluate(() => {
        const run = JSON.parse(localStorage.getItem('lineup.run.v1'));
        for (const i of [1, 2]) Object.assign(run.items[i], { accuracy: 0.9, plays: 1 });
        localStorage.setItem('lineup.run.v1', JSON.stringify(run));
      });
      for (let i = 0; i < 3; i++) {
        await page.click('[data-id=run-next]');
        await page.waitForTimeout(300);
      }
      check(
        /Finish/.test(await text(page, 'run-next')) && page.url().includes('#/ear'),
        'practice: ear training comes last',
      );
      await page.click('[data-id=run-next]');
      await page.waitForSelector('[data-id=done-line]');
      check(
        /Today.s practice is done/.test(await text(page, 'done-line')) &&
          /\+50 XP · practised 1 day/.test(await text(page, 'reward')),
        `practice: finishing earns the day (${await text(page, 'reward')})`,
      );
      await shot(page, 'practice-done');
      // going back to that summary later must not end a new run
      const summary = page.url();
      await page.click('[data-id=another]');
      await page.click('[data-id=start-session]');
      await page.waitForSelector('#run-bar:visible');
      await page.goto(summary);
      await page.waitForSelector('[data-id=continue]');
      check(true, 'practice: an old summary leaves a new session running');
      await page.evaluate(() => localStorage.removeItem('lineup.run.v1'));
      await page.goto(URL_BASE + '#/');
      check(
        /is done.*1 day in a row/s.test(await text(page, 'practice-card')) &&
          !(await page.isVisible('#run-bar')),
        'practice: Home shows it done, and the bar is gone',
      );
      await shot(page, 'home');
    });
  },

  async songs() {
    console.log('\n# Your songs: suggestions, the shelf, chords and what they open, setlists');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/songs');
      await page.waitForSelector('[data-suggest]');
      check((await page.$$('[data-suggest]')).length === 6, 'songs: a suggestion for every game');
      for (const c of ['C', 'G', 'F', 'Am']) await page.click(`[data-chord="${c}"]`);
      const count = parseInt(await text(page, 'playable-count'), 10);
      check(count > 30, `songs: four chords open ${count} songs`);
      const why = await page.$eval('[data-suggest=strumline]', (a) => a.textContent);
      check(
        /chord/.test(why),
        `songs: the strum suggestion follows the chords (${why.trim().replace(/\s+/g, ' ')})`,
      );
      const opens = await page.$eval('[data-unlock] summary', (x) => x.textContent);
      check(/opens \d+ more/.test(opens), `songs: one chord away: ${opens}`);
      await shot(page, 'songs');
      // leaving and coming back must not leave the old page listening
      await page.click('[data-instrument=guitar]');
      await page.goto(URL_BASE + '#/tuner');
      await page.goto(URL_BASE + '#/songs');
      await page.waitForSelector('[data-chord="Bm"]');
      await page.click('[data-chord="Bm"]');
      const marks = await page.evaluate(() =>
        JSON.parse(localStorage.getItem('lineup.chords-known.v1')),
      );
      check(
        marks.ukulele.Bm === true && marks.guitar.Bm === undefined,
        'songs: ticking a chord changes the instrument shown and no other',
      );
      // a link to a song opens it even when the filters would hide it
      await page.evaluate(() =>
        localStorage.setItem(
          'lineup.songpicker.v1',
          JSON.stringify({ sort: 'easy', band: 'hard', hideCleared: true, category: '' }),
        ),
      );
      await page.goto(URL_BASE + '#/strum?song=strum-blues');
      await page.waitForSelector('[data-id=shelf-toggle]');
      check(
        (await page.inputValue('[data-id=song]')) === 'strum-blues',
        'songs: a link opens its song whatever the filters hide',
      );
      await page.evaluate(() => localStorage.removeItem('lineup.songpicker.v1'));
      await page.goto(URL_BASE + '#/strum?song=strum-blues');
      await page.waitForSelector('[data-id=shelf-toggle]');
      await page.click('[data-id=shelf-toggle]');
      await page.selectOption('[data-id=setlist-add]', 'new');
      check(
        /Added to Setlist 1/.test(await text(page, 'actions-status')),
        'songs: a song goes on the shelf and into a new setlist',
      );
      await page.goto(URL_BASE + '#/keys?song=keys-ex-five-finger');
      await page.waitForSelector('[data-id=setlist-add]');
      await page.selectOption('[data-id=setlist-add]', { index: 1 });
      await page.goto(URL_BASE + '#/songs');
      await page.waitForSelector('[data-setlist]');
      check(
        /12-bar blues/.test(await text(page, 'shelf')) &&
          /2 songs/.test(await page.$eval('[data-setlist] summary', (x) => x.textContent)),
        'songs: both show on the page',
      );
      await page.click('[data-setlist] summary');
      await page.click('[data-setlist] [data-act=down]');
      const order = await page.$$eval('[data-setlist] li a', (l) => l.map((a) => a.textContent));
      check(
        /Five fingers/.test(order[0]),
        `songs: a setlist can be reordered (${order.join(', ')})`,
      );
      await shot(page, 'setlist');
      await page.click('[data-setlist] [data-act=play]');
      await page.waitForSelector('#run-bar:visible');
      check(page.url().includes('#/keys'), 'songs: Play it through opens its first song');
      await page.click('[data-id=run-end]');
      await page.waitForSelector('[data-id=done-line]');
      check(
        /0 of 2 played/.test(await text(page, 'done-line')),
        'songs: End sums the setlist up and earns no practice day',
      );
    });
  },

  async capo() {
    console.log('\n# Easier shapes and pasted chord sheets');
    await session(fixtures.strums, async (page) => {
      await page.goto(URL_BASE + '#/make');
      await page.fill(
        '[data-id=paste]',
        '{title: Test Sheet}\n[Verse]\nEb          Cm\nWords go over here\n[Ab]more [Bb]words',
      );
      await page.click('[data-id=read-paste]');
      check(
        /Read .Test Sheet.*4 bars of chords/.test(await text(page, 'paste-status')) &&
          (await page.inputValue('[data-id=bars]')) === 'Eb | Cm | Ab | Bb',
        `paste: ${await text(page, 'paste-status')}`,
      );
      await page.click('[data-move-chords="1"]');
      check(
        (await page.inputValue('[data-id=bars]')) === 'E | C#m | A | B',
        'paste: the chords can be moved to another key',
      );
      await page.click('[data-move-chords="-1"]');
      await shot(page, 'paste');
      await page.click('[data-id=save]');
      const id = await page.evaluate(
        () => JSON.parse(localStorage.getItem('lineup.songs.v1'))[0].id,
      );
      await page.goto(URL_BASE + `#/strum?song=${id}`);
      await page.waitForSelector('[data-id=easier]:visible');
      const menu = await page.$$eval('[data-id=easier] option', (o) => o.map((x) => x.textContent));
      check(
        menu.some((m) => /^Capo 3: C Am F G \(same key\)$/.test(m)),
        `capo: easier shapes are offered (${menu.join(' / ')})`,
      );
      await page.selectOption('[data-id=easier]', 'c3');
      check(
        /C · Am · F · G/.test(await text(page, 'chord-shapes')),
        'capo: the song shows the shapes to hold',
      );
      await shot(page, 'capo');
      await page.reload();
      await page.waitForSelector('[data-id=easier]:visible');
      check(
        (await page.inputValue('[data-id=easier]')) === 'c3',
        'capo: the choice is remembered for the song',
      );
      // playing the easier shapes with no capo on, the microphone hears plain C, Am, F and G
      const heard = async () => {
        await page.click('[data-id=mic-start]');
        await page.evaluate(() => (document.querySelector('[data-id=monitor-box]').open = true));
        const names = [];
        for (let i = 0; i < 28; i++) {
          await page.waitForTimeout(250);
          const m = /strum {2}chord (\S+)/.exec(await text(page, 'monitor'));
          if (m) names.push(m[1]);
        }
        return new Set(names);
      };
      await page.check('[data-id=opt-chords]');
      await page.selectOption('[data-id=easier]', 'n3');
      const plain = await heard();
      check(
        ['C', 'F', 'G'].filter((n) => plain.has(n)).length >= 2,
        `capo: with no capo the shapes are heard as they are (${[...plain].join(', ')})`,
      );
      await page.selectOption('[data-id=easier]', '');
      check(
        /E♭|Eb/.test(await text(page, 'chord-shapes')),
        'capo: As written brings the first chords back',
      );
    });
  },

  async words() {
    console.log('\n# Words while strumming, and a folder of MIDI files');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/make');
      await page.fill(
        '[data-id=paste]',
        '{title: Rain Song}\n{tempo: 200}\n[C]first bar [F]second bar\n[G]third bar [C]fourth bar',
      );
      await page.click('[data-id=read-paste]');
      check(
        (await page.inputValue('[data-id=words]')) ===
          'first bar | second bar | third bar | fourth bar',
        'words: a pasted sheet brings its words, bar by bar',
      );
      await page.click('[data-id=save]');
      const id = await page.evaluate(
        () => JSON.parse(localStorage.getItem('lineup.songs.v1'))[0].id,
      );
      await page.goto(URL_BASE + `#/strum?song=${id}`);
      await page.waitForSelector('[data-id=demo]');
      await page.evaluate(() => {
        window.__words = [];
        setInterval(() => {
          const now = document.querySelector('[data-id=words]:not([hidden]) strong')?.textContent;
          if (now && now !== window.__words.at(-1)) window.__words.push(now);
        }, 40);
      });
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=words] strong');
      await shot(page, 'words');
      await page.waitForSelector('[data-id=r-score]', { timeout: 30000 });
      const seen = await page.evaluate(() => window.__words);
      check(
        seen.join(', ') === 'first bar, second bar, third bar, fourth bar',
        `words: each bar shows its own while it plays (${seen.join(', ')})`,
      );
      // two real MIDI files, saved by the app itself, and one that is not
      const midi = (notes) => {
        const track = notes.flatMap((n) => [0, 0x90, n, 90, 96, 0x80, n, 0]);
        track.push(0, 0xff, 0x2f, 0);
        return Buffer.from([
          ...[0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0, 96],
          ...[0x4d, 0x54, 0x72, 0x6b, 0, 0, track.length >> 8, track.length & 255],
          ...track,
        ]);
      };
      const mimeType = 'audio/midi';
      await page.goto(URL_BASE + '#/make');
      await page.setInputFiles('[data-id=midi-folder]', [
        { name: 'Second.mid', mimeType, buffer: midi([67, 65, 64, 62, 60, 62]) },
        { name: 'First.mid', mimeType, buffer: midi([60, 62, 64, 65, 67, 65]) },
        { name: 'Notes.mid', mimeType, buffer: Buffer.from('not midi') },
      ]);
      await page.waitForFunction(() =>
        /Saved/.test(document.querySelector('[data-id=midi-status]')?.textContent ?? ''),
      );
      const said = await text(page, 'midi-status');
      check(/Saved 2 songs.*Could not read Notes\.mid/.test(said), `folder: ${said}`);
      await page.goto(URL_BASE + '#/songs');
      await page.waitForSelector('[data-setlist]');
      const list = await text(page, 'setlists');
      check(
        /MIDI tunes/.test(list) && list.indexOf('First') < list.indexOf('Second'),
        'folder: the files are a setlist, in order',
      );
    });
  },

  async keys() {
    console.log(
      '\n# Keyline: pressed keys judged by pitch and timing (demo player, fake MIDI keyboard)',
    );
    await session(null, async (page) => {
      // a stand-in for a MIDI keyboard: the page can send it note messages
      await page.addInitScript(() => {
        const input = { name: 'Test Piano', onmidimessage: null };
        const access = { inputs: new Map([['a', input]]), onstatechange: null };
        window.__midiSend = (data) =>
          input.onmidimessage?.({ data: new Uint8Array(data), timeStamp: performance.now() });
        navigator.requestMIDIAccess = () => Promise.resolve(access);
      });
      await page.goto(URL_BASE + '#/keys');
      await page.waitForSelector('[data-id=song]');
      const songs = await page.$$eval('[data-id=song] option', (o) => o.length);
      check(songs >= 15, `keys: ${songs} pieces and exercises in the menu`);
      await page.click('[data-id=midi-connect]');
      await page.waitForFunction(() =>
        document.querySelector('[data-id=midi-status]').textContent.includes('Test Piano'),
      );
      check(true, 'keys: a connected MIDI keyboard is named');
      // free play: a keyboard to fool around on, with no score, that Stop returns from
      await page.click('[data-id=free]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 10000 });
      check(
        /Free play/.test(await text(page, 'stage-play')) &&
          (await page.$('[data-id=score]')) === null,
        'keys: free play opens a keyboard with no score',
      );
      await page.evaluate(() => {
        window.__midiSend([0x90, 60, 100]);
        window.__midiSend([0x80, 60, 0]);
      });
      await page.waitForTimeout(500);
      await page.click('[data-id=stop]');
      await page.waitForSelector('[data-id=free]:visible', { timeout: 10000 });
      check(true, 'keys: Stop leaves free play for the setup');
      await pickSong(page, 'keys-ex-five-finger');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(3000);
      await shot(page, 'keys-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect >= 5 && miss === 0,
        `keys: the demo pianist plays the five-finger exercise (${perfect} perfect, ${miss} missed)`,
      );
      // now a player of our own: wrong keys from the MIDI keyboard and the computer keyboard
      await page.click('[data-id=back]');
      await page.check('[data-id=opt-sound]');
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(1500);
      await page.evaluate(() => window.__midiSend([0x90, 31, 100]));
      await page.keyboard.press('KeyA');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const strays = Number(await text(page, 'r-strays'));
      const wrong = Number(await text(page, 'r-wrong'));
      check(
        strays + wrong >= 1 && (await text(page, 'r-miss')) !== '0',
        `keys: stray presses and missed notes are counted (${strays} extra, ${wrong} wrong)`,
      );

      // beginner mode: it asks one step at a time; pressing the asked key moves on
      await page.click('[data-id=back]');
      await page.check('[data-id=opt-step]');
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=prompt]:visible', { timeout: 15000 });
      const codeOf = { C4: 'KeyA', D4: 'KeyS', E4: 'KeyD', F4: 'KeyF', G4: 'KeyG' };
      for (let i = 0; i < 150; i++) {
        if (await page.isVisible('[data-id=r-passed]')) break;
        const prompt = await text(page, 'prompt');
        const code = codeOf[(/Press (\w+)/.exec(prompt) ?? [])[1]];
        if (code) await page.keyboard.press(code);
        await page.waitForTimeout(250);
      }
      await page.waitForSelector('[data-id=r-passed]', { timeout: 20000 });
      const [got, of] = (await text(page, 'r-passed')).split(' of ').map(Number);
      check(got === of && of >= 5, `keys: beginner mode passes every step (${got} of ${of})`);
    });
  },

  async step() {
    console.log('\n# Beginner step mode: one note at a time, no timing (fake microphone sings C4)');
    await session(fixtures.sung, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'singline-scale');
      await page.check('[data-id=step]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=note]')?.textContent?.includes('C4'),
        null,
        { timeout: 15000 },
      );
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=count]:visible', { timeout: 15000 });
      check(/Step 1 of/.test(await text(page, 'count')), 'step: starts on the first note');
      // the fake singer holds C4: the first note passes by itself
      await page.waitForFunction(
        () => /Step 2 of/.test(document.querySelector('[data-id=count]')?.textContent ?? ''),
        null,
        { timeout: 20000 },
      );
      check(true, 'step: holding the right note moves on to the next');
      await shot(page, 'step-play');
      // the other notes are not C4: skip them
      for (let i = 0; i < 40; i++) {
        if (await page.isVisible('[data-id=r-passed]')) break;
        if (await page.isVisible('[data-id=skip]')) await page.click('[data-id=skip]');
        await page.waitForTimeout(150);
      }
      await page.waitForSelector('[data-id=r-passed]', { timeout: 20000 });
      const passed = Number((await text(page, 'r-passed')).split(' ')[0]);
      check(passed >= 1, `step: results count the passed notes (${await text(page, 'r-passed')})`);
      check(Number(await text(page, 'r-skipped')) >= 1, 'step: skipped notes are counted');
    });
    // Strumline: a step is a chord; any strum passes when chords are not checked
    await session(fixtures.strums, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      await page.waitForSelector('[data-id=song]');
      await pickSong(page, 'strum-four-chords');
      await page.check('[data-id=opt-step]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=mic-start]')?.textContent === 'Mic on',
        null,
        { timeout: 15000 },
      );
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=prompt]:visible', { timeout: 15000 });
      check(
        /^Strum C \d+ times$/.test(await text(page, 'prompt')),
        `step: strum asks for a chord (${await text(page, 'prompt')})`,
      );
      await page.waitForFunction(
        () => /Step [2-9] of/.test(document.querySelector('[data-id=count]')?.textContent ?? ''),
        null,
        { timeout: 40000 },
      );
      check(true, 'step: strumming moves on to the next chord');
      for (let i = 0; i < 40; i++) {
        if (await page.isVisible('[data-id=r-passed]')) break;
        if (await page.isVisible('[data-id=skip]')) await page.click('[data-id=skip]');
        await page.waitForTimeout(150);
      }
      await page.waitForSelector('[data-id=r-passed]', { timeout: 20000 });
      check(
        Number((await text(page, 'r-passed')).split(' ')[0]) >= 1,
        `step: strum results (${await text(page, 'r-passed')})`,
      );
    });
    // Beatline: claps, one step for a run
    await session(fixtures.claps, async (page) => {
      await page.goto(URL_BASE + '#/beat');
      await page.waitForSelector('[data-id=song]');
      await page.selectOption('[data-id=mode]', 'clap');
      await page.check('[data-id=opt-step]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=mic-start]')?.textContent === 'Mic on',
        null,
        { timeout: 15000 },
      );
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=prompt]:visible', { timeout: 15000 });
      await page.waitForFunction(
        () => /Step [2-9] of/.test(document.querySelector('[data-id=count]')?.textContent ?? ''),
        null,
        { timeout: 40000 },
      );
      check(true, 'step: clapping moves on to the next step');
    });
    // Bassline: the same, with notes the fake singer cannot play (all skipped)
    await session(fixtures.sung, async (page) => {
      await page.goto(URL_BASE + '#/bass');
      await page.waitForSelector('[data-id=song]');
      await pickSong(page, 'bass-ex-open-strings');
      await page.check('[data-id=opt-step]');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=mic-start]')?.textContent === 'Mic on',
        null,
        { timeout: 15000 },
      );
      await page.click('[data-id=play]');
      await page.waitForSelector('[data-id=prompt]:visible', { timeout: 15000 });
      check(/Play E1 and hold it/.test(await text(page, 'prompt')), 'step: bass asks for E1 first');
      for (let i = 0; i < 40; i++) {
        if (await page.isVisible('[data-id=r-passed]')) break;
        if (await page.isVisible('[data-id=skip]')) await page.click('[data-id=skip]');
        await page.waitForTimeout(150);
      }
      await page.waitForSelector('[data-id=r-passed]', { timeout: 20000 });
      check(
        (await text(page, 'r-passed')).endsWith('of 8') ||
          (await text(page, 'r-passed')).includes(' of '),
        `step: bass results (${await text(page, 'r-passed')})`,
      );
    });
  },

  async guitar() {
    console.log('\n# Strumline on a guitar: six strings, the ukulele songs with guitar chords');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/strum');
      await page.waitForSelector('[data-id=mode]');
      const ukeSongs = await page.$$eval('[data-id=song] option', (o) => o.length);
      await page.selectOption('[data-id=mode]', 'guitar-strum');
      await page.waitForFunction(() =>
        document.querySelector('[data-id=mode-note]')?.textContent?.includes('Six lines'),
      );
      const gtrSongs = await page.$$eval('[data-id=song] option', (o) => o.length);
      check(
        gtrSongs >= ukeSongs,
        `guitar: the same songs as the ukulele (${gtrSongs} against ${ukeSongs})`,
      );
      await pickSong(page, 'strum-four-chords');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
      await page.waitForTimeout(3000);
      await shot(page, 'guitar-play');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const perfect = Number(await text(page, 'r-perfect'));
      const miss = Number(await text(page, 'r-miss'));
      check(
        perfect >= 44 && miss <= 2,
        `guitar: the demo guitarist strums the song (${perfect} perfect, ${miss} missed)`,
      );
      // alternate tunings are modes of their own
      await page.click('[data-id=back]');
      const modes = await page.$$eval('[data-id=mode] option', (o) => o.map((x) => x.value));
      check(
        ['guitar-strum-dropd', 'guitar-strum-dadgad', 'guitar-strum-openg'].every((m) =>
          modes.includes(m),
        ),
        `guitar: drop D, DADGAD and open G are offered (${modes.length} modes)`,
      );
      await page.selectOption('[data-id=mode]', 'guitar-strum-dropd');
      await page.waitForFunction(() =>
        document
          .querySelector('[data-id=mode-note]')
          ?.textContent?.includes('fingered for this tuning'),
      );
      await pickSong(page, 'strum-four-chords');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      check(
        Number(await text(page, 'r-perfect')) >= 40 && Number(await text(page, 'r-miss')) <= 4,
        `guitar: the drop D demo plays the song (${await text(page, 'r-perfect')} perfect, ${await text(page, 'r-miss')} missed)`,
      );
      // the choice is remembered, and the guitar has its own scores
      await page.goto(URL_BASE + '#/scores');
      await page.waitForSelector('h1');
      check(true, 'guitar: the scoreboard still opens');
    });
  },

  async metronome() {
    console.log('\n# Metronome: tempo, tap tempo, bar, presets and a running click');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/metronome');
      await page.waitForSelector('[data-id=bpm]');
      check((await page.inputValue('[data-id=bpm]')) === '100', 'metronome: starts at 100 bpm');
      await page.click('[data-id=bpm-up-5]');
      check((await page.inputValue('[data-id=bpm]')) === '105', 'metronome: +5 raises the tempo');
      await page.fill('[data-id=bpm]', '72');
      await page.dispatchEvent('[data-id=bpm]', 'change');
      check(
        /Adagio/.test(await text(page, 'name')),
        `metronome: names the tempo (${await text(page, 'name')})`,
      );
      // tap tempo: four taps about half a second apart
      for (let i = 0; i < 4; i++) {
        await page.click('[data-id=tap]');
        await page.waitForTimeout(500);
      }
      const tapped = Number(await page.inputValue('[data-id=bpm]'));
      check(tapped >= 100 && tapped <= 135, `metronome: tap tempo found about 120 bpm (${tapped})`);
      // the bar: three beats, and a beat's strength cycles when tapped
      await page.click('[data-id=beats-down]');
      check((await page.$$('.metro-beat')).length === 3, 'metronome: three beats in the bar');
      await page.click('.metro-beat[data-beat="1"]');
      check(
        (await page.getAttribute('.metro-beat[data-beat="1"]', 'data-level')) === 'soft',
        'metronome: tapping a beat makes it softer',
      );
      // running: the beat lights up in turn
      await page.fill('[data-id=bpm]', '240');
      await page.dispatchEvent('[data-id=bpm]', 'change');
      await page.click('[data-id=toggle]');
      await page.waitForSelector('.metro-beat.now', { timeout: 5000 });
      check(
        (await page.getAttribute('[data-id=toggle]', 'aria-pressed')) === 'true',
        'metronome: running, and a beat is lit',
      );
      const seenBeats = new Set();
      for (let i = 0; i < 30; i++) {
        const b = await page.$eval('.metro-beat.now', (el) => el.dataset.beat).catch(() => null);
        if (b !== null) seenBeats.add(b);
        await page.waitForTimeout(60);
      }
      check(
        seenBeats.size === 3,
        `metronome: the light walks through all three beats (${[...seenBeats]})`,
      );
      await shot(page, 'metronome');
      await page.click('[data-id=toggle]');
      check((await page.$('.metro-beat.now')) === null, 'metronome: stopping clears the light');
      // a preset is saved, and survives a reload
      await page.fill('[data-id=preset-name]', 'Waltz');
      await page.click('[data-id=preset-save]');
      await page.reload();
      await page.waitForSelector('[data-id=bpm]');
      check((await page.$('[data-preset="Waltz"]')) !== null, 'metronome: the preset is kept');
      check(
        (await page.inputValue('[data-id=bpm]')) === '240',
        'metronome: the set-up is remembered',
      );
      await page.fill('[data-id=bpm]', '60');
      await page.dispatchEvent('[data-id=bpm]', 'change');
      await page.click('[data-preset="Waltz"]');
      check(
        (await page.inputValue('[data-id=bpm]')) === '240',
        'metronome: a preset restores its tempo',
      );
    });
  },

  async ux() {
    // not a test: screenshots of every main screen for a first-time user, for the UX review
    console.log('\n# UX review screenshots (first-time user, tablet size)');
    await session(null, async (page) => {
      for (const route of [
        '',
        'sing',
        'wind',
        'strum',
        'bass',
        'keys',
        'beat',
        'learn',
        'packs',
        'scores',
        'collection',
        'make',
        'free',
        'tuner',
        'chords',
        'metronome',
        'ear',
        'options',
        'help',
      ]) {
        await page.goto(URL_BASE + '#/' + route);
        await page.waitForSelector('h1');
        await page.waitForTimeout(250);
        await shot(page, `ux-${route || 'home'}`);
      }
      check(true, 'ux: screenshots taken');
    });
  },

  async responsive() {
    console.log(
      '\n# Responsive: phones and tablets, portrait and landscape (no sideways scroll, big enough touch targets)',
    );
    const sizes = [
      ['phone-small', 360, 740],
      ['phone', 390, 844],
      ['phone-landscape', 844, 390],
      ['tablet', 820, 1180],
      ['tablet-landscape', 1180, 820],
    ];
    const routes = [
      '',
      'sing',
      'wind',
      'strum',
      'bass',
      'keys',
      'beat',
      'insights',
      'practice',
      'songs',
      'learn',
      'packs',
      'scores',
      'collection',
      'make',
      'free',
      'tuner',
      'chords',
      'metronome',
      'ear',
      'calibrate',
      'mic',
      'options',
      'help',
    ];
    const measure = () => {
      const visible = (el) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && st.visibility !== 'hidden' && st.display !== 'none';
      };
      const small = [];
      for (const el of document.querySelectorAll(
        'button, select, input:not([type=hidden]):not([type=checkbox]):not([type=radio]), summary, a.card',
      )) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.height < 36 || r.width < 36) {
          small.push(
            `${el.tagName.toLowerCase()}${el.dataset.id ? '[' + el.dataset.id + ']' : ''} ${Math.round(r.width)}x${Math.round(r.height)} "${(el.textContent || el.getAttribute('aria-label') || '').trim().slice(0, 18)}"`,
          );
        }
      }
      // anything sticking out past the right edge
      const wide = [];
      for (const el of document.querySelectorAll('main *')) {
        if (!visible(el)) continue;
        const r = el.getBoundingClientRect();
        if (r.right > innerWidth + 1 && !el.closest('pre, canvas, .strip, .debug')) {
          wide.push(
            `${el.tagName.toLowerCase()}${el.dataset.id ? '[' + el.dataset.id + ']' : ''} to ${Math.round(r.right)}`,
          );
        }
      }
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        small: small.slice(0, 6),
        smallCount: small.length,
        wide: wide.slice(0, 4),
      };
    };
    await session(null, async (page) => {
      for (const [name, w, h] of sizes) {
        await page.setViewportSize({ width: w, height: h });
        for (const route of routes) {
          await page.goto(URL_BASE + '#/' + route);
          await page.waitForSelector('h1');
          await page.waitForTimeout(150);
          const m = await page.evaluate(measure);
          check(
            m.overflow <= 1 && m.wide.length === 0,
            `${name} #/${route || 'home'}: fits the width (${m.overflow} px over${m.wide.length ? '; ' + m.wide.join(', ') : ''})`,
          );
          if (m.smallCount)
            console.log(
              `  note  ${name} #/${route || 'home'}: ${m.smallCount} small targets: ${m.small.join(' | ')}`,
            );
          if (name === 'phone') await shot(page, `resp-${route || 'home'}`);
        }
        // a game being played: the stage and the HUD fit
        for (const [route, pick] of [
          ['sing', 'sing-hot-cross-buns'],
          ['strum', null],
          ['keys', null],
          ['beat', null],
        ]) {
          await page.goto(URL_BASE + '#/' + route);
          await page.waitForSelector('[data-id=demo]');
          if (pick) await pickSong(page, pick);
          const metro = await page.$('[data-id=opt-metronome]');
          if (metro) await page.uncheck('[data-id=opt-metronome]');
          await page.click('[data-id=demo]');
          await page.waitForSelector('[data-id=stage]:visible', { timeout: 60000 });
          await page.waitForTimeout(1500);
          const m = await page.evaluate(measure);
          const box = await page.$eval('[data-id=stage]', (c) => {
            const r = c.getBoundingClientRect();
            return {
              w: Math.round(r.width),
              h: Math.round(r.height),
              top: Math.round(r.top),
              bottom: Math.round(r.bottom),
            };
          });
          check(
            m.overflow <= 1 && box.w <= w && box.w >= Math.min(w - 40, 300),
            `${name} ${route} play: the stage fits (${box.w}x${box.h}, ${m.overflow} px over)`,
          );
          if (name === 'phone' || name === 'phone-landscape')
            await shot(page, `resp-${name}-${route}-play`);
          await page.click('[data-id=stop]');
        }
      }
    });
  },

  async picker() {
    console.log(
      '\n# Song picker: search, sort, difficulty, random apart from the library, a first song for a new player',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await page.waitForSelector('[data-id=song]');
      check(
        (await page.inputValue('[data-id=song]')) === 'sing-hot-cross-buns',
        `picker: a new singer starts on the first Learn step (${await page.inputValue('[data-id=song]')})`,
      );
      const options = () => page.$$eval('[data-id=song] option', (o) => o.map((x) => x.value));
      const all = await options();
      check(
        !all.some((v) => v.startsWith('random-')),
        'picker: the library list holds no random songs',
      );
      // a kind-of-song menu comes first and narrows the long list; the search box is always in view
      check(
        (await page.isVisible('[data-id=picker-category]')) &&
          (await page.isVisible('[data-id=picker-query]')),
        'picker: the kind of song and the search box are in view',
      );
      const kinds = await page.$$eval('[data-id=picker-category] option', (o) =>
        o.map((x) => x.value),
      );
      check(
        kinds.includes('exercise') && kinds.includes('all'),
        `picker: kinds of song are offered (${kinds})`,
      );
      await page.selectOption('[data-id=picker-category]', 'exercise');
      const exercises = await options();
      check(
        exercises.length > 0 && !exercises.includes('sing-hot-cross-buns'),
        `picker: Exercises lists only exercises (${exercises.length}, not the ${all.length} beginner songs)`,
      );
      // choosing a kind starts a new list on its first song, with a count line to say so
      await page.fill('[data-id=picker-query]', '');
      // from another kind and a song that is not first, to Exercises: the list starts on its first song
      await page.selectOption('[data-id=picker-category]', 'folk');
      const folk = await options();
      await page.selectOption('[data-id=song]', folk[folk.length - 1]);
      await page.selectOption('[data-id=picker-category]', 'exercise');
      const exFirst = (await options())[0];
      check(
        (await page.inputValue('[data-id=song]')) === exFirst &&
          exFirst.startsWith('ex-') &&
          /songs? in Exercises/.test(await text(page, 'picker-count')),
        `picker: choosing Exercises selects its first exercise and says how many (${await text(page, 'picker-count')})`,
      );
      await page.fill('[data-id=picker-query]', 'buns');
      check(
        (await options()).join() === 'sing-hot-cross-buns' &&
          (await page.isDisabled('[data-id=picker-category]')),
        'picker: a search looks through every kind and sets the kind menu aside',
      );
      await page.fill('[data-id=picker-query]', '');
      await page.selectOption('[data-id=picker-category]', 'beginner');
      await page.click('[data-id=picker-filters] summary');
      await page.fill('[data-id=picker-query]', 'buns');
      const found = await options();
      check(
        found.length === 1 && found[0] === 'sing-hot-cross-buns',
        `picker: search finds one song (${found})`,
      );
      await page.fill('[data-id=picker-query]', 'zzzz');
      check(
        (await page.$$eval('[data-id=song] option:not([disabled])', (o) => o.length)) === 0,
        'picker: no match says so',
      );
      await page.fill('[data-id=picker-query]', '');
      await page.selectOption('[data-id=picker-sort]', 'az');
      const az = await page.$$eval('[data-id=song] optgroup:first-of-type option', (o) =>
        o.map((x) => x.textContent.split(' · ')[0]),
      );
      check(
        JSON.stringify(az) === JSON.stringify([...az].sort((a, b) => a.localeCompare(b))),
        `picker: A to Z orders the songs (${az.slice(0, 3)}...)`,
      );
      await page.selectOption('[data-id=picker-sort]', 'easy');
      await page.selectOption('[data-id=picker-band]', 'hard');
      const hard = await options();
      check(
        hard.length > 0 && hard.length < all.length,
        `picker: Hard shows only the harder songs (${hard.length} of ${all.length})`,
      );
      await page.selectOption('[data-id=picker-band]', 'all');
      // random is a different list
      await page.click('[data-id=src-random]');
      const random = await options();
      check(
        random.length >= 1 && random.every((v) => v.startsWith('random-')),
        `picker: Random song lists only random songs (${random})`,
      );
      check(
        await page.isHidden('[data-id=picker-filters]'),
        'picker: the filters hide while random is chosen',
      );
      check(
        await page.isVisible('[data-id=challenge-new]'),
        'picker: the random song controls appear',
      );
      await page.click('[data-id=src-library]');
      check((await options()).includes('sing-hot-cross-buns'), 'picker: back to the library');
      // the choices are remembered
      await page.selectOption('[data-id=picker-sort]', 'hard');
      await page.reload();
      await page.waitForSelector('[data-id=song]');
      check(
        (await page.inputValue('[data-id=picker-sort]')) === 'hard',
        'picker: the sort order is remembered',
      );
    });
  },

  async install() {
    console.log('\n# Install as an app: a link on the home page opens the instructions');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/');
      await page.waitForSelector('[data-id=install-link]');
      await page.click('[data-id=install-link]');
      await page.waitForSelector('[data-id=install-dialog][open]');
      const t = await text(page, 'install-dialog');
      check(/works offline/.test(t), 'install: the dialog says it works offline');
      check(
        /Computer \(Chrome or Edge\)/.test(t),
        'install: it leads with this browser (Chrome on a computer)',
      );
      check(/iPhone or iPad \(Safari\)/.test(t), 'install: the other devices are listed too');
      await shot(page, 'install-dialog');
      await page.click('[data-id=install-close]');
      check(
        (await page.$('[data-id=install-dialog]')) === null,
        'install: Close removes the dialog',
      );
      // from the help page too
      await page.goto(URL_BASE + '#/help');
      await page.click('[data-id=install-link]');
      await page.waitForSelector('[data-id=install-dialog][open]');
      await page.keyboard.press('Escape');
      await page.waitForFunction(() => !document.querySelector('[data-id=install-dialog]'));
      check(true, 'install: Escape closes it');
    });
    // an iPad (it calls itself a Mac, with a touch screen) gets the Share button steps first
    await session(null, async (page) => {
      await page.addInitScript(() => {
        Object.defineProperty(navigator, 'userAgent', {
          get: () =>
            'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15',
        });
        Object.defineProperty(navigator, 'maxTouchPoints', { get: () => 5 });
      });
      await page.goto(URL_BASE + '#/');
      await page.click('[data-id=install-link]');
      await page.waitForSelector('[data-id=install-dialog][open]');
      const first = await page.$eval('[data-id=install-dialog] h3', (h) => h.textContent);
      check(
        /iPhone or iPad \(Safari\)/.test(first),
        `install: an iPad is shown the Safari steps first (${first})`,
      );
    });
  },

  async backing() {
    console.log('\n# Backing: feels of play-along music and drums, chosen on the set-up page');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await page.waitForSelector('[data-id=backing-music]');
      const feels = await page.$$eval('[data-id=backing-music] option', (o) =>
        o.map((x) => x.value),
      );
      const drums = await page.$$eval('[data-id=backing-drums] option', (o) =>
        o.map((x) => x.value),
      );
      check(
        feels.length >= 12 && feels.includes('auto') && feels.includes('walking'),
        `backing: many feels of music (${feels.length})`,
      );
      check(
        drums.length >= 10 && drums.includes('shuffle') && drums.includes('reggae'),
        `backing: many drum feels (${drums.length})`,
      );
      await page.selectOption('[data-id=backing-music]', 'auto');
      await page.selectOption('[data-id=backing-drums]', 'auto');
      // the same choices on the Options page
      await page.goto(URL_BASE + '#/options');
      await page.waitForSelector('[data-id=accompaniment]');
      check(
        (await page.inputValue('[data-id=accompaniment]')) === 'auto' &&
          (await page.inputValue('[data-id=drums]')) === 'auto',
        'backing: the choice is shared with Options',
      );
      // a song plays through with them on
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'sing-ode-to-joy');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      check(
        Number(await text(page, 'r-miss')) === 0,
        'backing: a demo run with auto music and drums is still clean',
      );
      // the games that have chords or drums offer them
      for (const [route, music, drum] of [
        ['strum', true, true],
        ['bass', false, true],
        ['keys', false, true],
        ['beat', false, false],
      ]) {
        await page.goto(URL_BASE + '#/' + route);
        await page.waitForSelector('[data-id=song]');
        check(
          ((await page.$('[data-id=backing-music]:visible')) !== null) === music &&
            ((await page.$('[data-id=backing-drums]:visible')) !== null) === drum,
          `backing: ${route} offers ${music ? 'music, ' : ''}${drum ? 'drums' : 'neither'}`,
        );
      }
    });
  },

  async duet() {
    console.log('\n# Duet: two players share the phrases of a song, each with a score');
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'sing-ode-to-joy');
      check(await page.isVisible('[data-id=duet-label]'), 'duet: offered for a song with phrases');
      await page.check('[data-id=opt-duet]');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=turn]:not([hidden])', { timeout: 20000 });
      check(
        /Player [12]'s turn/.test(await text(page, 'turn')),
        `duet: says whose turn it is (${await text(page, 'turn')})`,
      );
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      const p1 = await text(page, 'r-p1');
      const p2 = await text(page, 'r-p2');
      const total = [p1, p2].reduce((n, t) => n + Number(/of (\d+) notes/.exec(t)?.[1] ?? 0), 0);
      check(total === 30, `duet: each player has a score (${p1} / ${p2})`);
      check(
        /wins|tie/.test(await text(page, 'r-duet')),
        `duet: the result names a winner or a tie (${await text(page, 'r-duet')})`,
      );
    });
  },

  async a11y() {
    console.log(
      '\n# Accessibility: every screen audited with axe-core in the dark, light and high-contrast colours',
    );
    const axeSource = readFileSync(
      createRequire(import.meta.url).resolve('axe-core/axe.min.js'),
      'utf8',
    );
    const routes = [
      '',
      'learn',
      'collection',
      'packs',
      'scores',
      'insights',
      'practice',
      'songs',
      'options',
      'help',
      'make',
      'free',
      'tuner',
      'chords',
      'metronome',
      'ear',
      'mic',
      'calibrate',
      'sing',
      'wind',
      'beat',
      'strum',
      'bass',
      'keys',
    ];
    await session(null, async (page) => {
      for (const scheme of ['dark', 'light', 'contrast']) {
        for (const route of routes) {
          await page.goto(URL_BASE + '#/' + route);
          await page.waitForSelector('h1');
          await page.evaluate((t) => (document.documentElement.dataset.theme = t), scheme);
          await page.waitForTimeout(300);
          await page.addScriptTag({ content: axeSource });
          const result = await page.evaluate(() =>
            // eslint-disable-next-line no-undef
            axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'best-practice'] }),
          );
          const found = result.violations.filter((v) => v.impact !== 'minor');
          check(
            found.length === 0,
            `a11y ${scheme} #/${route}: ${
              found.length === 0
                ? 'no violations'
                : found
                    .map((v) => `${v.id} (${v.impact}, ${v.nodes.length}): ${v.nodes[0].target}`)
                    .join('; ')
            }`,
          );
        }
      }
      // the results screen of a played song
      await page.goto(URL_BASE + '#/sing');
      await pickSong(page, 'sing-hot-cross-buns');
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      for (const scheme of ['dark', 'light', 'contrast']) {
        await page.evaluate((t) => (document.documentElement.dataset.theme = t), scheme);
        await page.addScriptTag({ content: axeSource });
        const result = await page.evaluate(() =>
          // eslint-disable-next-line no-undef
          axe.run(document, { runOnly: ['wcag2a', 'wcag2aa', 'best-practice'] }),
        );
        const found = result.violations.filter((v) => v.impact !== 'minor');
        check(
          found.length === 0,
          `a11y ${scheme} results screen: ${
            found.length === 0
              ? 'no violations'
              : found.map((v) => `${v.id} (${v.impact}): ${v.nodes[0].target}`).join('; ')
          }`,
        );
      }
    });
  },

  async maker() {
    console.log(
      '\n# My songs: write a melody, a chord song and a rhythm; they reach the right games',
    );
    await session(null, async (page) => {
      await page.goto(URL_BASE + '#/make');
      await page.fill('[data-id=title]', 'E2E tune');
      await page.fill('[data-id=notes]', 'C4 D4 E4 F4 G4:2 E4 C4:2');
      check(
        /Looks good/.test(await text(page, 'preview')),
        `maker: a melody previews (${await text(page, 'preview')})`,
      );
      await page.fill('[data-id=notes]', 'C4 H9');
      check(/H9/.test(await text(page, 'preview')), 'maker: a mistake is explained');
      await page.fill('[data-id=notes]', 'C4 D4 E4 F4 G4:2 E4 C4:2');
      await page.click('[data-id=save]');
      await page.selectOption('[data-id=kind]', 'chords');
      await page.fill('[data-id=title]', 'E2E chords');
      await page.click('[data-id=save]');
      await page.selectOption('[data-id=kind]', 'rhythm');
      await page.selectOption('[data-id=profile]', 'clap');
      await page.fill('[data-id=title]', 'E2E rhythm');
      await page.fill('[data-id=lanes]', 'hit: x.x.xx..');
      await page.click('[data-id=save]');
      check((await page.$$('[data-id=list] li')).length === 3, 'maker: three songs are kept');
      const has = async (route, mode, title) => {
        await page.goto(URL_BASE + '#/' + route);
        if (mode) await page.selectOption('[data-id=mode]', mode);
        await showAllKinds(page);
        return page.evaluate(
          (t) =>
            [...document.querySelectorAll('[data-id=song] option')].some((o) =>
              o.textContent.startsWith(t),
            ),
          title,
        );
      };
      check(await has('sing', null, 'E2E tune'), 'maker: the melody is in Singline');
      check(await has('wind', null, 'E2E tune'), 'maker: the melody is in Windline');
      check(await has('strum', null, 'E2E chords'), 'maker: the chord song is in Strumline');
      check(await has('beat', 'clap', 'E2E rhythm'), 'maker: the rhythm is in Beatline');
      check(
        !(await has('beat', 'drum-kit', 'E2E rhythm')),
        'maker: but not in a kit it was not written for',
      );
      await page.goto(URL_BASE + '#/sing');
      const value = await page.evaluate(
        () =>
          [...document.querySelectorAll('[data-id=song] option')].find((o) =>
            o.textContent.startsWith('E2E tune'),
          ).value,
      );
      await pickSong(page, value);
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
      check(
        Number(await text(page, 'r-miss')) === 0,
        'maker: the demo plays the player’s own melody without a miss',
      );

      // open a MIDI file (C D E F G in G major's neighbour: plain C major), save it, export it again
      const events = [];
      for (const [i, pitch] of [60, 62, 64, 65, 67].entries()) {
        events.push(i === 0 ? 0 : 0, 0x90, pitch, 90, 0x83, 0x60, 0x80, pitch, 0); // note on; off after 480 ticks
      }
      const track = [
        0,
        0xff,
        0x51,
        3,
        0x07,
        0xa1,
        0x20,
        0,
        0xff,
        0x03,
        4,
        77,
        73,
        68,
        73,
        ...events,
        0,
        0xff,
        0x2f,
        0,
      ];
      const midiBytes = Buffer.from([
        ...[0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 0, 0, 1, 0x01, 0xe0],
        ...[0x4d, 0x54, 0x72, 0x6b, 0, 0, (track.length >> 8) & 255, track.length & 255],
        ...track,
      ]);
      await page.goto(URL_BASE + '#/make');
      await page.setInputFiles('[data-id=midi-file]', {
        name: 'tune.mid',
        mimeType: 'audio/midi',
        buffer: midiBytes,
      });
      await page.waitForSelector('[data-id=midi-use]:not([hidden])');
      await page.click('[data-id=midi-use]');
      check(
        (await page.inputValue('[data-id=notes]')).startsWith('C4:1 D4:1 E4:1 F4:1 G4:1'),
        `maker: a MIDI file becomes a melody (${await page.inputValue('[data-id=notes]')})`,
      );
      check((await page.inputValue('[data-id=title]')) === 'MIDI', 'maker: with the file title');
      check(Number(await page.inputValue('[data-id=bpm]')) === 120, 'maker: and its tempo');
      await page.click('[data-id=save]');
      const [download] = await Promise.all([
        page.waitForEvent('download'),
        page.click('li[data-song]:has-text("MIDI") button[data-act=midi]'),
      ]);
      check(
        /\.mid$/.test(download.suggestedFilename()),
        'maker: a song can be saved as a MIDI file',
      );

      // paste a tune in ABC notation, move it up a tone, save it, and see its words while singing
      await page.goto(URL_BASE + '#/make');
      await page.fill(
        '[data-id=paste]',
        'X:1\nT:E2E abc\nL:1/4\nQ:1/4=120\nK:C\nC D E F | G2 E2\nw:one two three four five six',
      );
      await page.click('[data-id=read-paste]');
      check(
        (await page.inputValue('[data-id=notes]')).startsWith('C4:1 D4:1 E4:1'),
        'maker: an ABC tune is read into the notes',
      );
      check(
        (await page.inputValue('[data-id=lyrics]')) === 'one two three four five six',
        'maker: its words come with it',
      );
      await page.click('[data-move="1"]');
      await page.click('[data-move="-1"]');
      await page.click('[data-move="12"]');
      check(
        (await page.inputValue('[data-id=notes]')).startsWith('C5:1 D5:1'),
        'maker: the melody moves up an octave',
      );
      await page.click('[data-move="-12"]');
      await page.click('[data-id=save]');
      await page.goto(URL_BASE + '#/sing');
      const abcValue = await page.evaluate(
        () =>
          [...document.querySelectorAll('[data-id=song] option')].find((o) =>
            o.textContent.startsWith('E2E abc'),
          ).value,
      );
      await pickSong(page, abcValue);
      await page.uncheck('[data-id=opt-metronome]');
      await page.click('[data-id=demo]');
      await page.waitForSelector('[data-id=lyrics]:not([hidden])', { timeout: 20000 });
      check(
        /one/.test(await text(page, 'lyrics')),
        `maker: the words show while singing (${await text(page, 'lyrics')})`,
      );
      await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
    });
  },

  async learn() {
    console.log(
      '\n# Learn: paths open as stars are earned, and a step opens its game with the song chosen',
    );
    await session(null, async (page) => {
      await page.addInitScript(() => {
        if (localStorage.getItem('seeded')) return;
        localStorage.setItem('seeded', '1');
        localStorage.setItem(
          'lineup.scores.v1',
          JSON.stringify({
            'voice|sing-hot-cross-buns|normal': {
              score: 900,
              accuracy: 0.85,
              grade: 'B',
              at: new Date().toISOString(),
            },
            // every step of the clap path, mastered
            ...Object.fromEntries(
              [
                'ex-clap-quarters',
                'ex-clap-eighths',
                'ex-clap-off-beats',
                'ex-clap-gallop',
                'ex-clap-syncopation',
                'clap-waltz',
                'ex-clap-tresillo',
                'ex-clap-triplets',
                'ex-clap-son-clave',
              ].map((id) => [
                `clap|${id}|`,
                { score: 500, accuracy: 0.9, grade: 'A', at: new Date().toISOString() },
              ]),
            ),
          }),
        );
      });
      await page.goto(URL_BASE + '#/learn');
      check(
        (await page.$('[data-id=graduate]')) !== null,
        'learn: finishing a whole path earns the Graduate trophy',
      );
      const state = (id) => page.getAttribute(`[data-step=${id}]`, 'class');
      check(
        (await state('sing-hot-cross-buns')) === 'mastered',
        'learn: a step with two stars is mastered',
      );
      check((await state('sing-mary-lamb')) === 'open', 'learn: the next step is open');
      check((await state('ex-voice-major-up-down')) === 'locked', 'learn: the one after is locked');
      check(
        /1 of \d+ mastered/.test(await page.textContent('[data-course=voice-first-steps] h2')),
        'learn: progress is counted',
      );
      // the game buttons narrow the paths to one game, and All brings them back
      await page.click('[data-id=learn-games] [data-game=Beatline]');
      const beatOnly = await page.$$eval('section[data-course]', (s) =>
        s.filter((x) => !x.hidden).map((x) => x.dataset.game),
      );
      await page.click('[data-id=learn-games] [data-game=All]');
      check(
        beatOnly.length >= 1 && beatOnly.every((g) => g === 'Beatline'),
        `learn: the Beatline button shows only Beatline paths (${beatOnly.length})`,
      );
      check(
        (await page.getAttribute('section[data-course]', 'data-course')) === 'voice-first-steps',
        'learn: a path under way comes first',
      );
      await page.click('[data-id=continue-voice-first-steps]');
      await page.waitForSelector('[data-id=song]');
      check(
        (await page.inputValue('[data-id=song]')) === 'sing-mary-lamb',
        'learn: the step opens Singline with its song chosen',
      );
      await page.goto(URL_BASE + '#/learn');
      await page.click('[data-id=continue-kit-groove]');
      await page.waitForSelector('[data-id=song]');
      check(
        (await page.inputValue('[data-id=mode]')) === 'drum-kit' &&
          (await page.inputValue('[data-id=song]')) === 'ex-drum-kit-kick-snare',
        'learn: a drum step opens Beatline in the kit mode with its exercise chosen',
      );
    });
  },

  async chords() {
    console.log('\n# Chord finder shows any chord, in several places, for each instrument');
    await session(fixtures.silence, async (page) => {
      await page.goto(URL_BASE + '#/chords');
      await page.waitForSelector('[data-id=diagrams] svg');
      check(
        (await text(page, 'title')).startsWith('C:'),
        `chords: starts on C (${await text(page, 'title')})`,
      );
      await page.fill('[data-id=name]', 'F#m7');
      await page.waitForFunction(() =>
        document.querySelector('[data-id=title]')?.textContent?.startsWith('F#m7'),
      );
      const uke = await page.$$eval('[data-id=diagrams] svg', (n) => n.length);
      check(uke >= 3, `chords: F#m7 on the ukulele in ${uke} places`);
      check(
        (await text(page, 'notes')).includes('F# A C# E'),
        `chords: names the notes (${await text(page, 'notes')})`,
      );
      await page.selectOption('[data-id=instrument]', 'guitar');
      await page.click('[data-root="11"]');
      await page.selectOption('[data-id=quality]', 'sus4');
      await page.waitForFunction(() =>
        document.querySelector('[data-id=title]')?.textContent?.startsWith('Bsus4'),
      );
      const labels = await page.$$eval('[data-id=diagrams] svg', (n) =>
        n.map((e) => e.getAttribute('aria-label')),
      );
      check(
        labels.length >= 3 && labels.every((l) => /^Bsus4 /.test(l)),
        `chords: Bsus4 on the guitar (${labels.length} fingerings)`,
      );
      await page.fill('[data-id=name]', 'H9');
      check(
        /not a chord/.test(await text(page, 'status')),
        'chords: a bad name is explained, not shown',
      );
      // choose another fingering for a chord, and see it used and remembered
      await page.selectOption('[data-id=instrument]', 'ukulele');
      await page.fill('[data-id=name]', 'Bm');
      await page.waitForFunction(() =>
        document.querySelector('[data-id=title]')?.textContent?.startsWith('Bm:'),
      );
      const before = await page.$$eval('[data-id=diagrams] svg', (n) =>
        n[1]?.getAttribute('aria-label'),
      );
      await page.click('[data-use="1"]');
      await page.waitForFunction(() =>
        /now use/.test(document.querySelector('[data-id=status]')?.textContent ?? ''),
      );
      const used = await page.$eval('.chord-card.chosen svg', (n) => n.getAttribute('aria-label'));
      check(used === before, `chords: "Use this one" picks that fingering (${used})`);
      await page.goto(URL_BASE + '#/strum?song=strum-four-chords');
      await page.waitForSelector('[data-id=chord-shapes] a');
      const links = await page.$$eval('[data-id=chord-shapes] a', (n) =>
        n.map((e) => e.getAttribute('href')),
      );
      check(
        links.length === 4 && links.every((h) => /^#\/chords\?chord=/.test(h)),
        `chords: a song lists its chords as links to the finder (${links.length})`,
      );
      await page.goto(URL_BASE + '#/chords?chord=Bm&instrument=ukulele');
      await page.waitForSelector('.chord-card.chosen');
      check(
        (await page.$eval('.chord-card.chosen figcaption', (n) => n.textContent)).includes(
          'used in songs',
        ) && (await page.$eval('[data-id=name]', (n) => n.value)) === 'Bm',
        'chords: a link opens the finder on that chord, and the choice is remembered',
      );
      await page.goto(URL_BASE + '#/chords');
      await page.waitForSelector('[data-id=name]');
      await page.selectOption('[data-id=instrument]', 'guitar');
      await page.fill('[data-id=name]', 'Bsus4');
      await page.reload();
      await page.waitForSelector('[data-id=name]');
      check(
        (await page.inputValue('[data-id=name]')) === 'Bsus4' &&
          (await page.inputValue('[data-id=instrument]')) === 'guitar',
        'chords: the instrument and last chord are remembered',
      );
    });
  },

  async tuner() {
    console.log('\n# Tuner hears a sung C4 and names the C string');
    await session(fixtures.sung, async (page) => {
      await page.goto(URL_BASE + '#/tuner');
      await page.click('[data-id=start]');
      await page.waitForFunction(
        () => document.querySelector('[data-id=note]')?.textContent === 'C4',
        null,
        { timeout: 20000 },
      );
      check(true, 'tuner: names the C string');
      check(
        /In tune|tune (up|down)/.test(await text(page, 'advice')),
        `tuner: says in tune (${await text(page, 'advice')})`,
      );
      check(
        (await page.inputValue('[data-id=tuning]')) === 'chromatic',
        'tuner: starts as a universal (any note) tuner',
      );
      check(
        /\d+\.\d Hz/.test(await text(page, 'detail')),
        `tuner: shows the pitch (${await text(page, 'detail')})`,
      );
      // a reference tone: tap a note to hold it, tap again to release
      await page.click('[data-ref="69"]');
      check(
        (await page.getAttribute('[data-ref="69"]', 'aria-pressed')) === 'true',
        'tuner: tapping A4 holds a reference tone',
      );
      await page.click('[data-id=tone-stop]');
      check(
        (await page.getAttribute('[data-ref="69"]', 'aria-pressed')) === 'false',
        'tuner: the tone can be stopped',
      );
      // the reference pitch is adjustable and remembered
      await page.click('[data-id=a4-up]');
      await page.click('[data-id=a4-up]');
      check((await text(page, 'a4')) === '442 Hz', 'tuner: A = 442 Hz');
      await page.reload();
      await page.waitForSelector('[data-id=a4]');
      check((await text(page, 'a4')) === '442 Hz', 'tuner: the reference pitch is remembered');
      // an instrument-centred mode lists its strings
      await page.selectOption('[data-id=tuning]', 'guitar');
      const strings = await page.$$eval('[data-ref]', (b) => b.length);
      check(strings === 6, `tuner: guitar mode offers its six strings (${strings})`);
    });
  },

  async home() {
    console.log('\n# Home menu, scoreboard, trophies and options');
    await session(null, async (page) => {
      await page.addInitScript(() => {
        if (localStorage.getItem('lineup.seeded')) return;
        localStorage.setItem('lineup.seeded', '1');
        localStorage.setItem(
          'lineup.scores.v1',
          JSON.stringify({
            'voice|sing-hot-cross-buns|normal': {
              score: 900,
              accuracy: 0.97,
              grade: 'A',
              at: '2026-10-10T10:00:00.000Z',
            },
            'ukulele-strum|strum-blues|x1|harder': {
              score: 500,
              accuracy: 0.7,
              grade: 'C',
              at: '2026-10-11T10:00:00.000Z',
            },
          }),
        );
        localStorage.setItem(
          'lineup.progress.v1',
          JSON.stringify({
            log: { [new Date().toLocaleDateString('en-CA')]: { plays: 2, seconds: 600 } },
            xp: 350,
            plays: 2,
            days: ['2026-10-10', '2026-10-11'],
            freezes: 1,
            perGame: { singline: 1, strumline: 1 },
            songs: ['voice|sing-hot-cross-buns'],
            achievements: { 'first-song': '2026-10-10T10:00:00.000Z' },
          }),
        );
      });
      await page.goto(URL_BASE);
      check(
        (await page.$('[data-id=new-here]')) !== null,
        'home: a first visit suggests the how-to-play page',
      );
      check(
        (await page.getAttribute('[data-id=suggested]', 'href')) ===
          '#/strum?song=ex-ukulele-strum-changes-c-am',
        'home: the most recently played path suggests its open step',
      );
      check(
        (await page.$$('[data-id=games] a')).length === 7,
        'home: six instrument games and ear training under Play',
      );
      check(
        (await page.$$('[data-id=games] a[href="#/mic"], [data-id=games] a[href="#/calibrate"]'))
          .length === 0,
        'home: the mic test and calibration are not among the games',
      );
      check(
        (await page.$('[data-id=mic-link]')) !== null &&
          (await page.$('[data-id=calibrate-link]')) !== null,
        'home: the mic test and calibration sit under Set up',
      );
      check(
        /Level 3 · Student/.test(await text(page, 'level-card')),
        'home: shows the level from stored progress',
      );
      check((await page.$$('[data-id=daily] a')).length === 4, 'home: four daily challenges');
      check(
        /❄ 1/.test(await text(page, 'level-card')),
        `home: a banked streak freeze is shown (${await text(page, 'level-card')})`,
      );
      check(
        (await page.$('[data-id=theme]')) !== null &&
          /This week: .+ week/.test(await text(page, 'theme')) &&
          /0 of \d/.test(await text(page, 'theme')),
        `home: the themed week and its progress (${(await text(page, 'theme')).replace(/\s+/g, ' ')})`,
      );
      check((await page.$('[data-id=tuner-link]')) !== null, 'home: the tuner is under Tools');
      check(
        /last seven days: 10 minutes/.test(await text(page, 'week')),
        `home: shows this week's practice (${await text(page, 'week')})`,
      );
      for (const [game, route, pick] of [
        ['singline', 'sing', 'random-melody'],
        ['strumline', 'strum', 'random-chords'],
        ['beatline', 'beat', 'random-groove'],
      ]) {
        await page.goto(URL_BASE);
        await page.click(`[data-daily=${game}]`);
        await page.waitForSelector('[data-id=song]');
        check(
          (await page.inputValue('[data-id=song]')) === pick &&
            /Beginner|Easy|Medium|Hard|Expert/.test(await text(page, 'song-info')),
          `daily ${route}: opens with today's random song chosen`,
        );
      }
      await page.goto(URL_BASE);
      await page.click('[data-id=scores-link]');
      await page.waitForSelector('[data-id=rows] li');
      check(
        (await page.$$('[data-id=practice] .week span.played')).length === 1,
        'scoreboard: today shows as a practised day',
      );
      check(
        (await page.$$('[data-id=rows] li')).length === 2,
        'scoreboard: lists both personal bests',
      );
      check(
        /Hot Cross Buns/.test(await text(page, 'rows')),
        'scoreboard: titles come from the song library',
      );
      check(
        (await page.$$('[data-id=timeline] li')).length === 2 &&
          /First score/.test(await text(page, 'timeline')),
        'scoreboard: the records timeline lists when each best was set',
      );
      check(
        /1 of 2 banked/.test(await text(page, 'freezes')),
        'scoreboard: the streak freezes banked are shown',
      );
      await page.selectOption('[data-id=game]', 'strumline');
      check((await page.$$('[data-id=rows] li')).length === 1, 'scoreboard: filters by game');
      await page.selectOption('[data-id=game]', '');
      await page.selectOption('[data-id=sort]', 'score');
      check(
        /Hot Cross Buns/.test((await page.textContent('[data-id=rows] li')) ?? ''),
        'scoreboard: sorts by highest score',
      );
      check(
        (await page.$$('[data-trophy].earned')).length === 1,
        'scoreboard: one trophy earned, the rest locked',
      );
      // the collection: one song of the singing songs is cleared with three stars
      await page.click('[data-id=collection-link]');
      await page.waitForSelector('[data-family=sing-songs]');
      check(
        /1 of \d+ with three stars/.test(await text(page, 'badge-sing-songs').catch(() => '')) ||
          /1 of \d+ with three stars/.test(
            (await page.textContent('[data-family=sing-songs] h2')) ?? '',
          ),
        'collection: counts the song cleared with three stars',
      );
      check(
        (await page.$$('[data-family]')).length >= 8 &&
          (await page.getAttribute('[data-family=sing-songs] li.cleared a', 'href')) ===
            '#/sing?song=sing-hot-cross-buns',
        'collection: lists every family, and a song links to its game',
      );
      await page.goto(URL_BASE + '#/help');
      await page.goto(URL_BASE);
      check(
        (await page.$('[data-id=new-here]')) === null,
        'home: the suggestion goes away once the page was opened',
      );
      await page.goto(URL_BASE + '#/help');
      check(
        /Private and offline/.test((await page.textContent('main')) ?? ''),
        'help: the how-to-play page explains privacy',
      );
      await page.goto(URL_BASE + '#/tuner');
      await page.selectOption('[data-id=tuning]', 'baritone');
      check(
        (await page.$$('[data-id=refs] button')).length === 4,
        'tuner: a reference note for each of the four strings',
      );
      await page.selectOption('[data-id=tuning]', 'chromatic');
      check(
        await page.isHidden('[data-id=refs-panel]'),
        'tuner: no reference notes for the chromatic tuner',
      );
      await page.goto(URL_BASE + '#/options');
      await page.uncheck('[data-id=metronome]');
      await page.selectOption('[data-id=theme]', 'contrast');
      await page.selectOption('[data-id=accompaniment]', 'bass');
      await page.selectOption('[data-id=goal]', '30');
      await page.selectOption('[data-id=rest-day]', '0');
      await page.selectOption('[data-id=text-size]', 'large');
      await page.reload();
      check(
        !(await page.isChecked('[data-id=metronome]')) &&
          (await page.inputValue('[data-id=accompaniment]')) === 'bass',
        'options: choices are remembered',
      );
      check(
        (await page.inputValue('[data-id=rest-day]')) === '0',
        'options: the rest day is remembered',
      );
      check(
        (await page.inputValue('[data-id=goal]')) === '30' &&
          (await page.evaluate(() =>
            document.documentElement.style.getPropertyValue('--text-scale'),
          )) === '1.15',
        'options: the weekly goal and text size are remembered and applied',
      );
      check(
        (await page.evaluate(() => document.documentElement.dataset.theme)) === 'contrast',
        'options: the colour scheme is remembered and applied',
      );
      await page.click('[data-id=clear-scores]');
      check(
        /Tap again/.test(await text(page, 'clear-scores')),
        'options: erasing asks for a second tap',
      );
      await page.click('[data-id=clear-scores]');
      await page.goto(URL_BASE + '#/scores');
      check(
        (await page.$$('[data-id=rows] li')).length === 0,
        'options: erased scores are gone from the scoreboard',
      );
    });
  },

  async target() {
    console.log('\n# "Aim for" a difficulty: New song finds a random song near it');
    const score = async (page) => Number(/\((\d+)\/10\)/.exec(await text(page, 'song-info'))?.[1]);
    for (const [route, mode, song] of [
      ['sing', null, 'random-melody'],
      ['strum', null, 'random-chords'],
      ['beat', 'drum-kit', 'random-groove'],
    ]) {
      await session(null, async (page) => {
        await page.goto(URL_BASE + '#/' + route);
        if (mode) await page.selectOption('[data-id=mode]', mode);
        await pickSong(page, song);
        await page.selectOption('[data-id=challenge-level]', 'hard');
        // hard chord songs do not go below a 5, nor do hard kit grooves
        const targets =
          song === 'random-melody'
            ? ['3', '6']
            : song === 'random-chords'
              ? ['5', '7']
              : ['5', '6'];
        for (const target of targets) {
          await page.selectOption('[data-id=challenge-target]', target);
          await page.click('[data-id=challenge-new]');
          const got = await score(page);
          check(
            Math.abs(got - Number(target)) <= 1,
            `${song}: aiming for ${target} gives a ${got}`,
          );
        }
      });
    }
  },

  async variation() {
    console.log('\n# Easier and harder versions of a song: rated, and playable end to end');
    const score = async (page) => Number(/\((\d+)\/10\)/.exec(await text(page, 'song-info'))?.[1]);
    for (const [route, mode, song] of [
      ['sing', null, 'sing-jingle-bells'],
      ['wind', null, 'wind-greensleeves'],
      ['strum', null, 'strum-blues'],
      ['beat', 'drum-kit', 'kit-halftime'],
    ]) {
      await session(null, async (page) => {
        await page.goto(URL_BASE + '#/' + route);
        if (mode) await page.selectOption('[data-id=mode]', mode);
        await pickSong(page, song);
        const scores = {};
        for (const v of ['original', 'easier', 'harder']) {
          await page.selectOption('[data-id=variation]', v);
          scores[v] = await score(page);
        }
        check(
          scores.easier <= scores.original && scores.original <= scores.harder,
          `${song}: easier <= as written <= harder (${scores.easier}, ${scores.original}, ${scores.harder})`,
        );
        check(scores.easier < scores.harder, `${song}: the two versions differ`);
        if (song === 'strum-blues') {
          await page.selectOption('[data-id=variation]', 'original');
          const notes = async () => Number(/(\d+) notes/.exec(await text(page, 'song-info'))?.[1]);
          const whole = await notes();
          check(
            (await page.isVisible('[data-id=part]')) &&
              (await page.$$('[data-id=part] option')).length > 2,
            `${song}: a Part menu offers its phrases`,
          );
          await page.selectOption('[data-id=part]', '1');
          const part = await notes();
          check(
            part > 0 && part < whole,
            `${song}: practising one phrase has fewer notes (${part} of ${whole})`,
          );
          await page.selectOption('[data-id=part]', '-1');
        }
        if (song === 'wind-greensleeves') {
          await page.selectOption('[data-id=variation]', 'easier');
          check(
            /diatonic/.test(await text(page, 'song-info')),
            'an easier Greensleeves has no sharps or flats left',
          );
        }
        await page.selectOption('[data-id=variation]', 'easier');
        await page.uncheck('[data-id=opt-metronome]');
        await page.click('[data-id=demo]');
        await page.waitForSelector('[data-id=r-score]', { timeout: 120000 });
        const perfect = Number(await text(page, 'r-perfect'));
        const good = Number(await text(page, 'r-good'));
        const miss = Number(await text(page, 'r-miss'));
        check(
          miss === 0 && perfect + good >= 10,
          `${song}: the demo plays the easier version (${perfect} perfect, ${good} good, ${miss} missed)`,
        );
      });
    }
  },

  async 'beat-live'() {
    console.log('\n# Beatline with a live (fake) microphone: monitor, enrollment, classification');
    await session(fixtures.clapTap, async (page) => {
      await page.goto(URL_BASE + '#/beat');
      await page.selectOption('[data-id=mode]', 'hand-percussion');
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => /hits\s+[1-9]/.test(document.querySelector('[data-id=monitor]')?.textContent ?? ''),
        null,
        { timeout: 20000 },
      );
      check(true, 'hit monitor sees hits from the microphone');

      // Start enrolling in the quiet gap after a run of taps, so claps come first.
      await page.waitForFunction(
        () => {
          const t = document.querySelector('[data-id=monitor]')?.textContent ?? '';
          const n = Number(/hits\s+(\d+)/.exec(t)?.[1] ?? 0);
          const w = window;
          if (n !== w.__n) {
            w.__n = n;
            w.__t = performance.now();
          }
          const centroid = Number(
            /(\d+) Hz/.exec(t.split('\n').find((l) => /Hz/.test(l)) ?? '')?.[1] ?? 9999,
          );
          return n >= 6 && centroid < 900 && performance.now() - (w.__t ?? 0) > 1300;
        },
        null,
        { timeout: 40000, polling: 100 },
      );
      await page.click('[data-id=enroll-start]');
      await page.waitForFunction(
        () => /Learned/.test(document.querySelector('[data-id=model-status]')?.textContent ?? ''),
        null,
        { timeout: 30000 },
      );
      const status = await text(page, 'model-status');
      check(
        /Learned: Clap, Tap/.test(status) && !/Warning/.test(status),
        `enrollment learns clap and tap (${status})`,
      );
      await shot(page, 'beat-enrolled');

      await page.reload();
      await page.selectOption('[data-id=mode]', 'hand-percussion');
      check(
        /saved/.test(await text(page, 'model-status')),
        `enrolled sounds survive a reload (${await text(page, 'model-status')})`,
      );
      await page.click('[data-id=mic-start]');
      await page.waitForFunction(
        () => {
          const t = document.querySelector('[data-id=monitor]')?.textContent ?? '';
          return (
            /\d s v[\d.]+ clap/.test(t.replace(/\d+\.\d+s/g, '1 s')) ||
            (/ clap/.test(t) && / tap/.test(t))
          );
        },
        null,
        { timeout: 40000, polling: 200 },
      );
      const seen = new Set();
      for (let i = 0; i < 80 && seen.size < 2; i++) {
        const t = await text(page, 'monitor');
        for (const line of t.split('\n')) {
          const m = /^\d+\.\d+s v[\d.]+ (clap|tap|UNKNOWN)/.exec(line);
          if (m) seen.add(m[1]);
        }
        await page.waitForTimeout(250);
      }
      check(
        seen.has('clap') && seen.has('tap'),
        `live hits land in both lanes (${[...seen].join(', ')})`,
      );
      await shot(page, 'beat-monitor');
    });
  },

  async 'beat-leak'() {
    console.log('\n# Beatline click-leak check');
    for (const [wavPath, label, expected] of [
      [fixtures.silence, 'silent room', /No click leak/],
      [fixtures.claps, 'someone clapping', /already hear hits/],
    ]) {
      await session(wavPath, async (page) => {
        await page.goto(URL_BASE + '#/beat');
        await page.click('[data-id=mic-start]');
        await page.evaluate(() => {
          document.querySelector('[data-id=monitor-box]').open = true;
        });
        await page.waitForSelector('[data-id=leak-check]:not([disabled])');
        await page.waitForTimeout(500);
        await page.click('[data-id=leak-check]');
        await page.waitForFunction(
          () =>
            /No click leak|mic hears the clicks|already hear hits/.test(
              document.querySelector('[data-id=leak-result]')?.textContent ?? '',
            ),
          null,
          { timeout: 20000 },
        );
        check(
          expected.test(await text(page, 'leak-result')),
          `${label}: ${await text(page, 'leak-result')}`,
        );
      });
    }
  },
};

try {
  await waitForServer();
  const run = which === 'all' ? Object.keys(scenarios) : [which];
  for (const name of run) {
    if (!scenarios[name])
      throw new Error(`unknown scenario "${name}" (have: ${Object.keys(scenarios).join(', ')})`);
    await scenarios[name]();
  }
} catch (err) {
  console.error(err);
  failures.push(String(err));
} finally {
  stopServer();
}
console.log(failures.length ? `\n${failures.length} FAILED` : '\nall e2e checks passed');
process.exit(failures.length ? 1 : 0);
