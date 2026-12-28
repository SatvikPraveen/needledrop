# Needledrop

Cut a sample out of a song, exact to one audio sample, and mix samples on a timeline.

[![Deploy](https://github.com/SatvikPraveen/needledrop/actions/workflows/pages.yml/badge.svg)](https://github.com/SatvikPraveen/needledrop/actions/workflows/pages.yml)
[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)

Paste a YouTube link (or any link yt-dlp can read, or drop a file), mark a range such as
3:10.000 to 3:30.000, and export exactly that range. Or add several ranges, from one source or
many, to a mix: place them to the frame, overlap and crossfade them, and export the result. A personal tool.

Interface: **https://satvikpraveen.github.io/needledrop/** (it needs the Needledrop server
running on your own machine; see [The hosted page](#the-hosted-page)).

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/editor-dark.png" />
    <img src="docs/screenshots/editor-light.png" alt="Needledrop with a ten-minute source loaded, the range 3:10.000 to 3:30.000 selected on the waveform, and an exported MP3 whose length was checked by decoding it again" width="720" />
  </picture>
</p>

## Run it

```sh
git clone https://github.com/SatvikPraveen/needledrop.git
cd needledrop
npm install
npm start
```

`npm start` builds the page, starts the local server and opens **http://127.0.0.1:4317** in your
browser. Ctrl+C in the terminal stops it. While it runs, that address is the app, and so is the
hosted page.

Needs Node 22.18 or later, and on the machine: `ffmpeg` 9 or later (with `ffprobe`) and, for links, `yt-dlp`.
Separating stems is optional and needs `demucs` as well (see [Stems](#stems)).

```sh
brew install ffmpeg yt-dlp
```

The ffmpeg version matters. The accuracy tests pass with ffmpeg 9.1. With ffmpeg 8.0.1 they fail:
it leaves the encoder's padding on the end of AAC and WebM audio (a few milliseconds of extra
frames; starts are unaffected). Needledrop says so on its page when it finds an older ffmpeg.

`yt-dlp` has to keep up with the sites it reads. If a link that used to load stops loading,
`brew upgrade yt-dlp` is the first thing to try.

## The hosted page

https://satvikpraveen.github.io/needledrop/ is the same interface, published by GitHub Pages. It
is the interface only. A page in a browser cannot fetch audio from YouTube, and GitHub Pages runs
no programs, so the page calls the Needledrop server on your own machine at
`http://127.0.0.1:4317`. With the server running it works exactly like the local address; without
it, it says how to start the server and connects by itself once the server is up. No audio and no
link ever passes through GitHub.

- Chrome may ask once whether the page may connect to apps on this device. Allow it.
- Safari does not let a web page reach a local server. Use Chrome or Firefox there, or the local address.
- The server must be on its default port, 4317.
- `node scripts/check-hosted.mjs` opens the published page in Chrome and reports whether it reached
  the server on this machine.

For this to work the server grants cross-origin access to exactly one origin, the one in
`package.json`'s `homepage` (`https://satvikpraveen.github.io`), which means any page on that
origin may use the server while it runs. If you run a copy of this project, that origin is mine,
not yours: start the server with `NEEDLEDROP_PAGE_ORIGIN=none` (no hosted page may use it), or
set it to the origin of your own deployment.

## Use it

1. **Load.** Paste a link and press Load, or choose or drop an audio or video file. Loaded sources
   stay on disk (see the list under the link box) so they open again at once; delete them there.
2. **Find the place.** Click the waveform to put the playhead there and press Space. The strip
   above the waveform is the whole source; click it to move the view.
3. **Mark the range.** Type the Start and End (`3:10`, `3:10.250`, `190.25`, `250ms`, `3m10s`),
   or drag across the waveform, or press I and O at the playhead. Drag an edge to adjust it.
4. **Refine.** The buttons under each time move it by 1, 10 or 100 ms. "Zoom here" shows the edge
   sample by sample. "First second" and "Last second" play just the ends of the range.
   "Zero crossing" moves an edge to the nearest point where the wave crosses zero, which avoids a click.
5. **Export.** Pick a format and press Export sample. The result shows what was checked; Download saves the file.

| Key | Does |
| --- | --- |
| Space | play or stop from the playhead |
| Enter | play the selection |
| I / O | set the start / end at the playhead |
| ← / → | move the playhead 1 s (Shift: 100 ms, Alt: 1 ms) |
| + / − | zoom in / out |
| ↑ / ↓ in a time box | change it by 1 ms (Shift: 10 ms, Alt: 100 ms) |
| Shift-click the wave | move the nearer edge there |
| Pinch or Ctrl-scroll | zoom at the pointer; scroll sideways to pan |

## Saved ranges and saved mixes

- **Ranges.** Name the selected range and press "Save range". It is kept with the source as two
  frame numbers, so "Select" brings back exactly those frames, and "Add to mix" puts them on the
  timeline without selecting them first. Up to 200 per source.
- **Mixes.** "Save mix as" keeps the mix under a name; saving again under the same name replaces
  it. "Load" makes a saved mix the one being worked on (the mix that was there is one Undo away)
  and leaves out, and counts, the clips whose source has been deleted. Up to 100.

Both live in the server's data folder on your machine, like everything else.

## Stems

"Separate into stems" splits the open source into vocals, drums, bass and other (or vocals and
everything else) and loads each as a source of its own, to cut, mix, slow down or mute like any
other.

- **It is optional, and it stays on your machine.** The work is done by
  [Demucs](https://github.com/adefossez/demucs) (MIT licence), a neural network that Needledrop
  starts as a program, on the processor; no graphics card and no service is involved. Needledrop
  does not bundle it. Install it once with `uv tool install demucs --with numpy --with soundfile`
  (about 650 MB with PyTorch) and restart Needledrop; the first separation downloads the model
  (tens of MB) from its publisher, which is the only time Demucs uses the network. Without it everything else works and the page says what is
  missing.
- **A stem is an estimate, not samples of the source.** The model works at 44,100 Hz stereo. A
  source in that form is given to it sample for sample, so frame n of a stem is frame n of the
  source; any other source is converted first, and the page says so. Stems are stored as 32-bit
  float, never rescaled or clipped, with exactly as many frames as the model was given.
- **How well they add back up is measured.** After each separation the page reports the level of
  (sum of the stems − what the model was given). For a 10.6 minute film soundtrack it was 26 dB
  below the signal.
- **Time.** About a fifth of the source's length on an Apple M-series processor (10.6 minutes in
  119 s). One separation runs at a time, sources up to 15 minutes, and it can be cancelled.
- A stem keeps the source's beat grid.

## Tempo and beats

"Detect tempo" estimates the tempo of the selected range and draws a beat grid on the waveform:
a line per beat, heavier where a bar starts. With "Snap to beats" a dragged edge takes the frame
of a beat it comes near (hold Alt to place it freely); "Nearest beat" moves an edge there, and
"1, 2, 4, 8 bars" set the length of the selection from its start.

The grid is an aid, and an estimate: it assumes one steady tempo. The estimate comes from where
notes and drum hits begin (an onset envelope every 5 ms), the beat length that envelope repeats
at, and a refinement against the whole range. On click tracks and synthetic drum patterns it
finds the tempo within 0.02 BPM and the beats within 6 ms. It can be an octave out (72 found as
144), or find a related pulse (165 as 110): "Tempo ×2" and "÷2" fix the first, and the tempo can
always be typed. Which beat starts a bar is not detected: "Bar starts at selection start" sets it.
Music without a regular pulse gets "no steady beat" rather than a number. The grid is kept with
the source.

## Mix

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/screenshots/mix-dark.png" />
    <img src="docs/screenshots/mix-light.png" alt="The Mix panel: three clips on a timeline, each overlapping the one before it by a two-second crossfade, the list of clips with their start times, gains and fades, and an exported MP3 with its checked length and measured level" width="720" />
  </picture>
</p>

1. **Add clips.** With a range selected, press "Add selection to mix". The clip goes to the end of
   the mix. Do it again with another range, or open another source and add from that.
2. **Place them.** Drag a block along the timeline (it takes the exact frame of a neighbouring
   edge, the playhead or the start when dropped within a few pixels; hold Alt to stop that), or type
   "Starts at" in the list; ↑ and ↓ in that box move it by 1 ms (Shift: 10 ms, Alt: 100 ms).
   "After previous" starts a clip on the frame where the one before it ends.
3. **Blend them.** Each clip has a gain in dB, a fade in and a fade out. "Crossfade with previous"
   overlaps a clip with the one before it by the crossfade length and sets the two fades to match.
4. **Shape them.** "Pan" moves a clip left (−100) or right (100); "Reverse" plays it backwards.
   "Split at playhead" cuts a clip in two where the playhead is (click the ruler above the clips to
   place it). "Match clip loudness" changes the gain of the other clips so that each is as loud as
   the picked one. "Speed" and "Pitch" change how fast and how high a clip plays; "Sync to mix
   tempo" sets the speed for you. Undo and Redo (Ctrl/⌘+Z, Ctrl/⌘+Shift+Z) step through the changes of this visit.
5. **Listen.** "Play mix" plays the mix as the server renders it, which is what an export will hold.
6. **Export.** Same formats as a single sample, and the same check of the written file.

What the mix is, exactly: each output sample is the sum, computed in double precision, of
*source sample × clip gain × fade × pan × mix gain* over the clips that cover that frame, rounded once
to a 32-bit float. So a mix of one clip at 0 dB without fades is the cut itself, bit for bit, and
two clips that do not overlap are those frames one after the other. Fades are raised-cosine; two
equal fades crossing keep the level steady.

- **Level.** Clips that overlap add up, and the sum can pass full scale. The render measures its
  highest sample and counts the samples above full scale. "Avoid clipping" (on by default) lowers
  the whole mix, only when needed and only as far as −0.1 dBFS, and the result says by how much.
  With it off, a 32-bit float WAV keeps such samples; any other format clips them, with a warning.
- **Loudness.** Every rendered mix and every exported sample reports its integrated loudness in
  LUFS, as ffmpeg's EBU R128 meter measures it (to 0.1; audio shorter than 0.4 s has none). A
  "Loudness target" (−14 is common for streaming, −16 for podcasts, −23 for broadcast) is reached
  with one gain for the whole of it, never a compressor, and what came out is measured again. For a
  sample the gain stops where the highest sample would pass −0.1 dBFS; for a mix "Avoid clipping"
  takes back what would not fit. Either way the result says what happened.
- **Pan.** A balance: the side the sound moves towards stays exactly as it is and the other falls
  in a straight line to silence, so pan 0 changes nothing and panning never raises the level. A
  panned clip makes the mix stereo.
- **Reverse and split.** A reversed clip holds the same samples from last to first. The two halves
  of a split clip hold the same frames as before (for a resampled clip each half is resampled on
  its own, and the page says so).
- **Sample rates.** The mix has the sample rate of one of its sources (your choice when they
  differ). Clips at that rate are used as they are. A clip at another rate is resampled by ffmpeg
  and takes the nearest whole number of frames to its duration; the result card lists each one.
- **Channels.** Mono and stereo sources mix; a mono clip in a stereo mix goes to both sides.
  Sources with more than two channels are not taken.
- A mix holds up to 64 clips and one hour. It is saved by the server as you change it, so it is
  there when the page is opened again. Deleting a source removes its clips from the mix.
- **Speed and pitch.** A clip can play at 50 to 200% of its speed with its pitch kept, and be
  shifted by up to 12 semitones with its length kept. Its length in the mix is exact (the nearest
  frame to its duration divided by the speed); its samples are new. The speed is changed by
  time-stretching in the server (WSOLA: 40 ms pieces, overlapped, each placed where the sound
  continues best), which keeps every sound within about 12 ms of where the speed puts it at
  speeds near 1. Pitch is shifted by resampling, as a tape played faster would, and the stretch
  puts the speed back. Sharp attacks can soften or double at speeds far from 100%.
- **Tempo.** Give the mix a tempo and its timeline shows beat lines from its start; a dragged
  clip takes the frame of a beat it comes near. "Sync to mix tempo" changes a clip's speed to
  *mix tempo ÷ source tempo* and moves it so that its beats fall on the mix's. It needs a beat
  grid on the clip's source (see below).

## How accurate it is, and why

**The cut is exact to one sample.** A source is decoded once, by ffmpeg, to raw 32-bit float
samples at its own sample rate (`pcm.f32`); nothing is resampled. A position is a *frame* index
(one frame is one sample per channel), an integer. Frame *n* of a source with *C* channels starts
at byte *n × C × 4* of that file, so cutting frames [start, end) is one read at a byte offset. No
decoder seeks, so nothing can land a packet early or late, which is how cuts made directly on
MP3, AAC or Opus files go wrong by tens of milliseconds.

**A typed time is rounded to the nearest sample.** Times are parsed from their digits into whole
microseconds (there is no floating-point parse of "190.25") and rounded to the nearest frame. The
error is at most half a sample period: 11.3 µs at 44.1 kHz, 10.4 µs at 48 kHz. That is about
a hundred times finer than a millisecond. The page shows the frame numbers and the exact length
under the time boxes, e.g. `Frames 9,120,000 to 10,080,000 … 960,000 frames = 20.000000 s`.

**The source's timeline is kept.** MP3, AAC and Opus encoders prepend a few milliseconds of padding
that players skip. ffmpeg skips it too, and the tests check the result against the original
audio by cross-correlation: zero frames of offset for MP3, AAC in M4A, Opus in WebM and in Ogg,
and FLAC, and the same length as the original in every case. A soundtrack that starts later than
its video is padded with silence so that times match what a player shows.

**Every export is decoded again.** After encoding, the file is decoded and compared with the
samples that went in. The result card says which of these it found:

- *all N frames are identical to the cut*: WAV and FLAC at a depth that holds the source
  (16-bit for a 16-bit source, 24-bit or float for anything else that is integer PCM);
- *N frames, the exact length*, plus the largest change in sample values, when a lossless format
  was asked to reduce the depth (for example 16-bit from a 24-bit source);
- *N frames, the exact length*, plus a signal-to-noise ratio, for MP3, M4A and Opus. Their length
  is exact (the files carry the encoder delay and padding, and players that honour it play exactly
  N frames); their sample values are not, because the formats are lossy;
- a warning with the size of the difference, if the length is not what was asked for.

Limits worth knowing:

- From a lossy source (YouTube audio is Opus or AAC), a WAV or FLAC export preserves the decoded
  sound exactly. It cannot restore what the original encoding removed.
- Opus files are always 48 kHz. A 44.1 kHz source is resampled, and the check compares lengths at 48 kHz.
- MP3 accepts sample rates up to 48 kHz; a 96 kHz source is resampled to 48 kHz for MP3 only.
- MP3 and AAC hold stereo. A surround source exported to them is mixed down by the encoder, and the result says so.
- Samples are held as 32-bit floats, which carry 24-bit integer audio exactly. A 32-bit integer or
  64-bit float source is reduced to float precision.
- "Play" (the whole-source transport) uses the browser's audio element and is as precise as the
  browser's clock. "Play selection", "First second" and "Last second" play the selected samples
  themselves through Web Audio and start and stop on the exact frames.
- Sources longer than 120 minutes are not loaded (`NEEDLEDROP_MAX_MINUTES` changes that).
  Ten minutes of stereo at 48 kHz take about 230 MB on disk while the source is kept.

## Links

A link is handed to `yt-dlp`, which runs on this machine and fetches the best audio the site
offers, mono or stereo for preference. That covers YouTube and the other sites yt-dlp supports,
and direct links to audio or video files.

For a link you can open only when signed in, open "The link needs my login" and pick your browser:
yt-dlp then reads that browser's cookies for the site (macOS may ask for permission). Streams
protected by DRM cannot be loaded. Live streams are not loaded.

## What talks to what

- The page talks only to `127.0.0.1:4317`. Its Content-Security-Policy (`default-src 'none'`,
  `connect-src` limited to that server) makes the browser refuse anything else, in the local page
  and in the hosted one. No analytics, no remote fonts or scripts.
- The server listens on 127.0.0.1 only. It refuses requests whose `Host` is not its own address
  (DNS rebinding) and changes whose `Origin` is not its own page or the hosted page (other web
  sites posting to a local port). It grants CORS to the hosted page's origin by exact match and to
  no other.
- Only `yt-dlp` contacts the outside, and only the site of the link you gave it.
- Programs are started without a shell; a link is passed after `--`, so it is never read as an option.
- Decoded audio is kept in `~/Library/Caches/needledrop` (`NEEDLEDROP_DATA` changes that) until
  you delete it in the page. The saved mix (`mix.json`) and the 20 newest exported mixes are kept there too. Nothing else is written outside the project folder.

## Layout

```
shared/     time, sample, mix and beat-grid arithmetic, API types (used by server and page)
server/     the local server: store.ts (fetch, probe, decode), pcm.ts (frames, peaks, WAV view),
            export.ts (cut, encode, verify), mix.ts (sum clips, resample, keep the mix),
            loudness.ts (the EBU R128 meter), tempo.ts (tempo estimate), stretch.ts (time-stretch),
            stems.ts (runs Demucs, loads its stems as sources),
            http.ts (routes and guards), main.ts (entry)
src/        the page: ui/app.ts, ui/waveform.ts, ui/mix.ts, ui/timeline.ts, player.ts,
            mixplayer.ts, api.ts
tests/      unit/ (pure functions), integration/ (real ffmpeg and yt-dlp), e2e/ (Chrome)
```

No runtime dependencies. The server is TypeScript run directly by Node (type stripping); the
page is built by Vite into `dist/`.

## Tests

```sh
npm test            # unit + integration (runs ffmpeg and yt-dlp; no outside network)
npm run test:e2e    # the page in your installed Chrome, against the real server
```

The integration tests use a signal whose every sample encodes its own frame index, so "the right
frames" is a comparison with a formula, not with another decode. They cover: cuts at arbitrary
times, a single frame, the first and the last frame; every format and quality; 16-bit and 24-bit
sources bit for bit; fades; the timeline of lossy sources; a late-starting soundtrack; the WAV
view at odd byte ranges; the waveform index against the samples; loading through yt-dlp from a
local test server; and the Host, Origin and input checks.

For the mix they check the sum itself: one clip against the cut bit for bit, clips landing on their
frame, overlaps against the same arithmetic done in the test, mono into stereo, a 48 kHz impulse
keeping its place to the frame in a 44.1 kHz mix, the level measurements, and every refusal.

The browser tests also build the GitHub Pages copy, serve it from a second origin under
`/needledrop/`, and run the whole flow across origins, including the state where the server is
not running yet.

GitHub Actions runs the same suites on one Linux runner with ffmpeg 9.1, yt-dlp and Playwright's
Chromium: for every pull request (`ci.yml`), and for every push to `main` before the page is
deployed (`pages.yml`). `main` accepts changes only through a pull request whose CI job has passed.

## Development

```sh
npm run dev         # API server on 4317 + Vite dev server with hot reload on http://localhost:5173
npm run typecheck
npm run build:pages # the GitHub Pages copy, into dist-pages/
```

## Contributing and security

See [CONTRIBUTING.md](CONTRIBUTING.md) for the rules every change keeps and what to run before a pull
request, and [SECURITY.md](SECURITY.md) for what counts as a security issue here and how to report one
privately.

## Use

For personal use with audio you have the right to use. Downloading from a site is subject to
that site's terms, and a sample of a commercial recording is still that recording's copyright.
The licence below covers Needledrop's code, not the audio you put through it.

## Licence

Needledrop is released under the [Apache License 2.0](LICENSE); see [NOTICE](NOTICE) for the
copyright line. It bundles no third-party software. `ffmpeg`, `ffprobe` and `yt-dlp` are separate
programs that you install yourself, each under its own licence.

---

If this was useful, a star helps others find it.
