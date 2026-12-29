#!/usr/bin/env node
'use strict';
// Uploads session files as chunks, reads them back and checks they are identical.
//
//   node scripts/roundtrip.js [session.jsonl ...] [--url http://127.0.0.1:8080] [--chunk-kb 128]
//
// Without --url it starts its own server on a spare port with a throwaway data folder. With --url the
// sessions stay on that server, which is a quick way to give the dashboard something to show.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { config } = require('../src/config');
const { createServer } = require('../src/server');
const client = require('./client');

async function main(args) {
  const option = name => {
    const at = args.indexOf(name);
    return at >= 0 ? args.splice(at, 2)[1] : undefined;
  };
  let url = option('--url');
  const chunkBytes = Number(option('--chunk-kb') || 128) * 1024;
  if (!args.length) args = [path.join(__dirname, '..', '..', 'orbit-client-dashboard', 'player', 'sessions', 'latest-session.jsonl')];
  const settings = config();

  let app, temp;
  if (!url) {
    temp = fs.mkdtempSync(path.join(os.tmpdir(), 'orbit-'));
    app = await createServer({ ...settings, dataDir: temp });
    url = `http://127.0.0.1:${await app.listen(0, '127.0.0.1')}`;
  }
  try {
    for (const file of args) {
      const source = fs.readFileSync(file);
      const lines = source.toString().split('\n').filter(l => l.trim());
      const meta = lines.map(l => { try { return JSON.parse(l); } catch { return {}; } });
      const sessionId = meta.find(r => r.t === 'meta')?.sessionId || crypto.randomUUID();
      const chunks = client.split(source, chunkBytes);
      for (const [i, chunk] of chunks.entries()) {
        const response = await client.uploadChunk(url, settings.uploadKey, sessionId, i + 1, chunk);
        if (!response.ok) throw new Error(`chunk ${i + 1}: ${response.status} ${await response.text()}`);
      }
      const endedAt = meta.reduce((max, r) => (r.ts > max ? r.ts : max), 0);
      const end = await client.endSession(url, settings.uploadKey, sessionId, chunks.length, endedAt);
      if (!end.ok) throw new Error(`end: ${end.status} ${await end.text()}`);

      const back = await client.download(url, settings.readKey, sessionId);
      if (!back.equals(source)) throw new Error(`${file}: read back ${back.length} bytes that differ from the ${source.length} sent`);
      if (app) await app.analyzed();
      const session = await (await client.read(url, settings.readKey, `/v1/sessions/${sessionId}`)).json();
      console.log(`OK ${path.basename(file)}: ${chunks.length} chunk(s), ${source.length} bytes identical, ` +
        `${session.status}, ${session.screenCount} screens, ${session.freezeCount} freezes, ${session.crashCount} crashes` +
        (app ? `, ${session.issueCount} issues` : '') + ` (${sessionId})`);
    }
  } finally {
    if (app) await app.close();
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

main(process.argv.slice(2)).catch(error => {
  console.error('FAILED:', error.cause?.code || error.message);
  process.exit(1);
});
