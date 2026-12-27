## What and why

<!-- What does this change, and why is it needed? -->

## Checklist

- [ ] A cut is still a read of frames from the decoded file: no seeking in a compressed file, no resampling of the source
- [ ] Anything an export changes (length, sample rate, channels, sample values) is measured after encoding and reported
- [ ] The server still listens on 127.0.0.1 only; the Host and Origin checks are intact; CORS is granted by exact origin, never a wildcard
- [ ] No new network access from the page, no remote asset, no weakened Content-Security-Policy
- [ ] Programs are started without a shell, and a link reaches yt-dlp only after `--`
- [ ] No new runtime dependency
- [ ] Full suite passes locally with ffmpeg 9 or later: `npm run typecheck`, `npm test`, `npm run test:e2e`
- [ ] `CHANGELOG.md` updated if users will notice the change
- [ ] If the CI job was renamed, the `main-branch-protection` ruleset names the new job
