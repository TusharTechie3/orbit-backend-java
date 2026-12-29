'use strict';
// All SQL lives here. To move to another database, provide the same methods. They are async so that a
// networked database fits; each one that writes is atomic.
const { DatabaseSync } = require('node:sqlite');
const fs = require('fs');
const path = require('path');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, key_hash TEXT NOT NULL UNIQUE, retention_days INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (
  app_id TEXT NOT NULL, session_id TEXT NOT NULL,
  app_version TEXT, device TEXT, android_version TEXT, user_id TEXT,
  folder TEXT NOT NULL,                  -- date part of the chunk storage path
  started_at INTEGER, last_ts INTEGER, ended_at INTEGER,
  end_last_seq INTEGER,                  -- "lastSeq" from the end call; null until then
  end_reason TEXT,
  status TEXT NOT NULL,
  last_seq INTEGER NOT NULL DEFAULT 0,   -- highest chunk received
  chunk_count INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL DEFAULT 0,
  crash_count INTEGER NOT NULL DEFAULT 0,
  freeze_count INTEGER NOT NULL DEFAULT 0,
  issue_count INTEGER NOT NULL DEFAULT 0,
  screen_count INTEGER NOT NULL DEFAULT 0,
  received_at INTEGER NOT NULL,          -- server time of the latest chunk
  revision INTEGER NOT NULL DEFAULT 0,   -- goes up with every chunk
  analyzed_revision INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  PRIMARY KEY (app_id, session_id));
CREATE INDEX IF NOT EXISTS sessions_newest ON sessions (started_at DESC, session_id DESC);
CREATE TABLE IF NOT EXISTS chunks (
  app_id TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL,
  sha256 TEXT NOT NULL, first_ts INTEGER, last_ts INTEGER, bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL, received_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, session_id, seq));
CREATE TABLE IF NOT EXISTS events (
  app_id TEXT NOT NULL, session_id TEXT NOT NULL, seq INTEGER NOT NULL, line INTEGER NOT NULL,
  ts INTEGER NOT NULL, type TEXT NOT NULL, screen TEXT, eid TEXT, details TEXT NOT NULL,
  PRIMARY KEY (app_id, session_id, seq, line));
CREATE INDEX IF NOT EXISTS events_screen ON events (screen) WHERE type = 'screen';
CREATE TABLE IF NOT EXISTS access_log (dashboard_user TEXT NOT NULL, session_id TEXT NOT NULL, viewed_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS findings (
  app_id TEXT NOT NULL, session_id TEXT NOT NULL, type TEXT NOT NULL, time INTEGER NOT NULL,
  screen TEXT, detail TEXT);
CREATE INDEX IF NOT EXISTS findings_session ON findings (app_id, session_id);
`;

function sqliteDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  // synchronous=FULL: a chunk is only acknowledged once its row would survive a power cut
  db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);

  const statements = new Map();
  const q = sql => statements.get(sql) || statements.set(sql, db.prepare(sql)).get(sql);
  const atomic = work => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  };

  const session = (appId, id) => q('SELECT * FROM sessions WHERE app_id = ? AND session_id = ?').get(appId, id);
  const setStatus = (appId, id) => {
    // complete = the end call has arrived and chunks 1..lastSeq are all here
    q(`UPDATE sessions SET status = 'complete' WHERE app_id = ?1 AND session_id = ?2 AND end_last_seq IS NOT NULL
       AND (SELECT COUNT(*) FROM chunks WHERE app_id = ?1 AND session_id = ?2 AND seq <= end_last_seq) = end_last_seq`)
      .run(appId, id);
  };
  const create = (s) => q(`INSERT OR IGNORE INTO sessions (app_id, session_id, folder, status, received_at, expires_at)
    VALUES (?, ?, ?, 'recording', ?, ?)`).run(s.appId, s.sessionId, s.folder, s.receivedAt, s.expiresAt);

  return {
    async saveApp({ id, name, keyHash, retentionDays }) {
      q(`INSERT INTO apps (id, name, key_hash, retention_days) VALUES (?, ?, ?, ?)
         ON CONFLICT (id) DO UPDATE SET name = excluded.name, key_hash = excluded.key_hash,
         retention_days = excluded.retention_days`).run(id, name, keyHash, retentionDays);
    },
    async appByKeyHash(keyHash) {
      return q('SELECT * FROM apps WHERE key_hash = ?').get(keyHash);
    },

    async session(appId, sessionId) {
      return session(appId, sessionId);
    },
    // For the read API, which names a session by its id alone. Sessions with no chunk yet are not shown.
    async findSession(sessionId) {
      return q('SELECT * FROM sessions WHERE session_id = ? AND chunk_count > 0 ORDER BY app_id LIMIT 1').get(sessionId);
    },
    async listSessions(f) {
      const where = ['chunk_count > 0'], args = [];
      const add = (sql, ...values) => { where.push(sql); args.push(...values); };
      if (f.appVersion) add('app_version = ?', f.appVersion);
      if (f.status) add('status = ?', f.status);
      if (f.from !== undefined) add('started_at >= ?', f.from);
      if (f.to !== undefined) add('started_at <= ?', f.to);
      if (f.device) add(`device LIKE ? ESCAPE '\\'`, '%' + f.device.replace(/[\\%_]/g, '\\$&') + '%');
      if (f.screen) {
        add(`EXISTS (SELECT 1 FROM events e WHERE e.app_id = s.app_id AND e.session_id = s.session_id
             AND e.type = 'screen' AND e.screen = ?)`, f.screen);
      }
      for (const has of f.has || []) add({ crash: 'crash_count > 0', freeze: 'freeze_count > 0', issue: 'issue_count > 0' }[has]);
      if (f.after) add('(started_at, app_id, session_id) < (?, ?, ?)', ...f.after);
      // built from a fixed set of clauses, so not cached
      return db.prepare(`SELECT * FROM sessions s WHERE ${where.join(' AND ')}
        ORDER BY started_at DESC, app_id DESC, session_id DESC LIMIT ?`).all(...args, f.limit);
    },

    async chunk(appId, sessionId, seq) {
      return q('SELECT * FROM chunks WHERE app_id = ? AND session_id = ? AND seq = ?').get(appId, sessionId, seq);
    },
    async chunks(appId, sessionId) {
      return q('SELECT * FROM chunks WHERE app_id = ? AND session_id = ? ORDER BY seq').all(appId, sessionId);
    },
    // Stores a new chunk, its events and everything it tells about the session
    async addChunk({ session: s, chunk, events, meta }) {
      atomic(() => {
        create(s);
        q(`INSERT INTO chunks (app_id, session_id, seq, sha256, first_ts, last_ts, bytes, storage_path, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(s.appId, s.sessionId, chunk.seq, chunk.sha256,
          chunk.firstTs, chunk.lastTs, chunk.bytes, chunk.storagePath, s.receivedAt);
        const insert = q(`INSERT INTO events (app_id, session_id, seq, line, ts, type, screen, eid, details)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);
        for (const e of events) {
          insert.run(s.appId, s.sessionId, chunk.seq, e.line, e.ts, e.type, e.screen, e.eid, JSON.stringify(e.details));
        }
        // What the "meta" record says wins; until it arrives the earliest chunk stands in for the start
        q(`UPDATE sessions SET
             app_version = COALESCE(?3, app_version), device = COALESCE(?4, device),
             android_version = COALESCE(?5, android_version), user_id = COALESCE(?6, user_id),
             started_at = (SELECT MIN(first_ts) FROM chunks WHERE app_id = ?1 AND session_id = ?2),
             last_ts = (SELECT MAX(last_ts) FROM chunks WHERE app_id = ?1 AND session_id = ?2),
             last_seq = MAX(last_seq, ?7), chunk_count = chunk_count + 1, bytes = bytes + ?8,
             crash_count = (SELECT COUNT(*) FROM events WHERE app_id = ?1 AND session_id = ?2 AND type = 'crash'),
             freeze_count = (SELECT COUNT(DISTINCT COALESCE(json_extract(details, '$.id'), seq || ':' || line))
                             FROM events WHERE app_id = ?1 AND session_id = ?2 AND type = 'freeze'),
             screen_count = (SELECT COUNT(DISTINCT screen) FROM events WHERE app_id = ?1 AND session_id = ?2 AND type = 'screen'),
             received_at = ?9, revision = revision + 1
           WHERE app_id = ?1 AND session_id = ?2`)
          .run(s.appId, s.sessionId, meta.appVersion, meta.device, meta.androidVersion, meta.userId,
            chunk.seq, chunk.bytes, s.receivedAt);
        if (meta.startedAt !== null) {
          q('UPDATE sessions SET started_at = ? WHERE app_id = ? AND session_id = ?').run(meta.startedAt, s.appId, s.sessionId);
        } else {
          // keep an earlier meta's start time, if any chunk carried one
          q(`UPDATE sessions SET started_at = COALESCE((SELECT ts FROM events WHERE app_id = ?1 AND session_id = ?2
               AND type = 'meta' LIMIT 1), started_at) WHERE app_id = ?1 AND session_id = ?2`).run(s.appId, s.sessionId);
        }
        setStatus(s.appId, s.sessionId);
      });
    },
    async endSession({ session: s, lastSeq, endedAt, reason }) {
      atomic(() => {
        create(s);
        q('UPDATE sessions SET end_last_seq = ?, ended_at = ?, end_reason = ? WHERE app_id = ? AND session_id = ?')
          .run(lastSeq, endedAt, reason, s.appId, s.sessionId);
        setStatus(s.appId, s.sessionId);
      });
    },
    async markIncomplete(receivedBefore) {
      return q(`UPDATE sessions SET status = 'incomplete' WHERE status = 'recording' AND chunk_count > 0 AND received_at <= ?`)
        .run(receivedBefore).changes;
    },

    async events(appId, sessionId) {
      return q(`SELECT ts, type, screen, eid, details FROM events WHERE app_id = ? AND session_id = ? AND type != 'meta'
        ORDER BY ts, seq, line`).all(appId, sessionId);
    },
    async findings(appId, sessionId) {
      return q('SELECT type, time, screen, detail FROM findings WHERE app_id = ? AND session_id = ? ORDER BY time, rowid')
        .all(appId, sessionId);
    },
    // Finished sessions that have data the analyzer has not seen
    async sessionsToAnalyze() {
      return q(`SELECT * FROM sessions WHERE status != 'recording' AND chunk_count > 0 AND revision != analyzed_revision`).all();
    },
    async saveFindings(appId, sessionId, revision, findings) {
      atomic(() => {
        q('DELETE FROM findings WHERE app_id = ? AND session_id = ?').run(appId, sessionId);
        const insert = q('INSERT INTO findings (app_id, session_id, type, time, screen, detail) VALUES (?, ?, ?, ?, ?, ?)');
        for (const f of findings) insert.run(appId, sessionId, f.type, f.time, f.screen, f.detail);
        q('UPDATE sessions SET issue_count = ?, analyzed_revision = ? WHERE app_id = ? AND session_id = ?')
          .run(findings.length, revision, appId, sessionId);
      });
    },

    async logAccess(user, sessionId, at) {
      q('INSERT INTO access_log (dashboard_user, session_id, viewed_at) VALUES (?, ?, ?)').run(user, sessionId, at);
    },
    close: () => db.close(),
  };
}

module.exports = { sqliteDb };
