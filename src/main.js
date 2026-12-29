'use strict';
const { config } = require('./config');
const { createServer } = require('./server');

async function main() {
  const settings = config();
  const app = await createServer(settings);
  const port = await app.listen();
  console.log(`Orbit server on http://${settings.host}:${port}, data in ${settings.dataDir}`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => app.close().then(() => process.exit(0)));
}

main().catch(error => {
  console.error(error.code === 'EADDRINUSE' ? 'The port is already in use.' : error);
  process.exit(1);
});
