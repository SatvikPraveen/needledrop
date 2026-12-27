# Security policy

Needledrop runs a small server on your own machine and starts `yt-dlp` and
`ffmpeg` for you. Its promises are that only pages you mean to use can drive
that server, that a link can never become anything but a link, and that no
audio or link is sent anywhere except to the site the link names.

## What to report

- A way for a web site other than the Needledrop page to make the local server
  do something or to read its responses: getting past the `Host` or `Origin`
  check, a CORS grant to an origin that was not configured, DNS rebinding.
- A link, file name or other input that reaches `yt-dlp` or `ffmpeg` as an
  option or a command, or that makes the server read or write a file outside
  its data directory.
- Script injection: a title, uploader name, file name or error message that
  reaches the page as markup.
- Any request from the page to anywhere but the Needledrop server, or a
  weakened Content-Security-Policy, in the local page or the hosted one.
- The server listening on anything but the loopback address.

A link that fails to load, a file that fails to decode, or an export that
reports a wrong length is an ordinary bug. Please open a normal issue for
those. Problems in `yt-dlp` or `ffmpeg` themselves belong to those projects.

## How to report

Use GitHub's private vulnerability reporting:
**Security** tab, then **Report a vulnerability**. Please include the
operating system, the browser and its version, the versions the page's footer
shows for ffmpeg and yt-dlp, and the steps that reproduce the problem.

You can expect an acknowledgement within a week.

## Supported versions

Only the current `main` branch and the page deployed from it at
https://satvikpraveen.github.io/needledrop/ receive fixes.

## If you run your own copy

The server grants cross-origin access to the origin in `package.json`'s
`homepage`. In a copy of this project that origin is the author's, not yours.
Start the server with `NEEDLEDROP_PAGE_ORIGIN=none`, or set it to the origin of
your own deployment.
