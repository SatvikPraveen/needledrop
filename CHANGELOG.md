# Changes

## 0.1.0 — 2026-12-26

First version.

- Load a source from a link (through yt-dlp, mono or stereo audio preferred), or from a local audio or video file.
- Decode once to 32-bit float samples at the source's own sample rate; cut by frame index.
- Waveform with an overview, zoom down to single samples, drag to select, draggable edges, vertical magnification.
- Start, End and Length as typed times; nudges of 1, 10 and 100 ms on the millisecond grid; snap an edge to a zero crossing.
- Exact playback of the selection with a gapless loop; first-second and last-second audition.
- Export as WAV (16-bit, 24-bit, 32-bit float), FLAC (16, 24), MP3, M4A (AAC) or Opus, with optional raised-cosine fades.
- Every export is decoded again: frame count, and a sample-by-sample comparison with the cut.
- Loaded sources are kept on disk and can be reopened or deleted.
- GitHub Actions workflow: typecheck, unit, integration and browser tests on one Linux runner, with ffmpeg 9.1.
- A note on the page when ffmpeg is older than 9: CI showed ffmpeg 8.0.1 leaves encoder padding on the end of AAC and WebM audio.
- The interface is published on GitHub Pages. It calls the server on the visitor's own machine, waits for it when it is
  not running, and is the only other origin the server grants access to.
- Licence: Apache-2.0.
- Repository: protected `main`, CODEOWNERS, pull request template, Dependabot, security policy, contributing notes.
- Playlist and manifest files are refused with a reason before any tool opens them; a malformed page path is a 404.
- Local server on 127.0.0.1 with Host and Origin checks and a strict Content-Security-Policy.
