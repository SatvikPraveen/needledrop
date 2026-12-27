# Contributing to Needledrop

Issues and pull requests are welcome.

## Non-negotiables

These hold for every change. A pull request that breaks one is not merged.

- **A position is a frame.** Times exist only where a person types or reads
  them. A cut is a read of frames from the decoded file, never a seek in a
  compressed one, and a source is never resampled.
- **Exports are measured, not assumed.** Every export is decoded again and
  compared with what was encoded. The page reports what was found.
- **The server is for its own page.** It listens on 127.0.0.1 only, keeps the
  `Host` and `Origin` checks, and grants CORS to configured origins by exact
  match, never to a wildcard.
- **The page talks only to the Needledrop server.** No analytics, telemetry,
  remote fonts or scripts. Only `yt-dlp` contacts the site of a link.
- **No shell.** Programs are started with an argument list, and a link is
  passed to `yt-dlp` after `--`.
- **No runtime dependencies.** `ffmpeg`, `ffprobe` and `yt-dlp` are found on
  the machine. Vite, TypeScript and the plain DOM; no UI framework. Server
  code runs under Node's type stripping, so erasable syntax only.
- **Accurate wording.** The cut is exact to one sample. A typed time is
  rounded to the nearest sample. A lossy export has an exact length, not
  exact values.

## Setting up

Node 22.18 or newer, ffmpeg 9 or newer, yt-dlp.

```sh
brew install ffmpeg yt-dlp
npm install
npm run dev
```

## Before opening a pull request

Run the full suite. All of it must pass.

```sh
npm run typecheck
npm test            # unit + integration: runs ffmpeg and yt-dlp, no outside network
npm run test:e2e    # the local page and the hosted build, in your installed Chrome
```

The integration tests need ffmpeg 9 or later: with ffmpeg 8.0.1 five of them
fail, because that version leaves encoder padding on the end of AAC and WebM
audio. If a test that measures audio fails, the measurement is the finding:
do not loosen the expectation to make it pass.

`main` is protected. A change reaches it through a pull request whose CI job
has passed on a branch that is up to date with `main`.

## Commits

One concern per commit, with a message that says what changed and why.
Update `CHANGELOG.md` for anything a user would notice.

## Licence

This repository has no licence file yet, so the code is published without a
grant of rights to reuse it. By opening a pull request you agree that your
contribution may be included in the project and distributed with it under
whatever licence the project adopts.
