'use strict';
// Reads the records of one chunk. Everything here comes from a phone, so nothing is taken on trust.
const EVENT_TYPES = new Set(['screen', 'tap', 'swipe', 'back', 'app', 'window', 'crash', 'freeze', 'freeze_end']);
const MAX_TS = 8.64e15;  // the latest time a Date can hold

const isTs = v => Number.isSafeInteger(v) && v >= 0 && v <= MAX_TS;
const text = (v, max = 200) => (typeof v === 'string' && v ? v.slice(0, max) : null);

// -> { count, firstTs, lastTs, events, meta }
function readRecords(data) {
  const events = [];
  const meta = { appVersion: null, device: null, androidVersion: null, userId: null, startedAt: null };
  let count = 0, firstTs = null, lastTs = null, line = 0;
  for (const raw of data.toString('utf8').split('\n')) {
    line++;
    if (!raw.trim()) continue;
    let r;
    // a crash can cut a line short
    try { r = JSON.parse(raw); } catch { continue; }
    if (!r || typeof r !== 'object' || typeof r.t !== 'string') continue;
    count++;
    const ts = isTs(r.ts) ? r.ts : null;
    if (ts !== null) {
      firstTs = firstTs === null ? ts : Math.min(firstTs, ts);
      lastTs = lastTs === null ? ts : Math.max(lastTs, ts);
    }
    if (r.t === 'meta') {
      meta.appVersion = text(r.app?.version);
      meta.device = text([r.device?.manufacturer, r.device?.model].filter(v => typeof v === 'string').join(' '));
      meta.androidVersion = text(r.device?.android);
      meta.userId = text(r.userId);
      meta.startedAt = ts;
      // kept so the start time survives later chunks; never listed as an event
      if (ts !== null) events.push({ line, ts, type: 'meta', screen: null, eid: null, details: {} });
    } else if (ts !== null && EVENT_TYPES.has(r.t)) {
      const { t, ts: _, eid, ...details } = r;
      events.push({ line, ts, type: t, screen: t === 'screen' ? text(r.name) : null, eid: text(eid), details });
    } else if (r.t === 'web' && Array.isArray(r.events)) {
      r.events.forEach((e, i) => {
        if (e?.type === 5 && e.data?.tag === 'js-error' && isTs(e.timestamp)) {
          // several errors can share a line, so each gets its own fraction of it
          events.push({ line: line + (i + 1) / (r.events.length + 1), ts: e.timestamp, type: 'js-error', screen: null, eid: null,
            details: { message: text(e.data.payload?.message, 500), where: text(e.data.payload?.where, 500) } });
        }
      });
    }
  }
  return { count, firstTs, lastTs, events, meta };
}

module.exports = { readRecords, isTs };
