'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { config } = require('../src/config');
const { createServer } = require('../src/server');
const client = require('../scripts/client');

const KEY = 'dev-key', READ = 'dev-read';
const T0 = Date.UTC(2026, 11, 26, 10);

const lines = (...records) => Buffer.from(records.map(r => JSON.stringify(r) + '\n').join(''));
const meta = (ts = T0, more = {}) => ({
  t: 'meta', v: 12, ts, sessionId: 's', app: { package: 'p', version: '1.2' },
  device: { manufacturer: 'Google', model: 'Pixel 8', android: '16' }, ...more,
});
const screen = (ts, name) => ({ t: 'screen', ts, name });
const first = lines(meta(), screen(T0 + 10, 'login'));
const second = lines({ t: 'tap', ts: T0 + 20, x: 1, y: 2, target: null }, screen(T0 + 30, 'home'));

// A server on a spare port with its own folder and a clock the test can move
async function start(t, overrides = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-test-'));
  const clock = { time: T0 };
  const settings = { ...config({}), dataDir: dir, ...overrides };
  const app = await createServer(settings, { now: () => clock.time, log: () => {} });
  const base = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  t.after(async () => {
    await app.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return {
    app, base, clock, dir, settings,
    chunk: (id, seq, data, headers) => client.uploadChunk(base, KEY, id, seq, data, headers),
    end: (id, lastSeq, endedAt = T0 + 100) => client.endSession(base, KEY, id, lastSeq, endedAt),
    get: async url => (await client.read(base, READ, url)).json(),
    status: async url => (await client.read(base, READ, url)).status,
  };
}

// A POST with a body of the test's choosing, correctly hashed
const post = (s, body, headers = {}) => fetch(`${s.base}/v1/sessions/a/chunks/1`, {
  method: 'POST',
  headers: {
    'X-Orbit-Key': KEY, 'Content-Encoding': 'gzip',
    'X-Orbit-Sha256': crypto.createHash('sha256').update(body).digest('hex'), ...headers,
  },
  body,
});

test('a duplicate chunk is accepted once and changes nothing', async t => {
  const s = await start(t);
  assert.equal((await s.chunk('a', 1, first)).status, 201);
  const before = await s.get('/v1/sessions/a');
  assert.equal((await s.chunk('a', 1, first)).status, 200);
  assert.deepEqual(await s.get('/v1/sessions/a'), before);
  assert.equal((await s.get('/v1/sessions/a/events')).events.length, 1);
});

test('the same chunk sent twice at once is stored once', async t => {
  const s = await start(t);
  const answers = await Promise.all([1, 2, 3].map(() => s.chunk('a', 1, first)));
  assert.deepEqual(answers.map(r => r.status).sort(), [200, 200, 201]);
});

test('different content under a used number is refused and the first copy kept', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  assert.equal((await s.chunk('a', 1, second)).status, 409);
  assert.deepEqual(await client.download(s.base, READ, 'a'), first);
});

test('chunks arriving out of order are joined in order', async t => {
  const s = await start(t);
  assert.equal((await s.chunk('a', 2, second)).status, 201);
  assert.equal((await s.chunk('a', 1, first)).status, 201);
  assert.deepEqual(await client.download(s.base, READ, 'a'), Buffer.concat([first, second]));
  const { events } = await s.get('/v1/sessions/a/events');
  assert.deepEqual(events.map(e => [e.type, e.screen]), [['screen', 'login'], ['tap', 'login'], ['screen', 'home']]);
  assert.deepEqual(events[1].details, { x: 1, y: 2, target: null });
  assert.deepEqual(await s.get('/v1/sessions/a'), {
    appId: 'demo', id: 'a', appVersion: '1.2', device: 'Google Pixel 8', androidVersion: '16', userId: null,
    startedAt: T0, lastTs: T0 + 30, endedAt: null, status: 'recording', lastSeq: 2,
    bytes: zlib.gzipSync(first).length + zlib.gzipSync(second).length,
    crashCount: 0, freezeCount: 0, issueCount: 0, screenCount: 2,
  });
});

test('a session is complete once ended with no chunk missing, in either order', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  assert.equal((await s.end('a', 2)).status, 201);
  assert.equal((await s.get('/v1/sessions/a')).status, 'recording');
  await s.chunk('a', 2, second);
  assert.equal((await s.get('/v1/sessions/a')).status, 'complete');

  assert.equal((await s.end('b', 1)).status, 201);
  assert.equal(await s.status('/v1/sessions/b'), 404, 'nothing to show before the first chunk');
  await s.chunk('b', 1, first);
  assert.equal((await s.get('/v1/sessions/b')).status, 'complete');
});

test('a repeated end call is accepted, a different one refused', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  assert.equal((await s.end('a', 1)).status, 201);
  assert.equal((await s.end('a', 1)).status, 200);
  assert.equal((await s.end('a', 5)).status, 409);
  assert.equal((await s.get('/v1/sessions/a')).endedAt, T0 + 100);
});

test('a quiet session becomes incomplete, then complete when the rest arrives', async t => {
  const s = await start(t);
  await s.chunk('a', 2, second);
  s.clock.time += s.settings.idleMs - 1;
  await s.app.sweep();
  assert.equal((await s.get('/v1/sessions/a')).status, 'recording');
  s.clock.time += 1;
  await s.app.sweep();
  assert.equal((await s.get('/v1/sessions/a')).status, 'incomplete');
  await s.end('a', 2);
  assert.equal((await s.get('/v1/sessions/a')).status, 'incomplete', 'chunk 1 is still missing');
  await s.chunk('a', 1, first);
  assert.equal((await s.get('/v1/sessions/a')).status, 'complete');
});

test('size limits', async t => {
  const s = await start(t);
  const tooBig = crypto.randomBytes(s.settings.maxChunkBytes + 1);
  assert.equal((await post(s, tooBig)).status, 413);
  const bomb = zlib.gzipSync(Buffer.alloc(s.settings.maxUnpackedBytes + 1, ' '));
  assert.equal((await post(s, bomb)).status, 413);
  // without a Content-Length the limit is applied as the body arrives
  const stream = new ReadableStream({ start(c) { c.enqueue(tooBig); c.close(); } });
  const answer = await fetch(`${s.base}/v1/sessions/a/chunks/1`, {
    method: 'POST', duplex: 'half', body: stream,
    headers: { 'X-Orbit-Key': KEY, 'Content-Encoding': 'gzip', 'X-Orbit-Sha256': '0'.repeat(64) },
  });
  assert.equal(answer.status, 413);
  assert.equal(await s.status('/v1/sessions/a'), 404);
});

test('bad uploads are answered 400', async t => {
  const s = await start(t);
  const good = zlib.gzipSync(first);
  assert.equal((await post(s, Buffer.from('not gzip'))).status, 400);
  assert.equal((await post(s, zlib.gzipSync('hello\n'))).status, 400);
  assert.equal((await post(s, good, { 'X-Orbit-Sha256': '0'.repeat(64) })).status, 400);
  assert.equal((await post(s, good, { 'Content-Encoding': 'identity' })).status, 400);
  assert.equal((await post(s, good, { 'X-Orbit-First-Ts': 'soon' })).status, 400);
  assert.equal((await s.chunk('a', 0, first)).status, 400);
  assert.equal((await s.chunk('..%2F..', 1, first)).status, 400);
  assert.equal((await s.end('a', -1)).status, 400);
});

test('each key opens only its own side', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  assert.equal((await client.uploadChunk(s.base, 'wrong', 'a', 2, second)).status, 401);
  assert.equal((await client.uploadChunk(s.base, READ, 'a', 2, second)).status, 401);
  assert.equal((await client.endSession(s.base, 'wrong', 'a', 1, T0)).status, 401);
  for (const url of ['/v1/sessions', '/v1/sessions/a', '/v1/sessions/a/events', '/v1/sessions/a/chunks', '/v1/sessions/a/findings']) {
    assert.equal((await fetch(s.base + url)).status, 401, url);
    assert.equal((await client.read(s.base, KEY, url)).status, 401, url);
  }
});

test('chunk links work without headers, but not when altered or expired', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  await s.chunk('a', 2, second);
  const { chunks } = await s.get('/v1/sessions/a/chunks');
  assert.deepEqual(chunks.map(c => [c.seq, c.firstTs, c.lastTs]), [[1, T0, T0 + 10], [2, T0 + 20, T0 + 30]]);
  const file = await fetch(chunks[0].url);
  assert.equal(file.headers.get('content-type'), 'application/gzip');
  assert.equal(file.headers.get('content-encoding'), null);
  assert.deepEqual(zlib.gunzipSync(Buffer.from(await file.arrayBuffer())), first);
  assert.equal((await fetch(chunks[0].url.replace('/1?', '/2?'))).status, 403);
  assert.equal((await fetch(chunks[0].url.replace(/expires=\d+/, 'expires=9999999999999'))).status, 403);
  s.clock.time += s.settings.urlTtlMs + 1;
  assert.equal((await fetch(chunks[0].url)).status, 403);
});

test('CORS allows the dashboard and no one else', async t => {
  const s = await start(t);
  const preflight = await fetch(s.base + '/v1/sessions', { method: 'OPTIONS', headers: { Origin: 'http://localhost:5173' } });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.match(preflight.headers.get('access-control-allow-headers'), /Authorization/);
  const other = await fetch(s.base + '/v1/sessions', { method: 'OPTIONS', headers: { Origin: 'http://evil.test' } });
  assert.equal(other.headers.get('access-control-allow-origin'), null);
});

test('uploads are rate limited', async t => {
  const s = await start(t, { ratePerMinute: 2 });
  await s.chunk('a', 1, first);
  await s.chunk('a', 2, second);
  const refused = await s.chunk('a', 3, second);
  assert.equal(refused.status, 429);
  assert.ok(refused.headers.get('retry-after'));
  s.clock.time += 60_000;
  assert.equal((await s.chunk('a', 3, second)).status, 201);
});

test('the list is newest first, filtered and paged', async t => {
  const s = await start(t);
  const crash = { t: 'crash', ts: T0 + 2005, error: 'E', message: 'm', stack: [] };
  await s.chunk('old', 1, lines(meta(T0), screen(T0 + 1, 'login')));
  await s.chunk('mid', 1, lines(meta(T0 + 1000, { userId: 'u1', app: { version: '2.0' } }), screen(T0 + 1001, 'pay')));
  await s.chunk('new', 1, lines(meta(T0 + 2000, { device: { manufacturer: 'Acme', model: 'X_1' } }), screen(T0 + 2001, 'login'), crash));
  await s.end('old', 1);
  const ids = async query => (await s.get('/v1/sessions?' + query)).sessions.map(x => x.id);
  assert.deepEqual(await ids(''), ['new', 'mid', 'old']);
  assert.deepEqual(await ids('appVersion=2.0'), ['mid']);
  assert.deepEqual(await ids('status=complete'), ['old']);
  assert.deepEqual(await ids(`from=${T0 + 1000}&to=${T0 + 1000}`), ['mid']);
  assert.deepEqual(await ids('device=acme'), ['new']);
  assert.deepEqual(await ids('device=_1'), ['new']);
  assert.deepEqual(await ids('screen=login'), ['new', 'old']);
  assert.deepEqual(await ids('has=crash'), ['new']);
  assert.deepEqual(await ids('has=freeze'), []);
  assert.equal((await s.get('/v1/sessions/mid')).userId, 'u1');

  const page1 = await s.get('/v1/sessions?limit=2');
  const page2 = await s.get('/v1/sessions?limit=2&cursor=' + page1.nextCursor);
  assert.deepEqual([...page1.sessions, ...page2.sessions].map(x => x.id), ['new', 'mid', 'old']);
  assert.equal(page2.nextCursor, null);
  assert.equal(await s.status('/v1/sessions?has=nothing'), 400);
  assert.equal(await s.status('/v1/sessions?cursor=zzz'), 400);
});

test('findings appear when a session ends and are redone for late data', async t => {
  const s = await start(t);
  const crash = { t: 'crash', ts: T0 + 500, error: 'java.lang.Error', message: 'boom', stack: ['Here.kt:1'] };
  await s.chunk('a', 1, first);
  await s.chunk('a', 2, lines(crash));
  await s.app.analyzed();
  assert.deepEqual(await s.get('/v1/sessions/a/findings'), { findings: [] }, 'still recording');
  await s.end('a', 2);
  await s.app.analyzed();
  assert.deepEqual(await s.get('/v1/sessions/a/findings'),
    { findings: [{ type: 'crash', time: 500, screen: 'login', detail: 'java.lang.Error: boom at Here.kt:1' }] });
  const session = await s.get('/v1/sessions/a');
  assert.deepEqual([session.crashCount, session.issueCount], [1, 1]);
  assert.deepEqual((await s.get('/v1/sessions?has=issue')).sessions.map(x => x.id), ['a']);

  await s.chunk('a', 3, lines({ ...crash, ts: T0 + 600 }));
  await s.app.analyzed();
  assert.equal((await s.get('/v1/sessions/a')).issueCount, 2);
});

test('a format 12 freeze and its end count as one freeze with the whole duration', async t => {
  const s = await start(t);
  const freeze = (id, ts) => ({ t: 'freeze', ts, id, dur: 2000, stack: ['Here.kt:1'] });
  await s.chunk('a', 1, lines(meta(), screen(T0 + 10, 'login'), freeze(1, T0 + 3000)));
  // the recovery lands in a later chunk; the second freeze never recovers
  await s.chunk('a', 2, lines({ t: 'freeze_end', ts: T0 + 6000, id: 1, dur: 5000 }, freeze(2, T0 + 9000)));
  await s.end('a', 2);
  await s.app.analyzed();
  assert.equal((await s.get('/v1/sessions/a')).freezeCount, 2);
  const { events } = await s.get('/v1/sessions/a/events');
  assert.deepEqual(events.slice(1).map(e => [e.type, e.ts, e.details.dur, e.details.recovered]),
    [['freeze', T0 + 6000, 5000, true], ['freeze', T0 + 9000, 2000, false]]);
  const { findings } = await s.get('/v1/sessions/a/findings');
  assert.deepEqual(findings.map(f => [f.time, f.detail]),
    [[1000, '5.0s at Here.kt:1'], [7000, 'at least 2.0s at Here.kt:1']]);
});

test('records that break the analyzer do not break the server', async t => {
  const s = await start(t, { analyzeTimeoutMs: 3000 });
  // a node that is its own parent would loop for ever
  const loop = { t: 'full', ts: T0 + 1, nodes: [{ id: 1, p: 1, type: 'text' }] };
  await s.chunk('loop', 1, lines(meta(), loop, { t: 'tap', ts: T0 + 2, target: 1, x: 0, y: 0 }));
  await s.end('loop', 1);
  await s.chunk('bad', 1, lines({ t: 'diff', ts: T0 }));
  await s.end('bad', 1);
  await s.app.analyzed();
  assert.equal((await s.get('/v1/sessions/bad')).status, 'complete');
  assert.deepEqual(await s.get('/v1/sessions/loop/findings'), { findings: [] });
});

test('everything survives a restart', async t => {
  const s = await start(t);
  await s.chunk('a', 1, first);
  await s.app.close();
  const again = await createServer(s.settings, { log: () => {} });
  try {
    const base = `http://127.0.0.1:${await again.listen(0, '127.0.0.1')}`;
    assert.deepEqual(await client.download(base, READ, 'a'), first);
  } finally {
    await again.close();  // before the folder is removed
  }
});

const sample = path.join(__dirname, '..', '..', 'orbit-client-dashboard', 'player', 'sessions', 'latest-session.jsonl');
test('a recorded sample reads back identical', { skip: !fs.existsSync(sample) && 'no sample file' }, async t => {
  const s = await start(t);
  const source = fs.readFileSync(sample);
  const chunks = client.split(source, 64 * 1024);
  assert.ok(chunks.length > 3);
  for (let i = chunks.length; i >= 1; i--) assert.equal((await s.chunk('sample', i, chunks[i - 1])).status, 201);
  await s.end('sample', chunks.length);
  assert.deepEqual(await client.download(s.base, READ, 'sample'), source);
  await s.app.analyzed();
  const session = await s.get('/v1/sessions/sample');
  assert.equal(session.status, 'complete');
  assert.equal(session.freezeCount, 1);
  assert.ok(session.issueCount > 0);
});
