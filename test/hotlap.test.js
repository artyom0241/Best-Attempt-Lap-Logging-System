import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import { openStore } from '../src/store.js';
import { createHandler } from '../src/bot.js';
import { createApi } from '../src/http.js';

function fixture(t) {
  const store = openStore(':memory:');
  t.after(() => store.close());
  store.importCatalog({
    classes: [{ id: 10, name: 'Group A' }, { id: 20, name: 'Rally 2' }],
    cars: [
      { id: 1, class_id: 10, name: 'Legacy' },
      { id: 2, class_id: 20, name: 'Fabia' },
    ],
    tracks: [{ id: 1, name: 'Ouninpohja' }, { id: 2, name: 'Falstone' }],
  });
  store.seeUser('101', 'Driver');
  store.seeUser('102', 'Other driver');
  return store;
}

test('HTTP checks personal best and replaces time and replay together', async (t) => {
  const store = fixture(t);
  const server = createApi(store).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/api/hotlap`;
  const token = store.link('101');
  const otherToken = store.link('102');

  function headers(user, car, track) {
    return { authorization: `Bearer ${user}`, 'x-rsf-car-id': car, 'x-rsf-track-id': track };
  }
  function check(time, user = token, car = 1, track = 1) {
    return fetch(`${url}/check`, { method: 'POST', headers: {
      ...headers(user, car, track), 'x-rsf-time-ms': time,
    } });
  }
  function upload(time, byte, user = token, car = 1, track = 1) {
    const form = new FormData();
    form.set('time_ms', String(time));
    form.set('replay', new Blob([Buffer.alloc(50, byte)]), 'race.rpl');
    form.set('replay_ini', new Blob([`[Replay]\nTest=${byte}\n`]), 'race.ini');
    return fetch(url, { method: 'POST', headers: headers(user, car, track), body: form });
  }
  assert.equal((await check(900, 'wrong')).status, 401);
  assert.equal((await check(900, token, 99)).status, 422);
  assert.equal((await check(900)).status, 200);
  const initial = await upload(900, 1);
  assert.equal(initial.status, 201);
  const { id } = await initial.json();
  assert.equal((await check(900)).status, 409);
  assert.equal((await check(1000)).status, 409);
  assert.equal((await check(899)).status, 200);
  assert.equal((await upload(900, 2)).status, 409);
  assert.equal((await upload(1000, 3)).status, 409);
  assert.equal(store.replay(id).replay[0], 1);
  const concurrent = await Promise.all([upload(800, 4), upload(850, 5)]);
  assert.equal(concurrent[0].status, 201);
  assert.equal(store.best('101', 1, 1), 800);
  assert.equal(store.replay(id).replay[0], 4);
  assert.match(Buffer.from(store.replay(id).replay_ini).toString(), /Test=4/);

  assert.equal((await upload(1000, 6, token, 2)).status, 201);
  assert.equal((await upload(1100, 7, token, 1, 2)).status, 201);
  assert.equal((await upload(1200, 8, otherToken)).status, 201);
  assert.deepEqual(store.board(1, 0, 0, 0).map((run) => run.time_ms), [800, 1000, 1200]);
  assert.deepEqual(store.board(1, 10, 1, 0).map((run) => run.time_ms), [800, 1200]);
  assert.deepEqual(store.board(2, 0, 0, 0).map((run) => run.time_ms), [1100]);
  assert.equal(store.clearUser('101'), 3);
  assert.equal(store.replay(id), undefined);
  assert.equal(store.best('102', 1, 1), 1200);
  assert.equal((await check(1000)).status, 200);
  store.unlink('101');
  assert.equal((await check(1000)).status, 401);
});

test('Telegram search, filters, replay delivery and admin confirmation', async (t) => {
  const store = fixture(t);
  const { id } = store.save('102', 1, 1, 89123, Buffer.alloc(50, 1), Buffer.from('[Replay]'));
  const calls = [];
  const dispatch = createHandler(async (method, payload) => { calls.push({ method, payload }); },
    store, new Set(['101']));
  const from = (id) => ({ id, first_name: 'Rally driver' });
  const chat = (id) => ({ id, type: 'private' });
  const message = (id, text) => dispatch({ message: { from: from(id), chat: chat(id), text } });
  const callback = (id, data) => dispatch({ callback_query: {
    id: 'click', from: from(id), data, message: { chat: chat(id), message_id: 23 },
  } });

  await message(101, '/link');
  const link = calls.at(-1);
  assert.equal(link.method, 'sendDocument');
  assert.equal(link.payload.get('document').name, 'Fastest-Attempt-Plugin.token');
  assert.equal(store.authenticate((await link.payload.get('document').text()).trim()), '101');
  await message(101, '/rank');
  assert.match(calls.at(-1).payload.text, /выбери трассу/);
  await callback(101, 'pick:0:0:0:0:0');
  await message(101, 'ouNIN');
  const options = calls.at(-1).payload.reply_markup.inline_keyboard.flat();
  assert.ok(options.find((option) => option.text === 'Ouninpohja'));
  assert.ok(!options.find((option) => option.text === 'Falstone'));
  await callback(101, 'set:0:1:0:0:0:0');
  assert.match(calls.at(-1).payload.text, /1:29\.123/);
  await callback(101, 'b:1:20:2:0');
  assert.match(calls.at(-1).payload.text, /результатов нет/);
  await callback(101, `r:${id}`);
  assert.equal(calls.at(-2).payload.get('document').name, `hotlap-${id}.rpl`);
  assert.equal(calls.at(-1).payload.get('document').name, `hotlap-${id}.ini`);
  await callback(102, `delete:${id}:89123`);
  assert.ok(store.replay(id));
  await callback(101, `del:${id}`);
  assert.match(calls.at(-1).payload.text, /ID 102/);
  await callback(101, 'askclear:102');
  assert.ok(store.replay(id));
  await callback(101, 'clear:102');
  assert.equal(store.replay(id), undefined);
});
