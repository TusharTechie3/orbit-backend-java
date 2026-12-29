'use strict';
const path = require('path');

const MB = 1024 * 1024;

function number(value, fallback) {
  const n = Number(value);
  return value !== undefined && value !== '' && Number.isFinite(n) ? n : fallback;
}

function config(env = process.env) {
  return {
    host: env.ORBIT_HOST || '127.0.0.1',
    port: number(env.ORBIT_PORT, 8080),
    dataDir: path.resolve(env.ORBIT_DATA_DIR || path.join(__dirname, '..', 'data')),
    appId: env.ORBIT_APP_ID || 'demo',
    appName: env.ORBIT_APP_NAME || 'Demo app',
    uploadKey: env.ORBIT_UPLOAD_KEY || 'dev-key',
    readKey: env.ORBIT_READ_KEY || 'dev-read',
    corsOrigins: (env.ORBIT_CORS_ORIGINS || 'http://localhost:5173').split(',').map(s => s.trim()).filter(Boolean),
    publicUrl: (env.ORBIT_PUBLIC_URL || '').replace(/\/+$/, ''),
    urlSecret: env.ORBIT_URL_SECRET || '',  // empty: a random one per run
    urlTtlMs: number(env.ORBIT_URL_TTL_MS, 5 * 60_000),
    idleMs: number(env.ORBIT_IDLE_MS, 30 * 60_000),
    sweepMs: number(env.ORBIT_SWEEP_MS, 30_000),
    retentionDays: number(env.ORBIT_RETENTION_DAYS, 30),
    ratePerMinute: number(env.ORBIT_RATE_PER_MINUTE, 1200),
    maxChunkBytes: number(env.ORBIT_MAX_CHUNK_BYTES, MB),
    maxUnpackedBytes: number(env.ORBIT_MAX_UNPACKED_BYTES, 8 * MB),
    maxAnalyzeBytes: number(env.ORBIT_MAX_ANALYZE_BYTES, 128 * MB),
    analyzeTimeoutMs: number(env.ORBIT_ANALYZE_TIMEOUT_MS, 60_000),
  };
}

module.exports = { config };
