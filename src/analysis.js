'use strict';
// Fills the findings table for finished sessions, one at a time
const path = require('path');
const { Worker } = require('worker_threads');

function analysisQueue({ db, storage, config, log }) {
  let running = null, again = false, closed = false;

  function run(chunks) {
    return new Promise((resolve, reject) => {
      const worker = new Worker(path.join(__dirname, 'analysis-worker.js'), {
        workerData: { chunks, maxBytes: config.maxAnalyzeBytes, maxChunkBytes: config.maxUnpackedBytes },
        resourceLimits: { maxOldGenerationSizeMb: 1024 },
      });
      const timer = setTimeout(() => { worker.terminate(); reject(new Error('analysis timed out')); }, config.analyzeTimeoutMs);
      worker.once('message', resolve);
      worker.once('error', reject);
      worker.once('exit', code => { clearTimeout(timer); reject(new Error('analysis stopped with code ' + code)); });
    });
  }

  async function analyze(s) {
    // Like the player, stop at the first gap
    const rows = await db.chunks(s.app_id, s.session_id);
    const chunks = [];
    for (const row of rows) {
      if (row.seq !== chunks.length + 1) break;
      chunks.push(await storage.get(row.storage_path));
    }
    let findings = [];
    if (chunks.length) {
      // A session that cannot be analysed is recorded as having no findings, rather than retried forever
      try { findings = await run(chunks); } catch (error) { log(`analysis of ${s.session_id} failed: ${error.message}`); }
    }
    await db.saveFindings(s.app_id, s.session_id, s.revision, findings);
  }

  async function drain() {
    do {
      again = false;
      for (const s of await db.sessionsToAnalyze()) {
        if (closed) return;
        await analyze(s);
      }
    } while (again && !closed);
  }

  return {
    // Call after anything that may have finished a session or added to a finished one
    kick() {
      if (closed) return;
      if (running) { again = true; return; }
      running = drain().catch(error => log('analysis: ' + error.stack)).finally(() => {
        running = null;
        if (again) this.kick();
      });
    },
    async idle() {
      while (running) await running;
    },
    async close() {
      closed = true;
      await this.idle();
    },
  };
}

module.exports = { analysisQueue };
