'use strict';
// Does what the phone and the dashboard do; used by the round-trip script and the tests
const crypto = require('crypto');
const zlib = require('zlib');

// Splits a session file into chunks of whole lines, each about `size` bytes unpacked
function split(data, size) {
  const chunks = [];
  for (let start = 0; start < data.length;) {
    let end = data.indexOf(10, Math.min(start + size, data.length) - 1);
    end = end < 0 ? data.length : end + 1;
    chunks.push(data.subarray(start, end));
    start = end;
  }
  return chunks;
}

function uploadChunk(base, key, sessionId, seq, raw, headers = {}) {
  const body = zlib.gzipSync(raw);
  const stamps = [...raw.toString().matchAll(/^\{"t":"\w+",(?:"v":\d+,)?"ts":(\d+)/gm)].map(m => Number(m[1]));
  return fetch(`${base}/v1/sessions/${sessionId}/chunks/${seq}`, {
    method: 'POST',
    headers: {
      'X-Orbit-Key': key,
      'Content-Type': 'application/x-ndjson',
      'Content-Encoding': 'gzip',
      'X-Orbit-Sdk': '0.2.0',
      'X-Orbit-Format': '12',
      'X-Orbit-Sha256': crypto.createHash('sha256').update(body).digest('hex'),
      ...(stamps.length && { 'X-Orbit-First-Ts': String(Math.min(...stamps)), 'X-Orbit-Last-Ts': String(Math.max(...stamps)) }),
      ...headers,
    },
    body,
  });
}

function endSession(base, key, sessionId, lastSeq, endedAt, reason = 'background') {
  return fetch(`${base}/v1/sessions/${sessionId}/end`, {
    method: 'POST',
    headers: { 'X-Orbit-Key': key, 'Content-Type': 'application/json' },
    body: JSON.stringify({ lastSeq, endedAt, reason }),
  });
}

const read = (base, key, path) => fetch(base + path, { headers: { Authorization: 'Bearer ' + key } });

// The whole session as the dashboard would put it together
async function download(base, key, sessionId) {
  const response = await read(base, key, `/v1/sessions/${sessionId}/chunks`);
  if (!response.ok) throw new Error('chunk list: ' + response.status);
  const parts = [];
  for (const chunk of (await response.json()).chunks) {
    const file = await fetch(chunk.url);
    if (!file.ok) throw new Error(`chunk ${chunk.seq}: ${file.status}`);
    parts.push(zlib.gunzipSync(Buffer.from(await file.arrayBuffer())));
  }
  return Buffer.concat(parts);
}

module.exports = { split, uploadChunk, endSession, read, download };
