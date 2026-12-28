# Needledrop — project rules

Cuts a sample out of a song, exact to one audio sample, and mixes such samples on a timeline. The work runs on the user's own machine;
the interface is also published on GitHub Pages (https://satvikpraveen.github.io/needledrop/), where it
calls the server on the visitor's machine.

## Non-negotiables
- Public repository (made public by the owner on 2026-12-26, to have GitHub Pages). Nothing personal goes in it.
- Only the interface is deployed. Audio never passes through GitHub: fetching, decoding and cutting stay in the local server.
- A position is a frame index (an integer). Times exist only where the user types or reads them.
  Never cut by seeking in a compressed file; cut by reading frames from the decoded file.
- A mix is summed in `server/mix.ts`, frame by frame, not by an ffmpeg filter graph: each sample is the
  double-precision sum of source sample x clip gain x fade x mix gain, rounded once to float. A mix of one clip
  at 0 dB without fades must stay bit-identical to the cut. ffmpeg only resamples clips at another rate, and
  what it produced is reported. The page never mixes: it plays what the server rendered.
- Speed 1 and pitch 0 take the unchanged path. A changed clip is resampled by ffmpeg (other rate, or pitch
  read at a shifted whole-number rate) and time-stretched by `server/stretch.ts`, never by ffmpeg's `atempo`
  (measured: it moves audio 12 to 20 ms and drops its tail). Its length must be exactly `clipFrames`, and the
  page and the report say that its samples are no longer the source's.
- A beat grid (`shared/beats.ts`) is an aid and an estimate (`server/tempo.ts`): say so wherever it is shown.
  Each beat is rounded to a frame from the anchor, never accumulated.
- A saved range is two frame numbers and a name in the source's `meta.json`; a saved mix is a mix document in
  `saved-mixes/`. Both are validated like anything else the page sends, and written by rename.
- Stems (`server/stems.ts`) come from the `demucs` program, found on the machine like yt-dlp and never bundled
  or required; it runs on the processor (`-d cpu`), one job at a time. A stem is called an estimate wherever it
  is shown. Stems are float, never rescaled (`--clip-mode none`), exactly as long as what the model was given,
  and their sum is compared with it by measurement. Tests use `tests/tools/fake-demucs.mjs`;
  `NEEDLEDROP_REAL_DEMUCS=1` also runs the real one.
- Level is measured, never assumed: peak and samples above full scale come from the rendered mix.
- Loudness is what ffmpeg's EBU R128 meter reports (`server/loudness.ts`), null when there is nothing to measure.
  A loudness target is one gain for the whole sample or mix, never dynamics processing, and the result is
  measured again after the gain. Pan 0, no reverse, 0 dB and no target must leave samples bit-identical.
- Every export is decoded again and compared with what was encoded. Report what was measured, not what is expected.
- The server listens on 127.0.0.1 only and keeps the Host and Origin checks in `server/http.ts`. CORS is granted
  by exact match to the hosted page's origin (package.json `homepage`) and to nothing else. Never a wildcard.
- No analytics, no telemetry, no remote assets. The page talks only to the Needledrop server; only yt-dlp contacts the site of a link
  (and Demucs, when installed, downloads its model once).
- Programs are started without a shell, and a link is passed to yt-dlp after `--`.
- Apache-2.0 (LICENSE, NOTICE). Nothing third-party is bundled; if that ever changes, its licence text and a
  notice come with it in the same pull request.
- No runtime dependencies in `package.json`. ffmpeg, ffprobe and yt-dlp are found on the machine.
- Vite + TypeScript + vanilla DOM. No UI framework. Server code must run under Node's type stripping (erasable syntax only).
- Tests must pass before any commit: `npm test` and `npm run test:e2e`.
- GitHub Actions: `ci.yml` (tests, one Linux job) and `pages.yml` (tests, then deploy). Keep it to Linux runners
  and no scheduled runs.
- `main` is protected by the ruleset `main-branch-protection`, the same rules as airgap: no deletion, no force
  push, changes arrive through a pull request with every review thread resolved, and the CI job
  "typecheck, unit, integration (ffmpeg + yt-dlp), e2e (chromium)" must pass on a branch that is up to date
  with `main`. Nobody bypasses it. If that job is renamed in `ci.yml`, change the ruleset in the same pull request.
- Repository settings match airgap and stay on: Dependabot alerts and security updates, secret scanning with push
  protection, private vulnerability reporting; default workflow token is read-only.
- Dependabot opens grouped monthly pull requests. Re-commit their content under the owner's address before it
  reaches `main`, as in airgap, so every commit on `main` has the owner as author and committer.
- Commit often, in small steps, with a message that says what changed and why.

## Wording
Say "exact to one sample" for the cut. For a typed time say it is rounded to the nearest sample
(at most half a sample period away). Do not call a lossy export "exact": its length is exact, its values are not.
