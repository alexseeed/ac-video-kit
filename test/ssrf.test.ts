import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { LookupAddress } from 'node:dns';
import { anfrageErlaubt, privateAdresse } from '../src/render.js';
import { workerFromEnvironment } from '../src/worker.js';
import { main } from '../src/cli.js';

// Unit-Tests zum SSRF-Schutz, ohne Browser.
delete process.env.ALLOW_PRIVATE_WEBSITES;

async function withEnv(vars: Record<string, string | undefined>, run: () => Promise<void>): Promise<void> {
  const before = new Map<string, string | undefined>();
  for (const key of Object.keys(vars)) {
    before.set(key, process.env[key]);
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try { await run(); }
  finally { for (const [key, value] of before) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } }
}

test('privateAdresse kennt jede Bereichsgrenze', () => {
  const faelle: [string, boolean][] = [
    ['172.15.255.255', false], ['172.16.0.1', true],
    ['100.63.255.255', false], ['100.64.0.1', true],
    ['198.19.0.1', true], ['198.20.0.1', false],
    ['::ffff:10.0.0.1', true],
    ['fd00::1', true], ['fe80::1', true],
    ['8.8.8.8', false], ['2a02:4780::1', false],
    ['169.254.169.254', true],
    ['127.0.0.1', true], ['10.0.0.1', true], ['::1', true], ['keine-ip', false],
  ];
  for (const [ip, erwartet] of faelle) assert.equal(privateAdresse(ip), erwartet, ip);
});

test('anfrageErlaubt mit gefaelschtem lookup', async () => {
  const nurOeffentlich = async (): Promise<LookupAddress[]> => [{ address: '93.184.216.34', family: 4 }];
  const einePrivat = async (): Promise<LookupAddress[]> => [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.5', family: 4 }];
  const fehler = async (): Promise<LookupAddress[]> => { throw new Error('EAI_AGAIN'); };
  const verboten = async (): Promise<LookupAddress[]> => { throw new Error('lookup darf nicht aufgerufen werden'); };
  const leer = async (): Promise<LookupAddress[]> => [];

  assert.equal(await anfrageErlaubt('https://firma.example/', nurOeffentlich), true);
  assert.equal(await anfrageErlaubt('https://firma.example/', einePrivat), false);
  assert.equal(await anfrageErlaubt('https://firma.example/', fehler), false);
  assert.equal(await anfrageErlaubt('https://firma.example/', leer), false);
  assert.equal(await anfrageErlaubt('data:image/png;base64,iVBORw0KGgo=', verboten), true);
  assert.equal(await anfrageErlaubt('blob:https://firma.example/uuid', verboten), true);
  assert.equal(await anfrageErlaubt('file:///etc/passwd', verboten), false);
  assert.equal(await anfrageErlaubt('ftp://firma.example/x', verboten), false);
  assert.equal(await anfrageErlaubt('https://8.8.8.8/', verboten), true);
  assert.equal(await anfrageErlaubt('https://10.0.0.5/', verboten), false);
  assert.equal(await anfrageErlaubt('https://[fd00::1]/', verboten), false);
  assert.equal(await anfrageErlaubt('https://nutzer:geheim@firma.example/', verboten), false);
  assert.equal(await anfrageErlaubt('keine-url', verboten), false);
});

test('anfrageErlaubt sperrt IP-Schreibweisen und localhost ohne DNS', async () => {
  const verboten = async (): Promise<LookupAddress[]> => { throw new Error('lookup darf nicht aufgerufen werden'); };
  for (const url of ['http://0x7f000001/', 'http://2130706433/', 'http://localhost./', 'http://localhost/', 'http://[::ffff:7f00:1]/'])
    assert.equal(await anfrageErlaubt(url, verboten), false, url);
});

test('ALLOW_PRIVATE_WEBSITES hebt die Sperre auf (nur Tests)', async () => {
  const fehler = async (): Promise<LookupAddress[]> => { throw new Error('EAI_AGAIN'); };
  await withEnv({ ALLOW_PRIVATE_WEBSITES: '1' }, async () => {
    assert.equal(await anfrageErlaubt('https://10.0.0.5/', fehler), true);
  });
  assert.equal(await anfrageErlaubt('https://10.0.0.5/', fehler), false);
});

test('Worker-Start mit Test-Ausnahme nur im Testmodus', async () => {
  await withEnv({ ALLOW_PRIVATE_WEBSITES: '1', NODE_ENV: 'test', SERVER_URL: undefined, WORKER_TOKEN: undefined }, async () => {
    await assert.rejects(workerFromEnvironment(), /Missing WORKER_TOKEN/);
  });
  await withEnv({ ALLOW_PRIVATE_WEBSITES: '1', NODE_ENV: undefined }, async () => {
    await assert.rejects(workerFromEnvironment(), /ALLOW_PRIVATE_WEBSITES/);
  });
  await withEnv({ ALLOW_PRIVATE_WEBSITES: undefined, NODE_ENV: undefined, SERVER_URL: undefined, WORKER_TOKEN: undefined }, async () => {
    await assert.rejects(workerFromEnvironment(), /Missing WORKER_TOKEN/);
  });
});

test('campaign render-test verweigert den Start mit Test-Ausnahme', async () => {
  await withEnv({ ALLOW_PRIVATE_WEBSITES: '1', NODE_ENV: undefined }, async () => {
    await assert.rejects(main(['campaign', 'render-test', 'irrelevant', '--website', 'https://example.invalid/']), /ALLOW_PRIVATE_WEBSITES/);
  });
});
