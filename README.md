# Orbit server

Takes session chunks from the SDK and serves them to the dashboard. Proof of concept for local testing with
demo data only. It implements Part 2 of [`ORBIT_UPLOAD_PLAN.md`](../docs/ORBIT_UPLOAD_PLAN.md).

Needs Node 24 or later. No packages to install.

```
node server/src/main.js      # from the repo root (or: npm start, inside server/)
npm test                     # inside server/
npm run roundtrip            # upload a sample as chunks, read it back, compare
```

It listens on `http://127.0.0.1:8080`. An Android emulator reaches it at `http://10.0.2.2:8080`; a phone on
USB can use `adb reverse tcp:8080 tcp:8080`.

To give the dashboard something to show, with the server running:

```
node server/scripts/roundtrip.js orbit-client-dashboard/player/sessions/latest-session.jsonl orbit-client-dashboard/player/sessions/scroll-test.jsonl --url http://127.0.0.1:8080
```

The samples are not in git, so this needs them on disk.

## Keys and settings

| Variable | Default | |
|---|---|---|
| `ORBIT_UPLOAD_KEY` | `dev-key` | `X-Orbit-Key`, upload only |
| `ORBIT_READ_KEY` | `dev-read` | `Authorization: Bearer …`, read only |
| `ORBIT_PORT`, `ORBIT_HOST` | `8080`, `127.0.0.1` | |
| `ORBIT_DATA_DIR` | `server/data` | database and chunk files, git-ignored |
| `ORBIT_CORS_ORIGINS` | `http://localhost:5173` | comma separated |
| `ORBIT_PUBLIC_URL` | taken from the request | start of chunk links |
| `ORBIT_URL_SECRET`, `ORBIT_URL_TTL_MS` | random per run, 5 minutes | chunk links |
| `ORBIT_IDLE_MS` | 30 minutes | quiet time before a session is `incomplete` |
| `ORBIT_RATE_PER_MINUTE` | 1200 | upload calls per app, then 429 |
| `ORBIT_APP_ID`, `ORBIT_APP_NAME` | `demo`, `Demo app` | the one app |
| `ORBIT_RETENTION_DAYS` | 30 | recorded as `expires_at`; nothing is deleted yet |

To start over, stop the server and delete `server/data`.

## Upload API

`POST /v1/sessions/{id}/chunks/{seq}`: gzipped JSONL. `seq` starts at 1. Required: `X-Orbit-Key`,
`Content-Encoding: gzip`, `X-Orbit-Sha256` (hex, of the compressed body). `X-Orbit-First-Ts` and `-Last-Ts`
are read from the records if absent. Limits: 1 MB compressed, 8 MB unpacked.

`POST /v1/sessions/{id}/end`: `{"lastSeq", "endedAt", "reason"}`. Any `reason` string is accepted.

| Answer | Meaning |
|---|---|
| 201 | stored |
| 200 | already had it |
| 409 | that chunk number holds different content, or the session ended with another `lastSeq` |
| 400 | bad request, hash mismatch, not gzip, or no records |
| 401 | bad key |
| 413 | too large |
| 429 | rate limited, with `Retry-After` |

## Read API

All need `Authorization: Bearer dev-read`, except the chunk links themselves. Times are in ms.

| Call | Returns |
|---|---|
| `GET /v1/sessions` | `{sessions, nextCursor}`, newest first |
| `GET /v1/sessions/{id}` | one session |
| `GET /v1/sessions/{id}/events` | `{events: [{ts, type, screen, eid, details}]}` |
| `GET /v1/sessions/{id}/findings` | `{findings: [{type, time, screen, detail}]}`, `time` from session start |
| `GET /v1/sessions/{id}/chunks` | `{chunks: [{seq, url, firstTs, lastTs, bytes}]}` |

A session: `{appId, id, appVersion, device, androidVersion, userId, startedAt, lastTs, endedAt, status,
lastSeq, bytes, crashCount, freezeCount, issueCount, screenCount}`.

- `status` is `recording`, `complete` or `incomplete`.
- `lastSeq` is the one from the end call, or the highest chunk received while there has been none.
- `bytes` is the compressed size. `screenCount` counts different screen names.
- `userId` comes from `userId` in the `meta` record, which the SDK does not send yet.

List filters: `appVersion`, `status`, `from`, `to` (start time, inclusive), `device` (part of the name, any
case), `screen` (exact name), `has` (`crash`, `freeze` or `issue`; repeat for all of several), `cursor`,
`limit` (50, at most 200).

Event types are `screen`, `tap`, `swipe`, `back`, `app`, `window`, `crash`, `freeze` and `js-error` (an error
inside a web page). `details` is the rest of the record; `eid` is null because records other than nodes have
none. A `freeze` includes its `freeze_end`: `ts` is the recovery, `details.dur` the whole duration, so
`ts - dur` is the start. If the app never recovered, `details.recovered` is false and `dur` is the time at
detection.

Chunk links are absolute, expire after 5 minutes, need no headers and give the gzip bytes as
`application/gzip` without `Content-Encoding`, so the browser unpacks them itself. A gap in `seq` means a
missing chunk: stop there.

## How it behaves

- A session appears once its first chunk arrives.
- `complete` needs the end call and chunks 1 to `lastSeq`. An `incomplete` session becomes complete if the
  rest arrives, and stays `incomplete` while chunks are still missing.
- Events are filled as each chunk is uploaded, before the answer.
- Findings come from `server/tools/analyze.js`, run in a separate thread once a session is complete or incomplete,
  and again if more data arrives. They cover chunks up to the first gap. `issueCount` is 0 until then. If the
  analyzer fails or takes over a minute, the session has no findings and the server logs why.

## Layout

| File | |
|---|---|
| `src/server.js` | HTTP API, session rules |
| `src/db.js` | database (SQLite); all SQL |
| `src/storage.js` | chunk files: `put` and `get` |
| `src/records.js` | what is read from a chunk |
| `src/analysis.js`, `src/analysis-worker.js` | findings |
| `tools/analyze.js` | the analyzer; also runs by hand |
| `scripts/` | round trip, and the client it shares with the tests |

Replace `db.js` or `storage.js` to move the data elsewhere; their methods are already async.

## Not done

Deleting old sessions, dashboard logins (one shared read key; chunk-list views are logged as user `dev`),
more than one app, and HTTPS.
