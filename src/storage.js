'use strict';
// Chunk files. To move to object storage, provide the same two methods: put(key, buffer) and get(key).
const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');

function fileStorage(root) {
  const base = path.resolve(root);
  const file = key => {
    const full = path.resolve(base, key);
    if (!full.startsWith(base + path.sep)) throw new Error('storage key escapes the folder: ' + key);
    return full;
  };
  return {
    // Returns only once the whole object is on disk under its final name
    async put(key, buffer) {
      const target = file(key);
      await fs.mkdir(path.dirname(target), { recursive: true });
      const temp = `${target}.${crypto.randomUUID()}.tmp`;
      try {
        const handle = await fs.open(temp, 'w');
        try {
          await handle.writeFile(buffer);
          await handle.sync();
        } finally {
          await handle.close();
        }
        await fs.rename(temp, target);
      } finally {
        await fs.rm(temp, { force: true });
      }
    },
    get: key => fs.readFile(file(key)),
  };
}

module.exports = { fileStorage };
