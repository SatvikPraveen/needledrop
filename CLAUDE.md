# Needledrop — project rules

Cuts a sample out of a song, exact to one audio sample. The work runs on the user's own machine;
the interface is also published on GitHub Pages (https://satvikpraveen.github.io/needledrop/), where it
calls the server on the visitor's machine.

## Non-negotiables
- Public repository (made public by the owner on 2026-12-26, to have GitHub Pages). Nothing personal goes in it.
- Only the interface is deployed. Audio never passes through GitHub: fetching, decoding and cutting stay in the local server.
- A position is a frame index (an integer). Times exist only where the user types or reads them.
  Never cut by seeking in a compressed file; cut by reading frames from the decoded file.
- Every export is decoded again and compared with what was encoded. Report what was measured, not what is expected.
- The server listens on 127.0.0.1 only and keeps the Host and Origin checks in `server/http.ts`. CORS is granted
  by exact match to the hosted page's origin (package.json `homepage`) and to nothing else. Never a wildcard.
- No analytics, no telemetry, no remote assets. The page talks only to the Needledrop server; only yt-dlp contacts the site of a link.
- Programs are started without a shell, and a link is passed to yt-dlp after `--`.
- No runtime dependencies in `package.json`. ffmpeg, ffprobe and yt-dlp are found on the machine.
- Vite + TypeScript + vanilla DOM. No UI framework. Server code must run under Node's type stripping (erasable syntax only).
- Tests must pass before any commit: `npm test` and `npm run test:e2e`.
- GitHub Actions: `ci.yml` (tests, one Linux job) and `pages.yml` (tests, then deploy). Keep it to Linux runners
  and no scheduled runs. Merge by fast-forward so every commit keeps the owner's author address.

## Wording
Say "exact to one sample" for the cut. For a typed time say it is rounded to the nearest sample
(at most half a sample period away). Do not call a lossy export "exact": its length is exact, its values are not.
