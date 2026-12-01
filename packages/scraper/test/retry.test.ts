import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { fetchWithRetry } from '../src/retry.js';

let server: Server;
let base: string;
const hits = new Map<string, number>();

before(async () => {
  server = createServer((req, res) => {
    const n = (hits.get(req.url!) ?? 0) + 1;
    hits.set(req.url!, n);
    if (req.url === '/flaky' && n < 3) res.statusCode = 503;
    else if (req.url === '/down') res.statusCode = 502;
    else if (req.url === '/missing') res.statusCode = 404;
    res.end('ok');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => server.close());

const fast = [1, 1, 1];

/** 15. 11. jediný neodpovedajúci request na topreality zhodil celý nedeľný zber. */
test('preťažený portál skúsi znova a dostane sa k odpovedi', async () => {
  const res = await fetchWithRetry(`${base}/flaky`, {}, fast);
  assert.equal(res.status, 200);
  assert.equal(hits.get('/flaky'), 3);
});

test('404 sa neopakuje — zavreté dvere sa opakovaním neotvoria', async () => {
  const res = await fetchWithRetry(`${base}/missing`, {}, fast);
  assert.equal(res.status, 404);
  assert.equal(hits.get('/missing'), 1);
});

test('trvalý výpadok po vyčerpaní pokusov vráti poslednú odpoveď', async () => {
  const res = await fetchWithRetry(`${base}/down`, {}, fast);
  assert.equal(res.status, 502);
  assert.equal(hits.get('/down'), fast.length + 1);
});

test('nedostupný server po pokusoch vyhodí chybu siete', async () => {
  await assert.rejects(fetchWithRetry('http://127.0.0.1:1/', {}, fast));
});
