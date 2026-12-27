# Needledrop — project rules

Cuts a sample out of a song, exact to one audio sample. Runs on the user's own machine.

## Non-negotiables
- Private project for personal use. The repository stays private; nothing is deployed or published.
- A position is a frame index (an integer). Times exist only where the user types or reads them.
  Never cut by seeking in a compressed file; cut by reading frames from the decoded file.
- Every export is decoded again and compared with what was encoded. Report what was measured, not what is expected.
- The server listens on 127.0.0.1 only and keeps the Host and Origin checks in `server/http.ts`.
- No analytics, no telemetry, no remote assets. The page talks only to its own server; only yt-dlp contacts the site of a link.
- Programs are started without a shell, and a link is passed to yt-dlp after `--`.
- No runtime dependencies in `package.json`. ffmpeg, ffprobe and yt-dlp are found on the machine.
- Vite + TypeScript + vanilla DOM. No UI framework. Server code must run under Node's type stripping (erasable syntax only).
- Tests must pass before any commit: `npm test` and `npm run test:e2e`.
- GitHub Actions runs the tests on a Linux runner only (`.github/workflows/ci.yml`). Minutes on a private
  repository come out of the monthly allowance: no macOS or Windows runners, no scheduled runs, no matrix.

## Wording
Say "exact to one sample" for the cut. For a typed time say it is rounded to the nearest sample
(at most half a sample period away). Do not call a lossy export "exact": its length is exact, its values are not.
