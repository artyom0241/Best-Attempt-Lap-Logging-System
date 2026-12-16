import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { openStore, readRsfCatalog } from './store.js';
import { createApi } from './http.js';
import { pollTelegram } from './bot.js';

const file = resolve(process.env.HOTLAP_DB || 'data/hotlaps.sqlite');
const root = resolve(process.env.RSF_DIR || '..');
mkdirSync(dirname(file), { recursive: true });
const store = openStore(file);
store.importCatalog(readRsfCatalog(root));

const server = createApi(store);
const stop = new AbortController();
const token = process.env.TELEGRAM_BOT_TOKEN?.trim();
const admins = new Set((process.env.TELEGRAM_ADMIN_IDS ?? '').split(/[\s,]+/).filter(Boolean));
const bot = token && pollTelegram(token, store, admins, stop.signal).catch((error) => {
  if (!stop.signal.aborted) {
    console.error('Telegram:', error.message);
    process.exitCode = 1;
    stop.abort();
    server.close(() => store.close());
  }
});
if (!token) console.log('TELEGRAM_BOT_TOKEN не задан. Запущен только HTTP API.');
server.listen(3000, '127.0.0.1', () => console.log('Hotlap API: http://localhost:3000/api/hotlap'));

for (const event of ['SIGINT', 'SIGTERM']) {
  process.once(event, () => {
    stop.abort();
    server.close(async () => {
      await bot;
      store.close();
    });
  });
}
