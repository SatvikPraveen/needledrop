// Serves a folder under a path prefix, the way GitHub Pages serves a project site.
// Used by the browser tests for the hosted copy of the page.
// Usage: node scripts/serve-static.mjs <dir> <port> <prefix>
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';

const [dir, port, prefix = '/'] = process.argv.slice(2);
const root = path.resolve(dir);
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' };

http
  .createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    if (!url.pathname.startsWith(prefix)) {
      res.writeHead(404).end();
      return;
    }
    const rel = url.pathname.slice(prefix.length) || 'index.html';
    const file = path.join(root, rel);
    try {
      if (!file.startsWith(root + path.sep)) throw new Error('outside');
      const data = await readFile(file);
      res.writeHead(200, { 'content-type': types[path.extname(file)] ?? 'application/octet-stream' }).end(data);
    } catch {
      res.writeHead(404).end();
    }
  })
  .listen(Number(port), '127.0.0.1');
