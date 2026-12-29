#!/usr/bin/env node
// Turns Orbit session files into something a person or an AI can read: what the user did, what happened
// next, and where they seem to have had trouble. Runs locally and sends nothing anywhere.
//
//   node server/tools/analyze.js <session.jsonl> [more.jsonl ...] [--out <folder>]
//
// Writes analysis.md (read it, or give it to an AI with your question) and analysis.json (for dashboards).
// Values typed into fields are left out; other on-screen text is included.
'use strict';
const fs = require('fs');
const path = require('path');

const RESPONSE_MS = 2500;   // no visible change within this after a tap = no response
const SLOW_MS = 2000;       // a response slower than this is reported (screens are read at most every 0.5-3 s)
const RAGE_MS = 2000, RAGE_PX = 60, RAGE_TAPS = 3;
const ERROR_TEXT = /\b(error|failed|failure|invalid|incorrect|wrong|unable|declined|denied|expired|not available|try again|went wrong)\b/i;
const CONTROL = new Set(['button', 'input', 'checkbox', 'switch']);

const key = (l, id) => (l || 0) + ':' + id;
const seconds = ms => (ms / 1000).toFixed(1) + 's';

function parse(text) {
  const records = [];
  for (const line of text.split('\n')) {
    // a crash can cut the last line short
    try { if (line.trim()) records.push(JSON.parse(line)); } catch { /* skip it */ }
  }
  return records;
}

const read = file => parse(fs.readFileSync(file, 'utf8'));

// Replays the element records, giving the elements on screen after each of them
function elementStates(records) {
  const states = [];
  let nodes = new Map();
  for (const r of records) {
    if (r.t === 'full') nodes = new Map(r.nodes.map(n => [key(n.l, n.id), n]));
    else if (r.t === 'diff') {
      nodes = new Map(nodes);
      for (const x of r.remove) nodes.delete(key(x.l, x.id));
      for (const n of [...r.add, ...r.update]) nodes.set(key(n.l, n.id), n);
    } else continue;
    states.push({ ts: r.ts, nodes });
  }
  return states;
}

// What the user can see, ignoring things that change without the app having answered (focus, bars, keyboard)
function visible(nodes) {
  return [...nodes.values()]
    .filter(n => !['statusbar', 'navbar', 'keyboard'].includes(n.type))
    .map(n => `${n.l || 0},${n.id},${n.x},${n.y},${n.text ?? ''},${n.checked ?? ''},${n.dis ?? ''}`)
    .join(';');
}

// The words that name an element: its own text, else what is written inside it, else what the code calls it
function words(nodes, n) {
  if (n.type !== 'input' && n.text) return n.text;
  const inside = [];
  const collect = parent => {
    for (const c of nodes.values()) {
      if ((c.l || 0) === (parent.l || 0) && c.p === parent.id) {
        if (c.text && c.type === 'text') inside.push(c.text);
        collect(c);
      }
    }
  };
  if (n.type === 'button' || n.type === 'input' || n.click) collect(n);
  return inside.join(' ') || n.cd || '';
}

// The control a tap was meant for: the tapped node, or the nearest thing around it that reacts to taps
function control(nodes, n) {
  for (let p = n; p; p = nodes.get(key(p.l, p.p))) if (CONTROL.has(p.type) || p.click) return p;
  return n;
}

function describe(nodes, n) {
  const label = words(nodes, n).replace(/\s+/g, ' ').slice(0, 60);
  const id = n.eid || n.nm || n.tag;
  const type = n.type === 'container' && n.click ? 'clickable area' : n.type;
  return [type, label && `"${label}"`, id && `(${id})`].filter(Boolean).join(' ');
}

const analyze = file => analyzeRecords(read(file), path.basename(file));

// Format 12 writes "freeze" when the app stops responding and "freeze_end" (same id, whole duration) if it
// recovers. Pairs become one record timed at the recovery, as in format 11, so ts - dur is still the start.
function joinFreezes(records) {
  const ends = new Map(records.filter(r => r.t === 'freeze_end').map(r => [r.id, r]));
  return records.filter(r => r.t !== 'freeze_end').map(r => {
    if (r.t !== 'freeze' || r.id === undefined) return r;
    const end = ends.get(r.id);
    return end ? { ...r, ts: end.ts, dur: end.dur } : { ...r, recovered: false };
  });
}

function analyzeRecords(input, file) {
  const records = joinFreezes(input);
  const meta = records.find(r => r.t === 'meta') || {};
  const timed = records.filter(r => typeof r.ts === 'number').sort((a, b) => a.ts - b.ts);
  if (!timed.length) throw new Error('no records in ' + file);
  const start = timed[0].ts, end = timed[timed.length - 1].ts;
  const states = elementStates(timed);
  const stateAt = ts => {
    let found = null;
    for (const s of states) { if (s.ts > ts) break; found = s; }
    return found ? found.nodes : new Map();
  };

  const screens = [];  // visits, in order
  for (const r of timed) if (r.t === 'screen') screens.push({ name: r.name, from: r.ts });
  screens.forEach((s, i) => { s.to = i + 1 < screens.length ? screens[i + 1].from : end; });
  const screenAt = ts => [...screens].reverse().find(s => s.from <= ts)?.name || '?';

  const timeline = [], issues = [], errorsSeen = new Set();
  const add = (ts, text) => timeline.push({ ts, at: ts - start, screen: screenAt(ts), text });
  const issue = (ts, type, detail) => issues.push({ type, at: ts - start, screen: screenAt(ts), detail });

  // Anything the app visibly did, used to judge whether a tap was answered
  const responses = [];
  let lastVisible = '';
  for (const s of states) {
    const now = visible(s.nodes);
    if (lastVisible && now !== lastVisible) responses.push({ ts: s.ts, what: 'screen content changed' });
    lastVisible = now;
  }
  for (const r of timed) {
    if (r.t === 'screen') responses.push({ ts: r.ts, what: `went to ${r.name}` });
    if (r.t === 'window' && r.kind !== 'activity') responses.push({ ts: r.ts, what: r.gone ? 'a dialog or menu closed' : `${r.kind || 'window'} opened` });
    // inside web pages: changed DOM (type 3, source 0) or a new page (type 4)
    if (r.t === 'web') for (const e of r.events) if (e.type === 4 || (e.type === 3 && e.data.source === 0)) responses.push({ ts: e.timestamp, what: 'web page changed' });
  }
  responses.sort((a, b) => a.ts - b.ts);
  const windowsGone = new Set(timed.filter(r => r.t === 'window' && r.gone).map(r => r.l));

  const taps = [];
  let previousNodes = new Map();
  const typed = new Map(); // field key -> what happened to it
  for (const r of timed) {
    switch (r.t) {
      case 'screen': add(r.ts, `Opened screen ${r.name}`); break;
      case 'window': if (r.kind === 'dialog' && !r.gone) add(r.ts, 'A dialog or sheet appeared'); break;
      case 'back': add(r.ts, 'Pressed Back'); break;
      case 'app': if (r.ts - start > 1000) add(r.ts, r.state === 'background' ? 'Left the app' : 'Returned to the app'); break;
      case 'swipe': {
        const dx = r.x2 - r.x1, dy = r.y2 - r.y1;
        const way = Math.abs(dy) >= Math.abs(dx) ? (dy < 0 ? 'up' : 'down') : (dx < 0 ? 'left' : 'right');
        add(r.ts, `Swiped ${way}`);
        break;
      }
      case 'tap': {
        const nodes = stateAt(r.ts);
        const node = r.target == null ? null : nodes.get(key(r.targetLayer, r.target));
        const target = node ? control(nodes, node) : null;
        // a tap on a web page lands on the WebView or the container around it
        const inWeb = (!target || ['web', 'container'].includes(target.type) && !target.click) &&
          [...nodes.values()].some(n => n.type === 'web' && (n.l || 0) === (r.targetLayer || 0) &&
            r.x >= n.x && r.x <= n.x + n.w && r.y >= n.y && r.y <= n.y + n.h);
        const name = inWeb ? 'inside a web page' : !target ? 'empty space' : describe(nodes, target);
        const answer = responses.find(x => x.ts > r.ts && x.ts <= r.ts + RESPONSE_MS);
        const tap = { ts: r.ts, x: r.x, y: r.y, name, answered: !!answer };
        taps.push(tap);
        // a tap that froze or crashed the app is reported as that, not as unanswered
        const hung = timed.some(x => (x.t === 'crash' && x.ts >= r.ts && x.ts <= r.ts + RESPONSE_MS) ||
          (x.t === 'freeze' && x.ts - x.dur <= r.ts + RESPONSE_MS && x.ts >= r.ts));
        let outcome = answer ? ` -> ${answer.what}` : '';
        if (!inWeb && target?.dis) {
          outcome = ' -> element is disabled';
          issue(r.ts, 'tap on disabled element', name);
        } else if (!answer && !hung && target && !inWeb && target.type !== 'input' && (CONTROL.has(target.type) || target.click)) {
          outcome = ' -> no visible response';
          issue(r.ts, 'no response to tap', name);
        } else if (answer && !hung && target?.type !== 'input' && answer.ts - r.ts > SLOW_MS) {
          issue(r.ts, 'slow response', `${name}: about ${seconds(answer.ts - r.ts)}`);
        }
        add(r.ts, `${r.long ? 'Long-pressed' : 'Tapped'} ${name}${outcome}`);
        break;
      }
      case 'full': case 'diff': {
        const nodes = stateAt(r.ts);
        for (const n of nodes.values()) {
          const k = key(n.l, n.id), before = previousNodes.get(k);
          if (n.type === 'input' && before) {
            const length = n.len || 0, was = before.len || 0;
            if (length !== was) {
              const field = typed.get(k) || { name: describe(nodes, n), screen: screenAt(r.ts), edits: 0, cleared: 0, length: 0 };
              field.edits++;
              if (was > 0 && length === 0) field.cleared++;
              field.length = length;
              field.ts = r.ts;
              typed.set(k, field);
            }
          }
          if ((n.type === 'checkbox' || n.type === 'switch') && before && before.checked !== n.checked) {
            add(r.ts, `${n.checked ? 'Turned on' : 'Turned off'} ${describe(nodes, n)}`);
          }
          if (n.type === 'text' && n.text && ERROR_TEXT.test(n.text) && !errorsSeen.has(screenAt(r.ts) + n.text)) {
            errorsSeen.add(screenAt(r.ts) + n.text);
            add(r.ts, `Message on screen: "${n.text.slice(0, 120)}"`);
            issue(r.ts, 'error message shown', n.text.slice(0, 120));
          }
        }
        previousNodes = nodes;
        break;
      }
      case 'web':
        for (const e of r.events) {
          if (e.type === 5 && e.data.tag === 'js-error') {
            const detail = `${e.data.payload.message} (${e.data.payload.where})`;
            add(e.timestamp, `Web page error: ${detail}`);
            issue(e.timestamp, 'web page error', detail);
          }
          if (e.type === 4) add(e.timestamp, `Web page loaded: ${String(e.data.href).split('?')[0].slice(0, 100)}`);
        }
        break;
      case 'crash':
        add(r.ts, `APP CRASHED: ${r.error}: ${r.message || ''}`);
        issue(r.ts, 'crash', `${r.error}: ${r.message || ''} at ${r.stack?.[0] || '?'}`);
        break;
      case 'freeze':
        const length = (r.recovered === false ? 'at least ' : '') + seconds(r.dur);
        add(r.ts - r.dur, `App froze for ${length}`);
        issue(r.ts - r.dur, 'app freeze', `${length} at ${r.stack?.[0] || '?'}`);
        break;
    }
  }
  // Field edits are reported once each, at the last change. Lengths only, never the value.
  for (const f of typed.values()) {
    add(f.ts, `Edited ${f.name}: ${f.length} characters now${f.cleared ? `, cleared ${f.cleared} time(s)` : ''}`);
    if (f.cleared > 1) issue(f.ts, 'field cleared repeatedly', f.name);
  }
  // Repeated taps in one spot: the user expects something that isn't happening
  for (let i = 0; i < taps.length;) {
    let j = i + 1;
    while (j < taps.length && taps[j].ts - taps[j - 1].ts < RAGE_MS && Math.hypot(taps[j].x - taps[i].x, taps[j].y - taps[i].y) < RAGE_PX) j++;
    if (j - i >= RAGE_TAPS) issue(taps[i].ts, 'repeated taps (frustration)', `${j - i} taps on ${taps[i].name}`);
    i = j;
  }
  // Going somewhere and straight back suggests it wasn't what the user expected
  for (let i = 2; i < screens.length; i++) {
    const visit = screens[i - 1];
    if (screens[i].name === screens[i - 2].name && visit.to - visit.from < 3000) {
      issue(visit.from, 'quick return', `left ${visit.name} after ${seconds(visit.to - visit.from)}`);
    }
  }
  // A form that was filled in but never submitted: nothing was tapped after the last edit on that screen
  for (const s of screens) {
    const edits = [...typed.values()].filter(f => f.screen === s.name && f.ts >= s.from && f.ts <= s.to);
    if (!edits.length) continue;
    const last = Math.max(...edits.map(f => f.ts));
    const submitted = timed.some(r => r.t === 'tap' && r.ts > last - 1000 && r.ts <= s.to &&
      ['button', 'text'].includes(r.targetType));
    if (!submitted) issue(last, 'form left without submitting', `${edits.length} field(s) edited`);
  }

  timeline.sort((a, b) => a.ts - b.ts);
  issues.sort((a, b) => a.at - b.at);
  const time = {};
  for (const s of screens) {
    const t = time[s.name] || (time[s.name] = { visits: 0, ms: 0 });
    t.visits++;
    t.ms += s.to - s.from;
  }
  return {
    session: meta.sessionId || file,
    file,
    startedAt: new Date(start).toISOString(),
    durationMs: end - start,
    app: meta.app || null,
    device: meta.device || null,
    journey: screens.map(s => s.name),
    screens: time,
    taps: taps.length,
    issues,
    timeline: timeline.map(({ ts, ...rest }) => rest),
  };
}

function report(sessions) {
  const out = ['# Orbit session analysis', '',
    'Each session lists the screens visited, likely problems and every user action in order.',
    'Problems are found by rules, not certainty: "no visible response" means nothing on screen changed within 2.5 seconds.',
    'Network requests are not recorded. Typed values are not included.', ''];
  if (sessions.length > 1) {
    const counts = new Map();
    for (const s of sessions) for (const i of s.issues) {
      const k = `${i.type} on ${i.screen}`;
      const c = counts.get(k) || { n: 0, sessions: new Set() };
      c.n++;
      c.sessions.add(s.session);
      counts.set(k, c);
    }
    out.push(`## Across ${sessions.length} sessions`, '', '| Problem | Times | Sessions |', '|---|---|---|');
    for (const [k, c] of [...counts].sort((a, b) => b[1].sessions.size - a[1].sessions.size || b[1].n - a[1].n)) out.push(`| ${k} | ${c.n} | ${c.sessions.size} |`);
    out.push('');
  }
  for (const s of sessions) {
    const d = s.device;
    out.push(`## Session ${String(s.session).slice(0, 8)} (${s.file})`, '',
      `Started ${s.startedAt}, lasted ${seconds(s.durationMs)}, ${s.taps} taps.`);
    if (d) out.push(`${s.app?.package} ${s.app?.version || ''} on ${d.manufacturer} ${d.model}, Android ${d.android}, ${d.width}x${d.height}, ${d.locale}, font scale ${d.fontScale}.`);
    out.push('', '**Journey:** ' + s.journey.join(' > '), '', '| Screen | Visits | Time |', '|---|---|---|');
    for (const [name, t] of Object.entries(s.screens)) out.push(`| ${name} | ${t.visits} | ${seconds(t.ms)} |`);
    out.push('', `### Possible problems (${s.issues.length})`, '');
    if (!s.issues.length) out.push('None detected.');
    for (const i of s.issues) out.push(`- ${seconds(i.at)} [${i.screen}] **${i.type}**: ${i.detail}`);
    out.push('', '### Timeline', '');
    for (const e of s.timeline) out.push(`- ${seconds(e.at)} [${e.screen}] ${e.text}`);
    out.push('');
  }
  return out.join('\n');
}

function main(args) {
  const at = args.indexOf('--out');
  const folder = at >= 0 ? args.splice(at, 2)[1] : null;
  if (!args.length) {
    console.error('usage: node server/tools/analyze.js <session.jsonl> [more.jsonl ...] [--out <folder>]');
    process.exit(1);
  }
  const sessions = args.map(analyze);
  const target = folder || path.dirname(args[0]);
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(path.join(target, 'analysis.md'), report(sessions));
  fs.writeFileSync(path.join(target, 'analysis.json'), JSON.stringify(sessions, null, 2));
  console.log(`Analysed ${sessions.length} session(s): ${path.join(target, 'analysis.md')}`);
}

// server/ uses these to fill its findings table
module.exports = { analyzeRecords, parse };
if (require.main === module) main(process.argv.slice(2));
