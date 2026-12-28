# Changes

## 0.6.0 — 2026-12-28

Stems.

- "Separate into stems": vocals, drums, bass and other (or vocals and the rest) of a source, each loaded as a
  source. Done by Demucs on this machine's processor when it is installed; optional, not bundled.
- Stems of a 44,100 Hz stereo source line up with it frame for frame; other sources are converted first and the
  page says so. How far the stems are from adding back up is measured and shown.
- A separation can be cancelled, and is picked up again by a page that is reloaded while it runs.

## 0.5.0 — 2026-12-28

A library.

- Saved ranges: name a range of a source, select its exact frames again later, or add it to the mix directly.
- Saved mixes: keep the working mix under a name, load it back (the mix it replaces is one Undo away), delete it.
  Loading leaves out the clips of sources that are gone, and says how many.

## 0.4.0 — 2026-12-28

Tempo.

- "Detect tempo" estimates the tempo of a range and keeps a beat grid with the source: tempo, where a bar starts,
  beats per bar. The waveform draws it; edges snap to it; the selection can be sized in bars. The estimator is
  written here (onset envelope, autocorrelation, folding), reports a confidence, and answers "no steady beat"
  rather than guess. ×2 and ÷2 correct an octave error.
- Per clip in a mix: speed (50 to 200%, pitch kept) and pitch (±12 semitones, length kept). The time-stretch is
  WSOLA in the server: ffmpeg's `atempo` was measured and moved clicks 12 to 20 ms, even at a ratio of 1.
- The mix has a tempo: beat lines on its timeline, clips snap to them, and "Sync to mix tempo" sets a clip's
  speed and position from its source's grid.

## 0.3.0 — 2026-12-28

Shaping a mix, and loudness.

- Per clip: pan (a balance that leaves the nearer side untouched and never raises the level) and reverse (the
  same samples, last to first). A panned clip makes the mix stereo.
- "Split at playhead" cuts a clip in two; the halves hold the same frames as before.
- Undo and Redo for the mix, by button and by Ctrl/⌘+Z and Ctrl/⌘+Shift+Z, for the changes of one visit.
- Every exported sample and every rendered mix reports its integrated loudness in LUFS (ffmpeg's EBU R128 meter).
- A loudness target for a sample export and for the mix: one gain for the whole of it, measured again afterwards.
  The gain of a sample stops at −0.1 dBFS; in a mix "Avoid clipping" takes back what would not fit.
- "Match clip loudness" sets the gain of the other clips so that each is as loud as the picked one.
- Fixed: two requests for the same source arriving together each opened its decoded files, and one pair was never closed.

## 0.2.0 — 2026-12-27

Mixing.

- "Add selection to mix" puts the selected frames on a mix timeline; clips can come from any loaded source.
- Clips are placed by frame: dragged on the timeline (taking the exact frame of a nearby edge, the playhead or
  the start), typed as a time, nudged on the millisecond grid, or started where the clip before them ends.
- Per clip: gain in dB, raised-cosine fade in and fade out. "Crossfade with previous" overlaps two clips and sets
  the matching fades.
- The mix is computed by the server, sample by sample (double-precision sum, rounded once to float), so a mix of
  one unchanged clip is the cut itself, bit for bit. ffmpeg is used only to resample a clip whose source has
  another sample rate than the mix, and that is reported per clip.
- The render measures its highest sample and the samples above full scale. "Avoid clipping" lowers the whole mix
  to −0.1 dBFS only when needed and reports the gain; without it, a clipped export carries a warning.
- "Play mix" plays the rendered samples. Export uses the same formats and the same decode-again check as a cut.
- The mix is saved by the server (one mix, up to 64 clips and one hour); deleting a source removes its clips.
- Not included: tempo or pitch change, sources with more than two channels.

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
