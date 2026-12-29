# Orbit Server: Core Architecture and Operating Guide

This document describes how the server currently works, based on its implementation. It is intended as a
standalone briefing for an engineer or an LLM that does not have the source code open. Where behavior is
unfinished or intentionally limited, that is called out explicitly.

## 1. What this service does

Orbit Server is a small Node.js HTTP service that accepts session recordings from an Orbit SDK, stores the
original compressed chunks and an indexed representation of their records, then exposes sessions, events,
findings, and short-lived download links to a dashboard.

The service has two distinct persistence layers:

1. **SQLite metadata and indexes**: sessions, chunk metadata, normalized events, findings, and access-log
   entries are in `orbit.db`.
2. **Original upload bytes**: each accepted gzip chunk is retained as a `.jsonl.gz` file below the data
   directory. Read clients can reconstruct the exact original JSONL by downloading and decompressing chunks in
   sequence.

The project is CommonJS JavaScript and requires Node.js 24 or later. It has no third-party package
dependencies; it uses Node's built-in HTTP, worker-thread, compression, crypto, filesystem, and SQLite APIs.

## 2. Process startup and configuration

`npm start` runs `src/main.js`. Startup:

1. Reads environment variables via `src/config.js`.
2. Creates or opens `<dataDir>/orbit.db` and creates the schema if needed.
3. Creates `<dataDir>/chunks` as the root of file-backed chunk storage.
4. Stores the configured app record. Upload credentials are stored as a SHA-256 hash, not plaintext.
5. Starts an initial idle-session sweep and the periodic sweep timer.
6. Listens on the configured host and port.

Default address: `http://127.0.0.1:8080`. Binding to loopback is deliberate for local development. The service
does not load a `.env` file itself; environment variables must be set by the shell or the process manager.

| Environment variable | Default | Meaning |
|---|---:|---|
| `ORBIT_HOST` | `127.0.0.1` | HTTP bind address |
| `ORBIT_PORT` | `8080` | HTTP port |
| `ORBIT_DATA_DIR` | `server/data` | Root for SQLite and chunk files; resolved to an absolute path |
| `ORBIT_APP_ID` | `demo` | ID assigned to this server's single configured app |
| `ORBIT_APP_NAME` | `Demo app` | Human-readable app name stored in SQLite |
| `ORBIT_UPLOAD_KEY` | `dev-key` | Shared secret required for upload/end requests |
| `ORBIT_READ_KEY` | `dev-read` | Shared secret for dashboard read requests |
| `ORBIT_CORS_ORIGINS` | `http://localhost:5173` | Comma-separated exact allowed origins |
| `ORBIT_PUBLIC_URL` | empty | Base URL used when constructing chunk download links; otherwise request Host is used |
| `ORBIT_URL_SECRET` | random per process | HMAC key for signed chunk URLs; set to keep signatures valid across restarts |
| `ORBIT_URL_TTL_MS` | `300000` (5 min) | Lifetime of signed chunk links |
| `ORBIT_IDLE_MS` | `1800000` (30 min) | Time without a received chunk before a recording session becomes incomplete |
| `ORBIT_SWEEP_MS` | `30000` (30 sec) | Period between idle-session sweeps |
| `ORBIT_RETENTION_DAYS` | `30` | Stored as expiration metadata; no deletion job currently uses it |
| `ORBIT_RATE_PER_MINUTE` | `1200` | Upload/end token-bucket rate per app |
| `ORBIT_MAX_CHUNK_BYTES` | `1048576` (1 MiB) | Maximum compressed upload body |
| `ORBIT_MAX_UNPACKED_BYTES` | `8388608` (8 MiB) | Maximum output when decompressing one uploaded chunk |
| `ORBIT_MAX_ANALYZE_BYTES` | `134217728` (128 MiB) | Maximum combined uncompressed data analyzed for a session |
| `ORBIT_ANALYZE_TIMEOUT_MS` | `60000` (60 sec) | Analysis worker timeout |

The default upload/read keys are development values, not production credentials. Replace them before exposing
the service to an untrusted network.

## 3. Upload input format

### 3.1 Chunk request

Each chunk is uploaded as:

```text
POST /v1/sessions/{sessionId}/chunks/{seq}
```

The body is the **gzip-compressed original bytes** of a UTF-8 JSON Lines (JSONL/NDJSON) file. Each non-empty
line is expected to contain one JSON object. The service stores the compressed bytes without rewriting them.
The server does not require chunks to arrive in sequence order.

Required headers:

| Header | Value |
|---|---|
| `X-Orbit-Key` | Configured upload key |
| `Content-Encoding` | Exactly `gzip` |
| `X-Orbit-Sha256` | 64 hexadecimal characters: SHA-256 of the compressed request body |

Optional headers:

| Header | Value |
|---|---|
| `X-Orbit-First-Ts` | Whole-number timestamp in milliseconds |
| `X-Orbit-Last-Ts` | Whole-number timestamp in milliseconds |
| `X-Orbit-Dropped` | Optional SDK diagnostic; nonzero values are logged, not stored as session data |
| `Content-Type`, `X-Orbit-Sdk`, `X-Orbit-Format` | May be supplied by clients; not used to select parsing behavior |

If first/last timestamp headers are absent, they are derived from valid record timestamps in the chunk.
Each supplied timestamp header is validated independently and takes precedence over its corresponding value
derived from records. The server does not check that first timestamp is less than or equal to last timestamp.
Timestamps must be safe, nonnegative JavaScript integers no greater than `8.64e15` (the maximum Date value).
The chunk sequence must be an integer from 1 through 100,000. Session IDs must match
`[A-Za-z0-9_-]{1,64}`.

### 3.2 End-of-session request

```text
POST /v1/sessions/{sessionId}/end
Content-Type: application/json

{"lastSeq": 3, "endedAt": 1798308000000, "reason": "background"}
```

`lastSeq` is a safe integer from 0 to 100,000. `endedAt` is a valid timestamp in milliseconds. `reason` is
optional and, if it is a string, is truncated to 100 characters. Other JSON properties are ignored. This
request can arrive before all chunks, or even before the first chunk.

### 3.3 Records recognized inside the JSONL stream

The parser processes each line independently:

- Blank lines are ignored.
- Invalid JSON lines (including a possibly truncated final line) are skipped.
- Only JSON objects with a string property `t` count as records.
- A valid record timestamp is an integer in the supported timestamp range.
- A known non-meta event without a valid `ts` counts as a record but is not indexed as an event. A `meta`
  record still contributes its non-time metadata when `ts` is absent or invalid.
- Valid JSON records of unknown type count as records but do not become indexed events.
- A chunk is rejected as empty only if no usable `{...,"t":"string"}` record is found.

Record types understood by the indexer:

| `t` | What is indexed |
|---|---|
| `meta` | Supplies session/app/device metadata. Its timestamp is indexed internally to preserve session start time, but it is excluded from the public event list. |
| `screen` | Screen event; `name` becomes the event's `screen` value. |
| `tap`, `swipe`, `back`, `app`, `window`, `crash` | Event type plus the rest of the record stored as JSON `details`. |
| `freeze` | Freeze event; the rest of the record, including fields such as `id`, `dur`, and `stack`, is retained in `details`. |
| `freeze_end` | Indexed internally and paired with its matching `freeze` for public event output and freeze analysis. |
| `web` | Only nested web events with `type === 5`, `data.tag === "js-error"`, and a valid nested timestamp are promoted to `js-error` events. Their message/location text is limited to 500 characters. |

For regular events, `eid` is retained if it is a nonempty string, truncated to 200 characters. Screen names and
metadata strings are also limited to 200 characters. `meta` reads:

- `app.version` -> `appVersion`
- `device.manufacturer` and `device.model` -> combined `device` string
- `device.android` -> `androidVersion`
- `userId` -> `userId`
- `ts` -> explicit session start time when valid

Metadata values from an arriving meta record replace the stored value only when the newly parsed value is
non-null. Until a meta timestamp is available, the earliest chunk timestamp is used as the session start.

### 3.4 JSONL record shapes observed by the server and analyzer

The stream is a sequence of independent JSON objects, one per line. A typical line has a `t` type discriminator,
usually a millisecond `ts`, and type-specific properties:

```jsonl
{"t":"meta","v":12,"ts":1798279200000,"sessionId":"s-123","app":{"package":"com.example.app","version":"1.2"},"device":{"manufacturer":"Google","model":"Pixel 8","android":"16"}}
{"t":"screen","ts":1798279200100,"name":"login"}
{"t":"tap","ts":1798279200200,"x":140,"y":420,"target":12,"targetLayer":0,"targetType":"button","long":false}
{"t":"swipe","ts":1798279200300,"x1":300,"y1":700,"x2":300,"y2":250}
{"t":"back","ts":1798279200400}
{"t":"app","ts":1798279200500,"state":"background"}
{"t":"window","ts":1798279200600,"kind":"dialog","gone":false,"l":1}
{"t":"crash","ts":1798279200700,"error":"java.lang.IllegalStateException","message":"Example","stack":["Example.kt:42"]}
{"t":"freeze","ts":1798279203000,"id":1,"dur":2000,"stack":["Example.kt:42"]}
{"t":"freeze_end","ts":1798279206000,"id":1,"dur":5000}
```

These are illustrative shapes, not a strict schema enforced by the upload endpoint. The implementation only
requires each accepted line to parse as an object with string `t`; type-specific field validation is limited.
The `v` field is not used to select a parser. Unknown record types are retained in the original chunk file but
not indexed as events.

Fields used by the current implementation:

| Record | Fields read by the server/analyzer |
|---|---|
| `meta` | `ts`, `sessionId`, `app.package`, `app.version`, `device.manufacturer`, `device.model`, `device.android`, `userId`. The service extracts only the metadata documented above; the standalone analyzer also uses `sessionId`, `app`, and `device` in its report. |
| `screen` | `ts`, `name` |
| `tap` | `ts`, `x`, `y`, `target`, `targetLayer`, `targetType`, `long`; the analyzer uses coordinates/target to infer what was tapped and whether it likely received a response. |
| `swipe` | `ts`, `x1`, `y1`, `x2`, `y2` |
| `back` | `ts` |
| `app` | `ts`, `state` |
| `window` | `ts`, `kind`, `gone`, `l` |
| `crash` | `ts`, `error`, `message`, `stack` |
| `freeze` | `ts`, `id`, `dur`, `stack` |
| `freeze_end` | `ts`, `id`, `dur`; `id` pairs it with the corresponding freeze |
| `full` | `ts`, `nodes` array; used by analysis to establish a complete visible-element state |
| `diff` | `ts`, `remove`, `add`, `update` arrays; used by analysis to change the current visible-element state |
| `web` | `events` array with nested `type`, `timestamp`, and `data`; see below |

For `full` and `diff`, the analyzer keys a node using layer `l` and node `id`. It reads fields including `p`
(parent ID), `type`, `x`, `y`, `w`, `h`, `text`, `checked`, `dis` (disabled), `cd`, `eid`, `nm`, `tag`,
`click`, and `len`. A node may look like:

```json
{"l":0,"id":12,"p":4,"type":"button","x":80,"y":380,"w":240,"h":64,"text":"Continue","click":true,"dis":false}
```

The analyzer expects a full snapshot in `nodes`; for a diff it expects `remove` entries with node layer/ID and
`add`/`update` entries containing node objects. These arrays and fields are not validated by the HTTP ingest
parser. `full` and `diff` are not exposed as ordinary API events, but the analyzer reads them from the original
stored JSONL.

The `web` record's `events` is an array. The server promotes entries shaped like
`{"type":5,"timestamp":1798279200700,"data":{"tag":"js-error","payload":{"message":"...","where":"..."}}}`
to public `js-error` events. The analyzer additionally treats nested type `4` as a page load and type `3` with
`data.source === 0` as a visible page change; a type `4` entry may contain `data.href`. Nested web-event
structures are also not schema-validated.

For indexed ordinary events, public `details` contains the original event properties other than `t`, `ts`,
and `eid` (so fields such as `name` remain in `details` as well as being used to set a screen event's
`screen`). `meta` is the exception: it is not exposed as a public event.

**Privacy/storage note:** the analyzer's human-readable output avoids recording typed input values and reports
input lengths, but the upload layer stores original gzip bytes unchanged. The service does not scrub or redact
the input stream before persisting it. The SDK should avoid putting secrets or raw typed values in records if
they must not be retained.

## 4. Request validation, authentication, and response behavior

The upload key is checked by hashing the supplied key and comparing it to the configured app's stored hash.
Upload and end requests share a per-app token bucket. A bucket starts with `ratePerMinute` tokens and
replenishes continuously at that many tokens per 60 seconds. Exceeding it returns `429` and a `Retry-After`
header.

Chunks have a per-session in-process lock. It prevents concurrent requests from both treating the same
`(app, session, seq)` as new. If that chunk sequence already exists:

- Same compressed-body hash: `200 {"stored":true,"duplicate":true}`; no new DB events or bytes are added.
- Different compressed-body hash: `409`; the first stored content is retained.

The server verifies the compressed-body SHA-256, then decompresses with the configured output limit, parses
records, writes the original compressed file, and commits the chunk/event/session changes in a SQLite
transaction. The file write precedes the database transaction, so an exceptional database failure after the
file write could leave an unreferenced file.

Common error status codes:

| Status | Meaning |
|---|---|
| `400` | Invalid IDs/sequence/timestamps, incorrect headers/hash, invalid gzip, invalid end JSON, or no usable records |
| `401` | Missing/incorrect upload key or read bearer token |
| `403` | Invalid or expired signed chunk URL |
| `404` | Unknown route/session/chunk |
| `409` | Different data for an existing chunk sequence, or conflicting repeated end request |
| `413` | Compressed or decompressed size limit exceeded |
| `429` | Upload rate limit exceeded |
| `500` | Unexpected server-side error; details are logged, response body is generic |

Successful write responses:

| Request outcome | Status | JSON body |
|---|---:|---|
| New chunk stored | `201` | `{"stored":true}` |
| Same chunk/hash already stored | `200` | `{"stored":true,"duplicate":true}` |
| New end marker recorded | `201` | `{"ended":true}` |
| Same end marker already recorded | `200` | `{"ended":true,"duplicate":true}` |

The upload key and rate limit are checked before the chunk body is read. Consequently, an authenticated
request that later fails validation or has a duplicate chunk has already consumed a rate-limit token.

JSON responses include `Cache-Control: no-store`. The server sets `X-Content-Type-Options: nosniff`. CORS
reflects an origin only if it exactly matches the configured allowlist. The preflight route advertises GET,
Authorization, and Content-Type; it does not advertise POST as a cross-origin browser method.

## 5. Session lifecycle and ordering rules

The server considers a session identified by `(app_id, session_id)`. A row can be created by an end request
before any chunk exists, but sessions are hidden from read APIs until at least one chunk has arrived.

`status` transitions:

- **recording**: initial state after the first chunk or an end request; a session stays recording while the
  end marker is absent or expected chunks are missing and it has not timed out.
- **complete**: an end request exists and every sequence from 1 through `lastSeq` exists.
- **incomplete**: at least one chunk has arrived, status is still recording, and no chunk has arrived for
  `idleMs`. It may later become complete when the end request and all missing chunks are present.

An end request is idempotent if `lastSeq` matches the first one; a different `lastSeq` returns `409`. Status
completion depends on receiving chunks `1..lastSeq`; gaps remain gaps even when later sequence numbers are
present. The highest received sequence is tracked separately from the end request's expected last sequence.
The public `lastSeq` is the end-request value when present; otherwise it is the highest received sequence.

Session start time is the meta record's timestamp when present, otherwise the minimum chunk `first_ts`.
`lastTs` is the maximum chunk `last_ts`. The stored chunk folder is selected when the session row is first
created: normally it is the first chunk's timestamp date, but if the end request creates the row first, it is
the end timestamp's date. All later chunks for that session keep using that folder.

## 6. Persistence: exactly what is stored and where

### 6.1 Filesystem

With the default data directory:

```text
server/data/
  orbit.db
  orbit.db-wal
  orbit.db-shm
  chunks/
    {appId}/
      {YYYY-MM-DD}/
        {sessionId}/
          {seq padded to 6 digits}.jsonl.gz
```

Example:

```text
server/data/chunks/demo/2026-12-26/s/000001.jsonl.gz
```

The gzip file is the original upload body. `storage.js` writes to a uniquely named temporary file, flushes it,
then renames it to the final path. Paths are resolved below the configured chunk root, and keys that escape
that root are rejected.

The `data/` directory can contain user/session content and is git-ignored. There is no automatic expiration
or deletion process at present.

### 6.2 SQLite durability

SQLite uses WAL journaling, `synchronous=FULL`, and a 5-second busy timeout. All SQL is in `src/db.js`.
Chunk metadata, indexed events, and session counters are committed together using an immediate transaction.
File bytes and SQLite rows are not one cross-resource transaction.

Schema overview (SQLite storage classes):

| Table | Contents and key |
|---|---|
| `apps` | `id TEXT` primary key, name, unique upload-key SHA-256, retention days. The configured app row is upserted at startup. |
| `sessions` | One row per `(app_id TEXT, session_id TEXT)`; metadata strings, lifecycle timestamps `INTEGER`, end sequence/reason, status `TEXT`, chunk/byte/event counters `INTEGER`, received time, analyzer revision markers, expiration timestamp. |
| `chunks` | One row per `(app_id, session_id, seq INTEGER)`; compressed content hash, first/last timestamps, compressed byte count, storage path, receive time. |
| `events` | One row per `(app_id, session_id, seq, line)`; timestamp, type, screen, eid, and JSON-serialized `details TEXT`. |
| `findings` | Analyzer output per session: type, session-relative time, screen, detail. |
| `access_log` | Read marker: dashboard user, session ID, viewed time. Chunk-list requests currently log user as literal `dev`. |

Indexes support newest-first session listing, screen filtering, and per-session findings lookups. A partial event
index covers screen events.

Column-level schema (all timestamps and counters are integer milliseconds/counts unless noted):

- `apps`: `id TEXT PRIMARY KEY`; `name TEXT NOT NULL`; `key_hash TEXT NOT NULL UNIQUE`; and
  `retention_days INTEGER NOT NULL`.
- `sessions`: `app_id TEXT NOT NULL`, `session_id TEXT NOT NULL` (composite primary key);
  nullable `app_version`, `device`, `android_version`, `user_id` (`TEXT`);
  `folder TEXT NOT NULL`; nullable `started_at`, `last_ts`, `ended_at`, `end_last_seq` (`INTEGER`);
  nullable `end_reason TEXT`; `status TEXT NOT NULL`; `last_seq`, `chunk_count`, `bytes`, `crash_count`,
  `freeze_count`, `issue_count`, `screen_count`, `received_at`, `revision`, and `analyzed_revision`
  (`INTEGER NOT NULL`, counters/revisions defaulting to zero where declared); nullable `expires_at INTEGER`.
- `chunks`: `app_id TEXT NOT NULL`, `session_id TEXT NOT NULL`, `seq INTEGER NOT NULL` (composite primary
  key); `sha256 TEXT NOT NULL`; nullable `first_ts`, `last_ts` (`INTEGER`); `bytes INTEGER NOT NULL`;
  `storage_path TEXT NOT NULL`; `received_at INTEGER NOT NULL`.
- `events`: `app_id TEXT NOT NULL`, `session_id TEXT NOT NULL`, `seq INTEGER NOT NULL`, `line INTEGER NOT NULL`
  (composite primary key); `ts INTEGER NOT NULL`; `type TEXT NOT NULL`; nullable `screen TEXT` and `eid TEXT`;
  `details TEXT NOT NULL` containing JSON. The `line` value is normally the source line number; promoted web
  subevents use fractional offsets to keep multiple subevents from one JSONL line distinct and ordered.
- `findings`: `app_id TEXT NOT NULL`, `session_id TEXT NOT NULL`, `type TEXT NOT NULL`, `time INTEGER NOT NULL`,
  nullable `screen TEXT` and `detail TEXT`.
- `access_log`: `dashboard_user TEXT NOT NULL`, `session_id TEXT NOT NULL`, `viewed_at INTEGER NOT NULL`.

The schema declares no foreign-key constraints. The `sessions_newest` index orders by
`started_at DESC, session_id DESC`; list pagination additionally orders/ties by `app_id`. `events_screen`
indexes `screen` only for rows whose type is `screen`; `findings_session` indexes `(app_id, session_id)`.

Session counters:

- `chunk_count`: number of unique stored chunk rows.
- `bytes`: sum of compressed chunk byte lengths.
- `last_seq`: highest received sequence.
- `crash_count`: number of indexed `crash` records.
- `freeze_count`: distinct freeze IDs; records without an ID are counted by `(seq,line)`.
- `screen_count`: distinct screen names in screen events.
- `issue_count`: number of currently stored analyzer findings.
- `revision`: incremented for every new chunk.
- `analyzed_revision`: revision represented by the last stored findings.

## 7. Read API

All read routes below require:

```http
Authorization: Bearer <ORBIT_READ_KEY>
```

The exception is the signed chunk-data URL, whose signature is its authorization.

### 7.1 List sessions

```text
GET /v1/sessions
```

Returns:

```json
{
  "sessions": [
    {
      "appId": "demo",
      "id": "session_id",
      "appVersion": "1.2",
      "device": "Google Pixel 8",
      "androidVersion": "16",
      "userId": null,
      "startedAt": 1798279200000,
      "lastTs": 1798279203000,
      "endedAt": null,
      "status": "recording",
      "lastSeq": 2,
      "bytes": 2345,
      "crashCount": 0,
      "freezeCount": 0,
      "issueCount": 0,
      "screenCount": 2
    }
  ],
  "nextCursor": null
}
```

Nullable metadata/timestamps are JSON `null`; time and counters are numbers. Sessions are sorted newest first.
Only sessions with at least one chunk are listed. Query parameters:

| Parameter | Type/behavior |
|---|---|
| `appVersion` | Exact string match |
| `status` | `recording`, `complete`, or `incomplete` |
| `from`, `to` | Millisecond timestamps; inclusive bounds on `startedAt` |
| `device` | Case-insensitive substring match; `%`, `_`, and backslash are escaped as literals |
| `screen` | Exact screen-name match |
| `has` | `crash`, `freeze`, or `issue`; repeat it or use comma-separated values. All supplied conditions must match. |
| `limit` | Integer, default 50, clamped to 1..200 |
| `cursor` | Opaque base64url cursor from `nextCursor` |

Cursor contents are an encoded `[started_at, app_id, session_id]` tuple used for stable keyset pagination.
Malformed cursors return `400`.

### 7.2 One session

```text
GET /v1/sessions/{sessionId}
```

Returns one object with the same fields as an entry in `sessions`. The read API looks up by session ID alone
and chooses the first matching app row; the current deployment is configured for one app.

### 7.3 Events

```text
GET /v1/sessions/{sessionId}/events
```

Returns `{"events":[...]}`. Each event has:

```json
{"ts":1798279201000,"type":"tap","screen":"login","eid":null,"details":{"x":20,"y":30}}
```

`ts` is epoch milliseconds. `type` is a string; `screen` and `eid` are nullable strings; `details` is an
object reconstructed from the JSON stored at ingestion. The current screen is carried forward from the most
recent screen event. A `freeze_end` is not emitted separately: when its matching freeze exists, it updates
that `freeze` event with the recovery timestamp, whole `dur`, and `recovered: true`. A freeze with an `id` and
no matching end is exposed with `recovered: false`; an unmatched `freeze_end` is omitted. A freeze with no
`id` is not paired and does not receive a `recovered` field. Events are ordered by timestamp and then source
chunk/line before timeline mapping.

### 7.4 Findings

```text
GET /v1/sessions/{sessionId}/findings
```

Returns `{"findings":[...]}`. Each finding has string `type`, numeric `time` in milliseconds since session
start, string `screen` (may be empty), and string `detail`. Before analysis has run, the list is empty.

### 7.5 Chunk manifest and signed chunk bytes

```text
GET /v1/sessions/{sessionId}/chunks
```

Returns:

```json
{
  "chunks": [
    {
      "seq": 1,
      "url": "http://127.0.0.1:8080/v1/chunk-data/demo/session_id/1?expires=...&sig=...",
      "firstTs": 1798279200000,
      "lastTs": 1798279201000,
      "bytes": 1234
    }
  ]
}
```

Each manifest URL serves:

```text
GET /v1/chunk-data/{appId}/{sessionId}/{seq}?expires={milliseconds}&sig={signature}
```

The route returns `404` if the signature is valid but that chunk does not exist.

The signed URL has an expiration timestamp and HMAC-SHA-256 signature over the URL path plus `?{expires}`.
It can be fetched without headers and returns the original gzip bytes with `Content-Type: application/gzip`;
there is deliberately no `Content-Encoding` response header. The browser/client must decompress it. The URL
expires after `urlTtlMs`; if no fixed `ORBIT_URL_SECRET` is configured, process restart invalidates existing
links. The manifest read is recorded in `access_log` with user `dev`.

To reassemble a session, fetch chunk URLs in ascending `seq`, stop at the first missing sequence, gunzip each
response, and concatenate the bytes. This recovers the original JSONL stream byte-for-byte when all chunks
are present.

The read-session object intentionally omits the stored end `reason`; it exposes `endedAt` and status but not
the end-reason text.

## 8. Findings pipeline

The analyzer is `tools/analyze.js`. The HTTP server runs it through `src/analysis.js` and
`src/analysis-worker.js`, not on the main event-loop thread.

1. Uploading a chunk increments the session revision. The end handler or idle sweep may move the session out
   of `recording`; these paths kick the analysis queue.
2. Only sessions with chunks, a non-recording status, and `revision !== analyzed_revision` are queued.
3. Chunks are read in sequence starting at 1. Analysis stops at the first sequence gap, just like playback.
4. The worker gunzips the chunk buffers, enforces per-chunk and total analyzed-size limits, parses JSONL, and
   runs deterministic rules over the records.
5. Findings are replaced as a set in SQLite and the analyzed revision is saved. A later chunk for a finished
   session causes findings to be recomputed.

The analyzer identifies possible interaction problems, not confirmed defects. Its rules include crashes,
freezes, JavaScript errors, visible error messages, taps on disabled elements, controls with no visible response
within 2.5 seconds, slow responses over 2 seconds, repeated nearby taps, quick returns to a previous screen,
repeatedly cleared fields, and edited forms left without a likely submit action. It reconstructs element state
from `full`/`diff` records and reports input lengths/edits, not typed values.

More precisely, the current heuristics use these cutoffs:

- A tap is considered answered by a visible-content change, screen transition, non-activity window change, or
  qualifying web-page change no later than 2.5 seconds after it.
- A response later than 2 seconds is reported as slow when the target is not an input and the tap did not
  coincide with a detected freeze/crash.
- A tap on an identified disabled element is reported separately. An unanswered tap is reported only for an
  identified non-input control and is suppressed if a crash or freeze overlaps the response window.
- A repeated-tap group has at least three consecutive taps, each less than 2 seconds from its predecessor and
  within 60 coordinate units of the group's first tap.
- A quick return is an `A -> B -> A` screen sequence where the middle visit lasts under 3 seconds.
- An input field is considered repeatedly cleared when its observed length changes from nonzero to zero more
  than once. A form-left finding is based on observed input-length edits and absence of a likely button/text
  submit tap around the last edit; it does not inspect the actual typed value.
- Visible text matching `error`, `failed`, `failure`, `invalid`, `incorrect`, `wrong`, `unable`, `declined`,
  `denied`, `expired`, `not available`, `try again`, or `went wrong` (case-insensitive word matching) is
  reported once per screen/text combination; the reported text is capped at 120 characters.

The worker has a configurable timeout and a 1,024 MiB V8 old-generation memory limit. Analyzer errors/timeouts
are logged and result in an empty findings set for that revision rather than taking down the HTTP server.
Because the revision is marked analyzed, it is not retried automatically until another chunk changes the
revision. Findings are therefore heuristic and may be empty while the session is recording or if analysis
fails.

HTTP finding entries are `{type, time, screen, detail}`. `time` is the rounded millisecond offset from the
session's earliest timed record; `type` is truncated to 100 characters, `screen` to 200, and `detail` to
1,000. The standalone JSON report is richer: each analyzed session contains `session`, `file`, ISO `startedAt`,
`durationMs`, `app`, `device`, the screen-name `journey`, a per-screen `{visits, ms}` map, tap count, an
`issues` array with relative `at` times, and a `timeline` array with relative `at`, screen, and human-readable
text.

The analyzer can also be run directly on local JSONL files:

```text
node tools/analyze.js <session.jsonl> [more.jsonl ...] [--out <folder>]
```

It writes `analysis.md` and `analysis.json` to `--out`, or to the directory containing the first input file.
No external service is contacted.

## 9. Error handling and operational details

- Unexpected request errors are logged with method, path, and stack; clients receive `{"error":"server error"}`
  with status 500.
- Validation errors return `{"error":"<message>"}` and their corresponding 4xx status.
- If an error occurs before the request body is fully consumed, the server discards it and closes that
  connection after responding.
- The HTTP request timeout is 60 seconds.
- The idle sweep runs at startup and periodically. It only changes sessions currently in `recording` that
  have at least one chunk and whose most recent chunk is older than `idleMs`.
- Graceful SIGINT/SIGTERM closes HTTP connections, waits for analysis to settle, and closes SQLite.
- `expires_at` is recorded but not enforced. There is no retention cleanup, multi-user access control, per-user
  dashboard login, TLS termination, or production-ready secret management in this proof of concept.

## 10. Repository components and local workflows

| Path | Responsibility |
|---|---|
| `src/main.js` | Process entry point, configuration, listen and shutdown |
| `src/config.js` | Environment configuration and defaults |
| `src/server.js` | HTTP routes, validation, auth, rate limiting, lifecycle orchestration |
| `src/records.js` | JSONL line parsing, record normalization, and metadata extraction |
| `src/db.js` | SQLite schema and all database operations |
| `src/storage.js` | Atomic local file storage for gzip chunk bytes |
| `src/analysis.js` | Finished-session analysis queue and revision handling |
| `src/analysis-worker.js` | Worker-thread decompression and analysis invocation |
| `tools/analyze.js` | Heuristic session replay and findings generation |
| `scripts/client.js` | Example uploader, reader, and byte-for-byte downloader |
| `scripts/roundtrip.js` | End-to-end local upload/read-back check |
| `test/server.test.js` | HTTP, validation, lifecycle, persistence, and analysis tests |

Commands from this directory:

```text
npm start
npm test
npm run roundtrip
```

`npm run roundtrip` defaults to a sample path outside this server directory. With no `--url`, it starts a
temporary server on a spare local port and removes the temporary data directory afterward. With `--url`, it
uploads to the existing server and leaves those sessions there.
