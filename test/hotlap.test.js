import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { openStore, readRsfCatalog } from '../src/store.js';
import { createHandler } from '../src/bot.js';
import { createApi } from '../src/http.js';

const driver = 'a'.repeat(32);
const otherDriver = 'b'.repeat(32);
const player = `rbr:${driver}`;
const otherPlayer = `rbr:${otherDriver}`;

test('bundled RSF catalog resolves a model, its class, and a track without a game directory', (t) => {
  const store = openStore(':memory:');
  t.after(() => store.close());
  const catalog = readRsfCatalog();
  store.importCatalog(catalog);

  const car = catalog.cars.find(({ id }) => id === 86);
  const group = catalog.classes.find(({ id }) => id === car.class_id);
  assert.equal(store.routeExists(car.id, 517), true);
  const { id } = store.save(player, 'RBR driver', car.id, 517, 9000, Buffer.alloc(50), null);
  const result = store.replay(id);
  assert.equal(result.car, 'Peugeot 106 Rallye S20 GrpA');
  assert.equal(result.class, group.name);
  assert.equal(result.track, 'Bayanbulak-Pegasus 2');
});

function fixture(t, path = ':memory:') {
  const store = openStore(path);
  t.after(() => store.close());
  store.importCatalog({
    classes: [{ id: 10, name: 'Group A' }, { id: 20, name: 'Rally 2' }],
    cars: [
      { id: 1, class_id: 10, name: 'Legacy' },
      { id: 2, class_id: 20, name: 'Fabia' },
    ],
    tracks: [{ id: 1, name: 'Ouninpohja' }, { id: 2, name: 'Falstone' }],
  });
  return store;
}

test('HTTP accepts unlinked drivers and atomically replaces only personal bests', async (t) => {
  const store = fixture(t);
  const server = createApi(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/hotlap`;

  function headers(user, car, track) {
    return { 'x-rbr-driver-id': user, 'x-rsf-car-id': car, 'x-rsf-track-id': track };
  }
  function check(time, user = driver, car = 1, track = 1) {
    return fetch(`${url}/check`, { method: 'POST', headers: {
      ...headers(user, car, track), 'x-rsf-time-ms': time,
    } });
  }
  function upload(time, byte, user = driver, car = 1, track = 1, name = 'Гонщик') {
    const form = new FormData();
    form.set('time_ms', String(time));
    form.set('driver_name', name);
    form.set('replay', new Blob([Buffer.alloc(50, byte)]), 'race.rpl');
    form.set('replay_ini', new Blob([`[Replay]\nTest=${byte}\n`]), 'race.ini');
    return fetch(url, { method: 'POST', headers: headers(user, car, track), body: form });
  }
  assert.equal((await check(900, 'wrong')).status, 400);
  assert.equal((await check(900, driver, 99)).status, 422);
  assert.equal((await check(900)).status, 200);
  const initial = await upload(900, 1);
  assert.equal(initial.status, 201);
  const { id } = await initial.json();
  assert.equal((await check(900)).status, 409);
  assert.equal((await check(1000)).status, 409);
  assert.equal((await check(899)).status, 200);
  assert.equal((await upload(900, 2, driver, 1, 1, 'Changed name')).status, 409);
  assert.equal((await upload(1000, 3)).status, 409);
  assert.equal(store.replay(id).replay[0], 1);
  assert.equal(store.replay(id).player, 'Гонщик');
  const concurrent = await Promise.all([upload(800, 4), upload(850, 5)]);
  assert.equal(concurrent[0].status, 201);
  assert.equal(store.best(player, 1, 1), 800);
  assert.equal(store.replay(id).replay[0], 4);
  assert.match(Buffer.from(store.replay(id).replay_ini).toString(), /Test=4/);

  assert.equal((await upload(1000, 6, driver, 2)).status, 201);
  assert.equal((await upload(1100, 7, driver, 1, 2)).status, 201);
  assert.equal((await upload(1200, 8, otherDriver)).status, 201);
  assert.deepEqual(store.board(1, 0, 0, 0).map((run) => run.time_ms), [800, 1000, 1200]);
  assert.deepEqual(store.board(1, 10, 1, 0).map((run) => run.time_ms), [800, 1200]);
  assert.deepEqual(store.board(2, 0, 0, 0).map((run) => run.time_ms), [1100]);
  assert.equal(store.clearUser(player), 3);
  assert.equal(store.replay(id), undefined);
  assert.equal(store.best(otherPlayer, 1, 1), 1200);
  assert.equal((await check(1000)).status, 200);
});

test('previous SQLite user schema accepts new drivers and preserves legacy rankings', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rbr-legacy-db-'));
  const path = join(directory, 'hotlaps.sqlite');
  const old = new DatabaseSync(path);
  old.exec(`CREATE TABLE users(id TEXT PRIMARY KEY, name TEXT NOT NULL, token_hash TEXT UNIQUE) STRICT;
    INSERT INTO users VALUES ('102', 'Old driver', 'old-hash');`);
  old.close();
  const store = fixture(t, path);
  t.after(() => {
    for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
    rmdirSync(directory);
  });
  store.save('102', 'Old driver', 1, 1, 9000, Buffer.alloc(50), null);
  store.save(otherPlayer, 'RBR driver', 1, 1, 10000, Buffer.alloc(50), null);
  assert.deepEqual(store.board(1, 0, 0, 0).map(({ player: name }) => name), ['Old driver', 'RBR driver']);
});

test('unregistered Telegram viewers can search and filter while moderation stays admin-only', async (t) => {
  const store = fixture(t);
  const { id } = store.save(otherPlayer, 'Driver', 1, 1, 89123,
    Buffer.alloc(50, 1), Buffer.from('[Replay]'));
  const calls = [];
  const dispatch = createHandler(async (method, payload) => { calls.push({ method, payload }); },
    store, new Set(['101']));
  const from = (id) => ({ id, first_name: 'Rally driver' });
  const chat = (id) => ({ id, type: 'private' });
  const message = (id, text) => dispatch({ message: { from: from(id), chat: chat(id), text } });
  const callback = (id, data) => dispatch({ callback_query: {
    id: 'click', from: from(id), data, message: { chat: chat(id), message_id: 23 },
  } });

  await message(102, '/rank');
  assert.match(calls.at(-1).payload.text, /выбери трассу/);
  await callback(102, 'pick:0:0:0:0:0');
  await message(102, 'ouNIN');
  const options = calls.at(-1).payload.reply_markup.inline_keyboard.flat();
  assert.ok(options.find((option) => option.text === 'Ouninpohja'));
  assert.ok(!options.find((option) => option.text === 'Falstone'));
  await callback(102, 'set:0:1:0:0:0:0');
  assert.match(calls.at(-1).payload.text, /1:29\.123/);
  assert.equal(calls.at(-1).payload.reply_markup.inline_keyboard.length, 1);
  await callback(102, 'b:1:20:2:0');
  assert.match(calls.at(-1).payload.text, /результатов нет/);
  await callback(102, `delete:${id}:89123`);
  assert.ok(store.replay(id));
  await callback(101, `del:${id}`);
  assert.ok(calls.at(-1).payload.text.includes(otherPlayer));
  await callback(101, `askclear:${otherPlayer}`);
  assert.ok(store.replay(id));
  await callback(101, `clear:${otherPlayer}`);
  assert.equal(store.replay(id), undefined);
});
