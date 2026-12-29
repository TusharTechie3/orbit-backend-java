'use strict';
const http = require('http');
const crypto = require('crypto');
const path = require('path');
const zlib = require('zlib');
const { promisify } = require('util');
const { sqliteDb } = require('./db');
const { fileStorage } = require('./storage');
const { analysisQueue } = require('./analysis');
const { readRecords, isTs } = require('./records');

const gunzip = promisify(zlib.gunzip);
const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');
const SESSION_ID = /^[A-Za-z0-9_-]{1,64}$/;
const MAX_SEQ = 100_000;
const DAY = 86_400_000;

class HttpError extends Error {
  constructor(status, message, headers) {
    super(message);
    this.status = status;
    this.headers = headers;
  }
}

function send(res, status, body, headers) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length, 'Cache-Control': 'no-store', ...headers });
  res.end(data);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => new HttpError(413, `body over ${limit} bytes`);
    if (Number(req.headers['content-length']) > limit) return reject(tooLarge());
    const parts = [];
    let size = 0;
    req.on('data', part => {
      size += part.length;
      if (size <= limit) parts.push(part); else reject(tooLarge());
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
    req.on('aborted', () => reject(new HttpError(400, 'request aborted')));
  });
}

// An integer from a header or a query, or undefined when it is absent
function integer(value, name) {
  if (value === undefined || value === null || value === '') return undefined;
  const n = Number(value);
  if (!/^\d+$/.test(value) || !isTs(n)) throw new HttpError(400, name + ' must be a whole number');
  return n;
}

const toSession = s => ({
  appId: s.app_id, id: s.session_id, appVersion: s.app_version, device: s.device, androidVersion: s.android_version,
  userId: s.user_id, startedAt: s.started_at, lastTs: s.last_ts, endedAt: s.ended_at, status: s.status,
  lastSeq: s.end_last_seq ?? s.last_seq, bytes: s.bytes, crashCount: s.crash_count, freezeCount: s.freeze_count,
  issueCount: s.issue_count, screenCount: s.screen_count,
});

// Events as the API gives them: each knows its screen, and a "freeze_end" is folded into its "freeze",
// which then carries the recovery time and the whole duration
function timeline(rows) {
  let screen = null;
  const freezes = new Map(), events = [];
  for (const row of rows) {
    if (row.type === 'screen') screen = row.screen;
    const details = JSON.parse(row.details);
    if (row.type === 'freeze_end') {
      const freeze = freezes.get(details.id);
      if (freeze) Object.assign(freeze, { ts: row.ts, details: { ...freeze.details, dur: details.dur, recovered: true } });
      continue;
    }
    const event = { ts: row.ts, type: row.type, screen, eid: row.eid, details };
    if (row.type === 'freeze' && details.id !== undefined) {
      event.details = { ...details, recovered: false };
      freezes.set(details.id, event);
    }
    events.push(event);
  }
  return events.sort((a, b) => a.ts - b.ts);
}

const encodeCursor = s => Buffer.from(JSON.stringify([s.started_at, s.app_id, s.session_id])).toString('base64url');

function decodeCursor(cursor) {
  try {
    const value = JSON.parse(Buffer.from(cursor, 'base64url').toString());
    if (Array.isArray(value) && value.length === 3 && Number.isSafeInteger(value[0]) &&
      typeof value[1] === 'string' && typeof value[2] === 'string') return value;
  } catch { /* falls through */ }
  throw new HttpError(400, 'bad cursor');
}

async function createServer(config, { now = Date.now, log = console.log } = {}) {
  const db = sqliteDb(path.join(config.dataDir, 'orbit.db'));
  const storage = fileStorage(path.join(config.dataDir, 'chunks'));
  await db.saveApp({ id: config.appId, name: config.appName, keyHash: sha256(config.uploadKey), retentionDays: config.retentionDays });
  const analysis = analysisQueue({ db, storage, config, log });
  const urlSecret = config.urlSecret || crypto.randomBytes(32);

  // Writes to one session happen one at a time, so two copies of a chunk cannot both be "new"
  const locks = new Map();
  async function locked(key, work) {
    const before = locks.get(key) || Promise.resolve();
    const result = before.then(work);
    const settled = result.catch(() => {});
    locks.set(key, settled);
    try { return await result; } finally { if (locks.get(key) === settled) locks.delete(key); }
  }

  // Token bucket per app
  const buckets = new Map();
  function rateLimit(appId) {
    const rate = config.ratePerMinute;
    const b = buckets.get(appId) || { tokens: rate, at: now() };
    b.tokens = Math.min(rate, b.tokens + (now() - b.at) * rate / 60_000);
    b.at = now();
    buckets.set(appId, b);
    if (b.tokens < 1) throw new HttpError(429, 'too many uploads', { 'Retry-After': String(Math.ceil((1 - b.tokens) * 60 / rate)) });
    b.tokens--;
  }

  async function uploadingApp(req) {
    const key = req.headers['x-orbit-key'];
    const app = key && await db.appByKeyHash(sha256(key));
    if (!app) throw new HttpError(401, 'bad or missing X-Orbit-Key');
    rateLimit(app.id);
    return app;
  }

  const newSession = (app, sessionId, ts) => ({
    appId: app.id, sessionId, receivedAt: now(),
    folder: new Date(ts).toISOString().slice(0, 10),
    expiresAt: now() + app.retention_days * DAY,
  });

  async function uploadChunk(req, res, sessionId, seqText) {
    const app = await uploadingApp(req);
    const seq = Number(seqText);
    if (!SESSION_ID.test(sessionId)) throw new HttpError(400, 'bad session id');
    if (!/^\d+$/.test(seqText) || seq < 1 || seq > MAX_SEQ) throw new HttpError(400, `seq must be 1 to ${MAX_SEQ}`);
    if (req.headers['content-encoding'] !== 'gzip') throw new HttpError(400, 'Content-Encoding must be gzip');
    const claimed = String(req.headers['x-orbit-sha256'] || '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(claimed)) throw new HttpError(400, 'X-Orbit-Sha256 must be 64 hex characters');
    const headerFirst = integer(req.headers['x-orbit-first-ts'], 'X-Orbit-First-Ts');
    const headerLast = integer(req.headers['x-orbit-last-ts'], 'X-Orbit-Last-Ts');

    const body = await readBody(req, config.maxChunkBytes);
    const hash = sha256(body);
    if (hash !== claimed) throw new HttpError(400, 'body does not match X-Orbit-Sha256');

    await locked(`${app.id}/${sessionId}`, async () => {
      const existing = await db.chunk(app.id, sessionId, seq);
      if (existing) {
        if (existing.sha256 !== hash) throw new HttpError(409, 'this chunk number already holds different content');
        return send(res, 200, { stored: true, duplicate: true });
      }
      let data;
      try {
        data = await gunzip(body, { maxOutputLength: config.maxUnpackedBytes });
      } catch (error) {
        if (error.code === 'ERR_BUFFER_TOO_LARGE') throw new HttpError(413, `unpacks to over ${config.maxUnpackedBytes} bytes`);
        throw new HttpError(400, 'body is not valid gzip');
      }
      const records = readRecords(data);
      if (!records.count) throw new HttpError(400, 'no records in chunk');

      const firstTs = headerFirst ?? records.firstTs, lastTs = headerLast ?? records.lastTs;
      const known = await db.session(app.id, sessionId);
      const session = newSession(app, sessionId, firstTs ?? now());
      const folder = known?.folder || session.folder;
      const storagePath = `${app.id}/${folder}/${sessionId}/${String(seq).padStart(6, '0')}.jsonl.gz`;
      await storage.put(storagePath, body);
      await db.addChunk({
        session, events: records.events, meta: records.meta,
        chunk: { seq, sha256: hash, firstTs, lastTs, bytes: body.length, storagePath },
      });
      send(res, 201, { stored: true });
    });

    const dropped = req.headers['x-orbit-dropped'];
    if (dropped && dropped !== '0') log(`app ${app.id} reports dropped sessions: ${String(dropped).slice(0, 20).replace(/[^\w.-]/g, '?')}`);
    analysis.kick();
  }

  async function endSession(req, res, sessionId) {
    const app = await uploadingApp(req);
    if (!SESSION_ID.test(sessionId)) throw new HttpError(400, 'bad session id');
    let body;
    try { body = JSON.parse((await readBody(req, 4096)).toString('utf8')); } catch (error) {
      if (error instanceof HttpError) throw error;
      throw new HttpError(400, 'body is not JSON');
    }
    const { lastSeq, endedAt, reason } = body || {};
    if (!Number.isSafeInteger(lastSeq) || lastSeq < 0 || lastSeq > MAX_SEQ) throw new HttpError(400, 'bad lastSeq');
    if (!isTs(endedAt)) throw new HttpError(400, 'bad endedAt');

    await locked(`${app.id}/${sessionId}`, async () => {
      const known = await db.session(app.id, sessionId);
      if (known && known.end_last_seq !== null) {
        if (known.end_last_seq !== lastSeq) throw new HttpError(409, 'session already ended with a different lastSeq');
        return send(res, 200, { ended: true, duplicate: true });
      }
      await db.endSession({
        session: newSession(app, sessionId, endedAt), lastSeq, endedAt,
        reason: typeof reason === 'string' ? reason.slice(0, 100) : null,
      });
      send(res, 201, { ended: true });
    });
    analysis.kick();
  }

  // Chunk links carry their own permission, so the browser can fetch them without headers
  const sign = (chunkPath, expires) => crypto.createHmac('sha256', urlSecret).update(`${chunkPath}?${expires}`).digest('base64url');

  async function chunkData(res, url, appId, sessionId, seqText) {
    const expires = url.searchParams.get('expires') || '';
    const given = Buffer.from(url.searchParams.get('sig') || '');
    const wanted = Buffer.from(sign(url.pathname, expires));
    if (given.length !== wanted.length || !crypto.timingSafeEqual(given, wanted) || !(Number(expires) > now())) {
      throw new HttpError(403, 'link is invalid or has expired');
    }
    const row = await db.chunk(decodeURIComponent(appId), sessionId, Number(seqText));
    if (!row) throw new HttpError(404, 'no such chunk');
    const data = await storage.get(row.storage_path);
    res.writeHead(200, { 'Content-Type': 'application/gzip', 'Content-Length': data.length, 'Cache-Control': 'private, max-age=300' });
    res.end(data);
  }

  function requireReader(req) {
    const given = Buffer.from(sha256(req.headers.authorization || ''));
    if (!crypto.timingSafeEqual(given, Buffer.from(sha256('Bearer ' + config.readKey)))) {
      throw new HttpError(401, 'bad or missing Authorization', { 'WWW-Authenticate': 'Bearer' });
    }
  }

  async function listSessions(res, query) {
    const value = name => query.get(name) || undefined;
    const status = value('status');
    if (status && !['recording', 'complete', 'incomplete'].includes(status)) throw new HttpError(400, 'bad status');
    const has = query.getAll('has').flatMap(v => v.split(',')).filter(Boolean);
    if (has.some(v => !['crash', 'freeze', 'issue'].includes(v))) throw new HttpError(400, 'has must be crash, freeze or issue');
    const limit = Math.min(Math.max(integer(value('limit'), 'limit') ?? 50, 1), 200);
    const rows = await db.listSessions({
      status, has, limit: limit + 1,
      appVersion: value('appVersion'), device: value('device'), screen: value('screen'),
      from: integer(value('from'), 'from'), to: integer(value('to'), 'to'),
      after: value('cursor') && decodeCursor(value('cursor')),
    });
    const page = rows.slice(0, limit);
    send(res, 200, { sessions: page.map(toSession), nextCursor: rows.length > limit ? encodeCursor(page[limit - 1]) : null });
  }

  async function readSession(req, res, sessionId, part) {
    const s = await db.findSession(sessionId);
    if (!s) throw new HttpError(404, 'no such session');
    if (!part) return send(res, 200, toSession(s));
    if (part === 'events') {
      return send(res, 200, { events: timeline(await db.events(s.app_id, s.session_id)) });
    }
    if (part === 'findings') return send(res, 200, { findings: await db.findings(s.app_id, s.session_id) });

    const base = config.publicUrl || `http://${req.headers.host}`;
    const expires = now() + config.urlTtlMs;
    const chunks = (await db.chunks(s.app_id, s.session_id)).map(c => {
      const chunkPath = `/v1/chunk-data/${encodeURIComponent(c.app_id)}/${c.session_id}/${c.seq}`;
      return {
        seq: c.seq, url: `${base}${chunkPath}?expires=${expires}&sig=${sign(chunkPath, expires)}`,
        firstTs: c.first_ts, lastTs: c.last_ts, bytes: c.bytes,
      };
    });
    await db.logAccess('dev', s.session_id, now());
    send(res, 200, { chunks });
  }

  async function route(req, res) {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (origin && config.corsOrigins.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Methods': 'GET',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        'Access-Control-Max-Age': '600',
      });
      return res.end();
    }
    const url = new URL(req.url, 'http://server');
    let m;
    if (req.method === 'POST') {
      if ((m = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/chunks\/([^/]+)$/))) return uploadChunk(req, res, m[1], m[2]);
      if ((m = url.pathname.match(/^\/v1\/sessions\/([^/]+)\/end$/))) return endSession(req, res, m[1]);
    } else if (req.method === 'GET') {
      if ((m = url.pathname.match(/^\/v1\/chunk-data\/([^/]+)\/([^/]+)\/(\d+)$/))) {
        return chunkData(res, url, m[1], m[2], m[3]);
      }
      if (url.pathname === '/v1/sessions') {
        requireReader(req);
        return listSessions(res, url.searchParams);
      }
      if ((m = url.pathname.match(/^\/v1\/sessions\/([^/]+)(?:\/(events|chunks|findings))?$/))) {
        requireReader(req);
        return readSession(req, res, m[1], m[2]);
      }
    }
    throw new HttpError(404, 'not found');
  }

  const server = http.createServer((req, res) => {
    route(req, res).catch(error => {
      if (!(error instanceof HttpError)) log(`${req.method} ${req.url.split('?')[0]}: ${error.stack}`);
      if (res.headersSent) return res.destroy();
      // A body we did not read is discarded, so the client still gets the answer
      const unread = !req.complete;
      if (unread) req.resume();
      send(res, error.status || 500, { error: error instanceof HttpError ? error.message : 'server error' },
        { ...error.headers, ...(unread && { Connection: 'close' }) });
    });
  });
  server.requestTimeout = 60_000;

  // Sessions with no data for a while become incomplete
  async function sweep() {
    await db.markIncomplete(now() - config.idleMs);
    analysis.kick();
  }
  const timer = setInterval(() => sweep().catch(error => log('sweep: ' + error.stack)), config.sweepMs);
  timer.unref();
  await sweep();  // also picks up work left over from the last run

  let closing;
  async function close() {
    clearInterval(timer);
    if (server.listening) {
      const closed = new Promise(resolve => server.close(resolve));
      server.closeAllConnections();
      await closed;
    }
    await analysis.close();
    db.close();
  }

  return {
    server, db, sweep,
    analyzed: () => analysis.idle(),
    listen: (port = config.port, host = config.host) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        resolve(server.address().port);
      });
    }),
    close: () => (closing ??= close()),
  };
}

module.exports = { createServer };
