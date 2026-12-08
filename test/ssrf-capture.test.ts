import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { RenderError, Screenshotter, type WebsiteLookup } from '../src/render.js';
import { testDir } from './helpers.js';

// SSRF-Integration: ohne die Test-Ausnahme, gegen lokale Fixture-Server.
// Der Fake-Lookup lässt .invalid-Hostnamen öffentlich wirken; Chromium erreicht die
// Fixtures über Host-Resolver-Regeln.
delete process.env.ALLOW_PRIVATE_WEBSITES;

const PUBLIC_HOST = 'ssrf-public.invalid';
const PRIVATE_HOST = 'ssrf-private.invalid';
process.env.CHROMIUM_HOST_RESOLVER_RULES = `MAP ${PUBLIC_HOST} 127.0.0.1, MAP ${PRIVATE_HOST} 127.0.0.1`;

const lookup: WebsiteLookup = async hostname => {
  if (hostname === PUBLIC_HOST) return [{ address: '93.184.216.34', family: 4 }];
  if (hostname === PRIVATE_HOST) return [{ address: '10.0.0.5', family: 4 }];
  throw new Error(`unexpected lookup: ${hostname}`);
};

const FIXTURE = '<!doctype html><html><head><meta charset="utf-8"><title>SSRF fixture</title><style>html,body{margin:0;background:#fff}</style></head>'
  + '<body><div style="width:600px;height:400px;background:#123456"><h1 style="color:#fff">Fixture</h1></div>'
  + '<div style="height:2000px"></div><footer>Ende</footer></body></html>';

function page(inner: string): string {
  return '<!doctype html><html><head><meta charset="utf-8"><title>SSRF fixture</title><style>html,body{margin:0;background:#fff}</style></head>'
    + `<body><div style="width:600px;height:400px;background:#123456"><h1 style="color:#fff">Fixture</h1></div>${inner}<div style="height:2000px"></div><footer>Ende</footer></body></html>`;
}

async function listen(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  let hits = 0, upgrades = 0;
  const server = createServer((request, response) => { hits++; handler(request, response); });
  server.on('upgrade', (_request, socket) => { upgrades++; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as { port: number }).port, hits: () => hits, upgrades: () => upgrades,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

const dir = testDir('ssrf-capture');
let shared: Screenshotter | undefined;
function screenshots(): Screenshotter {
  return shared ??= new Screenshotter(dir, 1, 30_000, lookup);
}
test.after(() => shared?.close());

test('Start-URL auf 127.0.0.1 endet als website_unreachable', { timeout: 120_000 }, async () => {
  const server = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  try {
    const output = path.join(dir, 'loopback.png');
    await assert.rejects(screenshots().capture(`http://127.0.0.1:${server.port}/`, output),
      (error: unknown) => error instanceof RenderError && error.reason === 'website_unreachable');
    assert.equal(server.hits(), 0);
    await assert.rejects(readFile(output), /ENOENT/);
  } finally { await server.close(); }
});

test('Redirect auf intern wird nicht aufgenommen', { timeout: 120_000 }, async () => {
  const inner = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  const outer = await listen((_request, response) => { response.writeHead(302, { location: `http://127.0.0.1:${inner.port}/secret` }); response.end(); });
  try {
    // Redirect-Hops laufen an context.route vorbei (Playwright); die End-URL-Prüfung
    // verwirft die Navigation danach, es entsteht kein Screenshot.
    const output = path.join(dir, 'redirect.png');
    await assert.rejects(screenshots().capture(`http://${PUBLIC_HOST}:${outer.port}/`, output),
      (error: unknown) => error instanceof RenderError && error.reason === 'website_unreachable');
    assert.ok(outer.hits() >= 1);
    await assert.rejects(readFile(output), /ENOENT/);
  } finally { await outer.close(); await inner.close(); }
});

test('iframe und Bild auf intern laden nicht, der Rest wird aufgenommen', { timeout: 120_000 }, async () => {
  const inner = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  const outer = await listen((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(page(`<iframe src="http://127.0.0.1:${inner.port}/inner" width="800" height="600"></iframe><img src="http://127.0.0.1:${inner.port}/pixel.png" width="10" height="10" alt="">`));
  });
  try {
    const capture = await screenshots().capture(`http://${PUBLIC_HOST}:${outer.port}/`, path.join(dir, 'iframe.png'));
    assert.equal(inner.hits(), 0);
    assert.equal(typeof capture.recordedAt, 'string');
    assert.ok((await readFile(capture.path)).length > 0);
  } finally { await outer.close(); await inner.close(); }
});

test('Hostname mit privater IP wird gesperrt', { timeout: 120_000 }, async () => {
  const server = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  try {
    await assert.rejects(screenshots().capture(`http://${PRIVATE_HOST}:${server.port}/`, path.join(dir, 'privathost.png')),
      (error: unknown) => error instanceof RenderError && error.reason === 'website_unreachable');
    assert.equal(server.hits(), 0);
  } finally { await server.close(); }
});

test('WebSocket auf intern wird gesperrt', { timeout: 120_000 }, async () => {
  const inner = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  const outer = await listen((_request, response) => {
    response.setHeader('content-type', 'text/html');
    response.end(page(`<script>try{new WebSocket('ws://127.0.0.1:${inner.port}/ws')}catch(e){}</script>`));
  });
  try {
    const capture = await screenshots().capture(`http://${PUBLIC_HOST}:${outer.port}/`, path.join(dir, 'websocket.png'));
    assert.equal(inner.upgrades(), 0);
    assert.equal(typeof capture.recordedAt, 'string');
  } finally { await outer.close(); await inner.close(); }
});

test('oeffentlich erlaubte Seite bleibt Byte-identisch zum ungefilterten Lauf', { timeout: 180_000 }, async () => {
  const server = await listen((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(FIXTURE); });
  try {
    const filtered = path.join(dir, 'filter-an.png');
    await screenshots().capture(`http://${PUBLIC_HOST}:${server.port}/`, filtered);
    const unfiltered = path.join(dir, 'filter-aus.png');
    process.env.ALLOW_PRIVATE_WEBSITES = '1';
    try {
      await screenshots().capture(`http://127.0.0.1:${server.port}/`, unfiltered);
    } finally { delete process.env.ALLOW_PRIVATE_WEBSITES; }
    assert.deepEqual(await readFile(filtered), await readFile(unfiltered));
  } finally { await server.close(); }
});
