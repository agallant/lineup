# Architecture

Lineup is a set of rhythm games played with a real instrument. Everything runs
in the browser: no backend.

## Packages

| Package           | Depends on           | DOM? | Purpose                                                                                                                                     |
| ----------------- | -------------------- | ---- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `@lineup/core`    | none                 | no   | Notes/tuning math, `InputEvent`, chart format + loader, instrument profiles, `SongClock`, calibration math, judges, scoring, built-in songs |
| `@lineup/input`   | core, pitchy         | yes* | Pitch tracker, onset detector, `InputAnalyzer`, onset-to-pitch attacher, AudioWorklet, mic capture                                          |
| `@lineup/render`  | none                 | yes  | Canvas helpers, scope/meter drawing. Later: lane/pitch/percussion renderers                                                                 |
| `@lineup/testkit` | none                 | no   | Deterministic synthetic signals: sine, pluck, Karplus-Strong, ukulele strums/notes, room noise                                              |
| `@lineup/sim`     | core, input, testkit | yes† | Headless end-to-end harness: performs a chart as audio, runs the real pipeline, returns judgments and score                                 |
| `@lineup/web`     | core, input, render  | yes  | The PWA: router, screens, styles, manifest, service worker                                                                                  |

\* `@lineup/input` is DOM-free except `@lineup/input/mic` (getUserMedia,
AudioContext, worklet loading). Node tests import only the DOM-free surface.
† test tooling only; it needs the DOM _types_ because it imports `@lineup/input`.

Workspace packages are consumed as TypeScript source (`exports` points at
`src/`), so there is no per-package build step. Vite and Vitest resolve them
through the npm workspace symlinks.

## Data flow

```
mic ──getUserMedia(EC/NS/AGC off)──▶ MediaStreamSource
                                        │
                     AudioWorkletNode ◀─┤            AnalyserNode (waveform display only)
                     InputAnalyzer      │
                      ├─ OnsetDetector  │
                      └─ PitchTracker   ▼
                           postMessage { input: InputEvent | frame: AnalysisFrame }
                                        │
                  (pitch-matched modes) OnsetPitchAttacher: waits ~140 ms after an onset,
                                        attaches the median pitch, keeps the onset time
                                        │
                  SongClock.toSongTime  ▼   (AudioContext time -> song time)
                                     Judge.feed(input)           game loop, each frame:
                                        │                        judge.advance(clock.now())
                                        ▼                                │
                                   Judgments ──▶ Scoreboard ◀────────────┘
```

All times are seconds. Detectors stamp events on the `AudioContext` clock
(uncorrected for latency). The app converts to **song time** with `SongClock`
(0 = first beat after the count-in; negative during the count-in). Judges work
in song time and subtract the calibrated latency offset themselves.

## Core concepts

- **Chart** (`chart.ts`, `chart.v1.schema.json`): instrument-agnostic
  `{t, duration, lane?, pitch?, expected?}` notes + metadata. Pitched notes
  store _concert_ MIDI pitch; percussion stores lane ids. Loader returns
  `{ok, value, warnings}` or `{ok: false, errors}` with phone-readable messages.
  Bumping the format means bumping `CHART_VERSION` and adding a migration.
- **Instrument profile** (`profile.ts`, `profiles/*.json`): everything that makes
  an instrument different - input kind, renderer, range, transposition, tuning,
  lanes, detector settings, judgment settings. Validated at load.
- **Chords** (`chords.ts`): ukulele fingerings -> the MIDI notes a chord sounds on the profile's
  tuning, plus `chartChords` / `chordShapesFor` to get just the chords a song uses.
- **Wind instruments** (`wind-instruments.ts`): a list of diatonic instruments (a generic one in C whose key is the
  semitone setting, `inKey`, then whistles and recorders, then the pentatonic flutes: Native American flutes and shakuhachi, under a `group`), each a family, a tonic and a range. A whistle's tonic is its lowest note; a pentatonic flute's lowest note is 3 below its tonic (`instrumentRoot`; the tonic is the major scale holding its minor pentatonic, so every song names its tonic the same way). `registerShift` places a song in a flute's lowest fitting register. A fingering may carry a `name` (a shakuhachi's Ro, Tsu, Re) and no holes. Fingerings are tables by SEMITONE
  above the tonic per family (chromatic notes included: half-holes, written `2`, and
  cross-fingerings), so one chart serves every key of whistle; `shiftForInstrument` uses the chart's
  `meta.tonic` to move a song into the instrument's key, `fingeringFor` / `windScale` give the holes,
  and `checkFit` names notes out of range or with no fingering. `bestOctaveShift` finds the octave that
  suits an instrument's range, and `withOctaveForgiving` (profile.ts) turns on octave-free judging: the
  Windline screen uses both when its Octave option is "any octave" (the default). The app draws them in
  `game/fingering-view.ts` (chart rows, and the now/next strip while playing).
- **Judge** (`judge/`): a pure state machine behind one interface
  (`feed`, `advance`, `finish`, `judgments`, `judgmentFor`). `DiscreteJudge` does
  onset timing (+ lane/pitch match). `ContinuousJudge` (voice, winds) takes `PitchFrame`s
  and scores each note by the **fraction of its sustain within N cents** of the
  target, after a late-entry check. It folds octaves (octave-forgiving), takes a
  _median_ over a short window so vibrato and stray frames don't count against
  you, ignores frames under the clarity/level gates, and exposes `peek()` for
  live "am I on pitch right now" feedback.
  `applyDifficulty(config, 'easy' | 'normal' | 'strict')` loosens the tolerance,
  timing windows and coverage thresholds on top of the profile's numbers (it never
  tightens one); the app stores the player's choice in settings, and simulations use
  the profile's own ("strict") numbers.
- **Voice** (`profiles/voice.json`): McLeod pitch tracker with a 2048-sample window
  and 256-sample hop, 70-1100 Hz, clarity gate 0.55, `foldIntoRange` (one octave
  only: hiss must not become a pitch), octave-forgiving continuous judging.
  `detectBleed` checks whether the speaker leaks into the mic (headphones check);
  `detectClickBleed` does the same for percussion with clicks and onsets.
- **Percussion** (Beatline): `PercussionAnalyzer` (in `InputAnalyzer` when the profile's input is
  `percussion`) runs `PercussionOnsetDetector` - 128-sample RMS frames against a delayed peak-hold
  envelope (600 dB/s release, so a sound's own tail never re-triggers) and a slow noise-floor
  estimate, one-to-two-frame confirmation, refined to the first sample past half the frame peak -
  and then `extractFeatures` over the 2048 samples after the attack: spectral centroid, low/mid/high
  band fractions (<400 Hz, 400-2500 Hz, >2500 Hz), decay time (-12 dB), zero-crossing rate, flatness.
  All are level-independent, so soft and loud versions of a sound classify alike. No pitch tracker
  runs. The onset is delivered ~43 ms after it happened (the feature window); the attack time is exact.
- **Strums and chords** (Strumline): `OnsetWindowAnalyzer` is the shared plumbing for analyzers that
  describe each onset by a window of audio (ring buffer, a pending queue, level frames, windows cut
  at the next onset); `PercussionAnalyzer` and `StrumAnalyzer` are thin users of it. `StrumAnalyzer`
  uses the energy-rise `OnsetDetector`, skips 30 ms so all four strings have sounded, then hands 8192
  samples to `ChordRecognizer`: a pitch-class profile (compressed FFT power folded to 12 bins) scored
  by cosine against a template per candidate chord (each string's fundamental plus its first six
  partials), choosing among the SONG's chords only. The event keeps the onset time and gains `chord`
  and `chordScore`; no chord is reported under 0.7 similarity or when two fit within 0.015. The
  event arrives ~0.2 s after the strum (the judge waits `settle` 0.4 s for it). `DiscreteJudge`
  rejects a note whose expected chord differs from the event's chord (`wrong-chord`); an event with
  no chord still counts for timing unless `match.chordStrict` is set.
- **Timbre classification** (`timbre.ts`, `enrollment.ts`, `classify-event.ts`): nearest centroid on
  standardized features, with an "unknown" rejection radius per class (a cough or door slam is no
  note) and `MIN_SEPARATION` to warn when two enrolled sounds are too alike. `EnrollmentSession`
  collects N hits per class and rejects double triggers, too-quiet hits and outliers.
  `TimbreModelStore` persists the model per profile in localStorage behind try/catch. A
  single-class profile (`clap`) is a pure any-hit mode with no classification. Judges with
  `match.laneStrict` (hand-percussion, drum-kit) refuse hits with no lane (unknown sounds).
- **Calibration** (`calibration.ts`): `estimateOffset` finds the latency offset
  from clicks and responses; `CalibrationStore` persists it over an injected
  key-value store (no DOM in core).

## App layer (`apps/web`)

- `app/game/` holds the DOM-free game logic, each unit-tested: `SinglineGame` (analyzer
  messages -> judge input + pitch trail + render state + debug info), `backing`
  (count-in/metronome/guide-tone plan, scheduled on the audio clock), `calibration-run`,
  `mic-advice`, `session-log` (the copy-to-clipboard report). Screens (`app/screens/`) are thin DOM
  wrappers around these. `screens/pitch.ts` is the shared pitch game screen: `sing.ts` (voice) and
  `wind.ts` (whistle, recorder) are just a config object each, so a new pitched
  instrument is a profile, songs, a synthetic performer and ~15 lines.
- `scores.ts` (`ScoreStore`): best score per profile + song + variant in localStorage, capped,
  corrupt-tolerant. `game/song-info.ts`: the artist / bpm / length / notes line under a song picker.
- **Offline:** `public/sw.js` is network-first with a cache fallback; after registering, `main.ts`
  tells it which files the page used (resource timing, plus the worklet URL from `@lineup/input/mic`
  and the manifest and icons) and it caches them, so the first visit is enough. The `offline` e2e
  scenario goes offline and reloads.
- **Input adapters** (`@lineup/input` `InputAdapter`): the game only needs a clock, a message
  callback and `close()`. `MicSession` (getUserMedia) and `SyntheticSession` (a rendered
  performance played into the same worklet) implement it; desktop MIDI/pad input can too.
- **Renderers** (`@lineup/render` `Renderer`): `draw(g, size, view)` where `view` = clock time,
  notes, per-note status, profile, and (pitched modes) trail/live feedback. `createRenderer`
  picks one from the profile; `pitch-highway` (voice, winds), `percussion-lanes` (Beatline: per-lane
  colours, judged-note rings, hit flashes, grey bar for rejected sounds) and `lane-highway`
  (Strumline: `StringLanesRenderer`, one line per string from the profile's tuning, highest on top;
  each note writes the fret to hold on every string it uses, from the chart's `expected.frets` or
  else the fingering of its chord, a bar joining a strum's strings, and the chord and stroke
  direction above) exist.
- `screens/hit.ts` is the shared hit-based game screen (mic, hit monitor, click-leak check, optional
  enrollment, play, results, demo). `beat.ts` (Beatline) and `strum.ts` (Strumline) are a config
  object each; Strumline adds the chord-checking option (the analyzer is built with the song's
  chords and the mic reopened when the song or the option changes) and a practice speed
  (`rescaleChart`).
- `BeatlineGame` / `HitMonitor` (`app/game/beatline-game.ts`): analyzer messages -> classified hits
  -> judge input + flashes + the debug text. `enroll-messages.ts` words each enrollment outcome.
- `npm run e2e` drives the built app in headless Chromium (demo player, calibration with a fake
  clapping mic, live-mic Singline, Windline demo, speaker-leak check; Beatline: demo players in both lane modes,
  live fake-mic enrollment + classification + persistence, click-leak check).

## Testing strategy

1. **Unit tests**, table-driven where there are many cases.
2. **Characterization tests** (`packages/input/src/characterization.*`): golden
   values for the ukulele pipeline. Re-record only on purpose:
   `UPDATE_GOLDEN=1 npx vitest run characterization`, and call it out in the PR.
3. **Simulation tests** (`packages/sim`): a synthetic player performs a chart
   (configurable latency, jitter, skipped/wrong notes, noise); the real
   analyzer -> clock -> judge -> scoreboard chain judges it. This proves the
   software, not the instrument: it cannot vouch for real strings, real
   microphones or Safari quirks.

## Generated practice material

`packages/core/src/generate/` builds charts from small descriptions instead of hand-written JSON:

- `random.ts`: a seeded generator (`createRng`), so anything generated can be named by a number and
  replayed; `hashSeed`, `pick`, `pickWeighted`, `chance`.
- `theory.ts`: the scales and modes (`SCALES`) and `degreeToMidi`. Each scale knows the major scale
  that holds the same notes (`rootFromParent`), so a diatonic instrument can play it in its own key
  through the chart's `meta.tonic`.
- `exercises.ts`: practice patterns as sequences of scale degrees (`EXERCISE_KINDS`: up and down,
  thirds, patterns, arpeggios, long tones, interval ladder) and a plan of which scales get which.
  `exerciseCharts(profileId)` returns ready charts for voice and wind.
- `melody.ts`: `generateMelody(profile, {seed, scale, level})`. Four phrases of eight beats in a form
  such as AABA (a repeat is the same phrase, with its ending changed); each phrase is a rhythm from
  the level's table and a walk over the scale that moves mostly by step, steps back after a leap,
  starts every bar on a chord tone and stays in range. Phrase ends are held (dominant, second
  degree, then home) and the last note is the tonic held for a bar. `melodyId`/`parseMelodyId`
  name a melody as `gen-<profile>-<scale>-<level>-<seed>`, which `getSong` can build, so scores
  and session logs treat it like any song.

`generate/flute.ts` (`generateFluteSong`: four eight-beat phrases with a breath, in the minor or major pentatonic; ids `gen-flute-<scale>-<level>-<seed>`) and the `flute-*` songs in `songs/library.ts` serve the pentatonic flutes (song category `flute`, listed first for them and hidden from other instruments). The Windline drone is `planDrone` in `game/backing.ts`.

`generate/` also holds `chordsong.ts` (`generateChordSong`: sixteen bars in phrases such as AaBC, each phrase
walked from a weighted grammar of chord movement (`NEXT`) in a key where every chord has a ukulele fingering,
a strum pattern per song with a second for the contrast phrase and a variation every four bars, the last stroke
before a chord change left out, and a closing downstroke; the count-in is one bar, three clicks for a waltz), `groove.ts`
(`generateGroove` for drum kit, claps and taps, and a single clap: a beat chosen from the seed, a variation, a fill
every four bars, one sound at a time; tests require hundreds of seeds to give distinct songs at every level) and `rudiments.ts` (rhythm exercises). Melodies and exercises
also exist for the ukulele, plucked on single strings (`pluckNotes`); ids are `gen-chords-<level>-<seed>`
and `gen-groove-<profile>-<level>-<seed>`, and `getSong` builds them.

`difficulty.ts` (`rateChart`) rates any chart from its notes: a 1 to 10 score (five bands), its kind
(melody, picked, chords, rhythm) and, for melodies, diatonic or chromatic (`isDiatonic`). The web
app shows it in the song menus (easiest first) and the song info.

`generate/variations.ts` (`varyChart`) makes a plainer or busier version of any chart: melodies merge
quick notes and snap sharps/flats to the key (easier) or gain passing notes and turns (harder); chord
songs drop sevenths and off-beat strokes or gain up-strokes; rhythms keep the beat or gain hits between
beats; tempo moves a little. A seeded generator makes it repeatable; the screens seed it from the
song id.

`songs/notation.ts` has small text notations for writing songs by hand (`melodyChart`:
`E4 D4:2 r:1`; `strumChart`: chords per bar and one bar of `D . D U` strokes; `pickedMelodyChart`:
a melody plucked on single ukulele strings; `grooveChart`: one line per lane, `x` for a hit, one
sound at a time). `songs/library.ts` is the library written in them: tunes placed for the voice and
(an octave up) for winds, ukulele chord songs and picking, and clap, hand and drum-kit rhythms. Adding
a song is a few lines there; `library.sim.test.ts` plays every one through the real chain.

`songs/index.ts` registers the exercises next to the hand-written songs; `songsFor` reports each
entry's `category` (`song` or `exercise`), and the web app's `song-menu.ts` groups the menu by it.
Because the charts are generated, tests check them as properties (in range, in key, in order,
playable through the real analyzer) rather than note by note.

## Progress, backups and backing (web app)

Everything the app remembers is in `localStorage` under `lineup.*` keys, each with its own small,
tolerant store class (corrupt or blocked storage means "start empty", never a crash):
`settings.ts`, `scores.ts` (best per song and way of playing, with its last few earlier bests and
when it was last played), `progress.ts` (XP, levels, day streaks with freezes and a rest day, the
themed week, trophies; pure rules plus a store; `themes.ts` has the weekly themes as predicates over a
finished song), `collection.ts` (the song families, three-star counts and medals) with
`milestones.ts` (the trophies decided by everything played, granted after each result) and the calibration store in core. `backup.ts` exports
and restores all `lineup.*` keys as one JSON file. `scoreboard.ts` turns stored score keys
(`profile|song|variant`) back into rows by looking songs up in the library. `user-songs.ts` keeps the songs a player writes as source text and compiles them with the same notation functions as the library (so they are rated, varied and scored like any song); `game/reward.ts` builds
the results-screen reward from a finished song. `game/accompaniment.ts` plans bass and chord backing
as data (`BackingEvent`s in song time, harmonising a melody a bar at a time), merged with the click
and guide tone by `planAllBacking` and scheduled by `playBacking`.

Bassline is a profile (`profiles/bass.json`, four string lanes and a low-note detector) plus `songs/bass.ts` (the library and exercises, with the string and fret for each note) and the Beatline/Strumline hit screen in its `plucked` mode (pitch and timing always judged by the same attacher that serves Strumline's pitch check). Keyline has no microphone: `midi-input.ts` turns Web MIDI messages (or the on-screen and computer keys) into pitched hits for `KeylineGame` (`game/keyline-game.ts`, the same discrete judge, pitch matched exactly), drawn by the piano-roll renderer; `songs/keys.ts` holds the pieces. Smaller pieces added since: `ladder.ts` (tempo ladders, cleared rungs per song), `lyrics.ts` (words
under the notes), `free-play.ts` (metronome clicks and recording helpers for the free play screen),
and in core `songs/interchange.ts` (move a melody to another key, read ABC notation), the pluck
helpers in `songs/notation.ts` (`isPluckChart`, `withPluckPitches`, which let `BeatlineGame` judge
plucked ukulele notes by pitch with the same onset-then-pitch attacher the simulation uses) and the
duet helpers in `generate/practice.ts` (`duetPlayers`, `duetTally`, `duetWinner`).

## Adding things

- **An instrument profile:** add `profiles/<id>.json`, register it in
  `profiles/index.ts`, add a built-in song in `songs/` if it has one, add a
  `Performer` in `packages/sim/src/performers.ts`, and a `*.sim.test.ts` that
  plays the song and asserts the score.
- **A melody level or form:** edit the `LEVELS` table in `generate/melody.ts` (tempo, rhythms,
  move weights, largest leap, forms); the property tests in `melody.test.ts` run over every
  scale and level and fail if the result stops sounding like a tune.
- **An exercise:** add a kind to `EXERCISE_KINDS` (a function from the scale's length to degrees)
  and list it under a scale in the plan in `generate/exercises.ts`; it appears in the menus.
- **A trophy:** add an entry to `ACHIEVEMENTS` in `progress.ts` (a pure test of the progress and the
  play just finished) and a case in `progress.test.ts`.
- **A test signal:** add it to `@lineup/testkit`; keep it deterministic (seeded).
- **Behaviour you must not change by accident:** `packages/input/src/characterization.*`.

(Renderers and the continuous judge are documented here as they land.)

## Practice: loops, pause and insights

- `core/generate/loop.ts` is the whole of the loop's logic, free of time and DOM: `sliceBars` cuts the bars,
  `LoopCoach` decides the speed of the next pass, `sectionResults` splits a finished song into phrases.
  `loop-controls.ts` is the set-up panel and `loop-run.ts` the label and results. A game screen plays a pass as
  an ordinary short song and, instead of showing results, asks the coach and starts the next pass on the same
  audio context.
- `play-guard.ts` pauses by suspending the `AudioContext`. Everything (song clock, scheduled clicks and music,
  worklet) runs on that clock, so nothing needs to be rescheduled or kept in step.
- `skills.ts` (`lineup.skills.v1`) keeps weekly tallies per chord, chord change, note and percussion lane from
  the judge's verdicts, twelve weeks at most, and the last twelve runs of each song. The auto-play demo and a
  song nobody played are not counted.
- A change drill is a generated song: its id (`drill-C~G7`) names the chords, so `getSong` can rebuild it and
  scores work as for any song.

## Song path and guided practice

- `suggest.ts` picks the next song (difficulty against the player's level, chords not yet known, how close a
  past play came); `known-chords.ts` works out the chords known from cleared songs, `skills.ts` and the ones
  ticked by hand (`lineup.chords-known.v1`), and which songs they open.
- `practice-session.ts` plans a session as a list of items with a number of goes each. Pure: everything it needs
  is passed in, so the tests plan sessions for every instrument.
- `practice-run.ts` (`lineup.run.v1`) is the setlist or session under way. `run-bar.ts` shows it above the router
  and hears about finished plays through `playListeners` in `progress.ts`, so game screens know nothing of it.
- `shelf.ts` (`lineup.shelf.v1`) keeps the shelf and the setlists.

## Chord tools

- `core/chord-key.ts` moves chords by semitones and scores how hard a song's shapes are on an instrument from
  their fingerings. `easierShapes` tries every capo position; the same shapes without the capo are the song in a
  lower key, so one search answers both.
- `capo.ts` (`lineup.capo.v1`) keeps the choice per song. The chart holds the **shapes**; with a capo on, the
  chord recogniser and the backing are raised by its fret (`capoLift` in `screens/hit.ts`).
- `core/songs/chord-sheet.ts` reads chord sheets. The words of each bar
  come back beside it, and a chord song keeps them as one part per bar.
- `midi-import.ts` picks the likeliest tune of a MIDI file and turns it into a song, for one file or many.
- `apps/web/pack-songs.ts` is a build step: the generated table of well-known songs is written into the bundle as
  text by column, which compresses better than objects. The source stays readable and the build fails if the
  table would come back different.
