'use strict';
// Runs server/tools/analyze.js on one session, off the server's thread: session contents are untrusted, and a
// broken one must not stall or crash the server.
const { parentPort, workerData } = require('worker_threads');
const zlib = require('zlib');
const { analyzeRecords, parse } = require('../tools/analyze.js');

const records = [];
let total = 0;
for (const chunk of workerData.chunks) {
  const data = zlib.gunzipSync(chunk, { maxOutputLength: workerData.maxChunkBytes });
  total += data.length;
  if (total > workerData.maxBytes) throw new Error('session too large to analyze');
  for (const r of parse(data.toString('utf8'))) records.push(r);
}

const str = (v, max) => String(v ?? '').slice(0, max);
parentPort.postMessage(analyzeRecords(records, 'session').issues
  .filter(i => Number.isFinite(i.at))
  .map(i => ({ type: str(i.type, 100), time: Math.round(i.at), screen: str(i.screen, 200), detail: str(i.detail, 1000) })));
