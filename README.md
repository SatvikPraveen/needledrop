# Needledrop

Cut a sample out of a song, exact to one audio sample.

[![Deploy](https://github.com/SatvikPraveen/needledrop/actions/workflows/pages.yml/badge.svg)](https://github.com/SatvikPraveen/needledrop/actions/workflows/pages.yml)
[![Licence: Apache-2.0](https://img.shields.io/badge/licence-Apache--2.0-blue)](LICENSE)

Paste a YouTube link (or any link yt-dlp can read, or drop a file), mark a range such as
3:10.000 to 3:30.000, and export exactly that range. A personal tool.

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
  you delete it in the page. Nothing else is written outside the project folder.

## Layout

```
shared/     time and sample arithmetic, API types (used by server and page)
server/     the local server: store.ts (fetch, probe, decode), pcm.ts (frames, peaks, WAV view),
            export.ts (cut, encode, verify), http.ts (routes and guards), main.ts (entry)
src/        the page: ui/app.ts, ui/waveform.ts, player.ts, api.ts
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
