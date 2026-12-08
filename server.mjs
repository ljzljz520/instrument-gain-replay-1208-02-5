import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const port = Number(process.env.PORT ?? 4173);
const host = process.env.HOST ?? '127.0.0.1';

const mimeTypes = new Map([
  ['.html', 'text/html; charset=utf-8'],
  ['.js', 'text/javascript; charset=utf-8'],
  ['.mjs', 'text/javascript; charset=utf-8'],
  ['.css', 'text/css; charset=utf-8'],
  ['.json', 'application/json; charset=utf-8'],
  ['.svg', 'image/svg+xml'],
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.ico', 'image/x-icon'],
]);

const allowedDirectories = [
  resolve(root, 'web'),
  resolve(root, 'src'),
  resolve(root, 'fixtures'),
];

function resolveStaticPath(pathname) {
  if (pathname === '/' || pathname === '/index.html') {
    return resolve(root, 'web', 'index.html');
  }
  const prefix = ['/web/', '/src/', '/fixtures/'].find((item) => pathname.startsWith(item));
  if (!prefix) return null;
  const candidate = resolve(root, `.${pathname}`);
  const allowed = allowedDirectories.some((directory) =>
    candidate === directory || candidate.startsWith(directory + sep));
  return allowed ? candidate : null;
}

const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url ?? '/', `http://${request.headers.host ?? 'localhost'}`);
    if (url.pathname === '/favicon.ico') {
      response.writeHead(204);
      response.end();
      return;
    }
    const filePath = resolveStaticPath(decodeURIComponent(url.pathname));
    if (!filePath || !existsSync(filePath) || !filePath.startsWith(resolve(root))) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end('Not found');
      return;
    }
    const extension = filePath.slice(filePath.lastIndexOf('.'));
    const contentType = mimeTypes.get(extension) ?? 'application/octet-stream';
    const content = await readFile(filePath);
    response.writeHead(200, {
      'content-type': contentType,
      'cache-control': 'no-store',
    });
    response.end(content);
  } catch (error) {
    response.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    response.end(`Server error: ${error.message}`);
  }
});

server.listen(port, host, () => {
  console.log(`Gain replay window: http://${host}:${port}/`);
  console.log('Fixtures: /fixtures/staircases.json');
});

function shutdown() {
  server.close(() => process.exit(0));
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
