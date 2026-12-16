import { setTimeout as delay } from 'node:timers/promises';
import { pageSize } from './store.js';

const button = (text, callback_data) => ({ text, callback_data });
const keyboard = (...rows) => ({ inline_keyboard: rows });
const label = (text, limit = 52) => Array.from(text).slice(0, limit).join('');
const fold = (text) => text.normalize('NFKD').toLowerCase();
const fields = ['track', 'class', 'car'];

function formatTime(ms) {
  const seconds = String(Math.floor(ms / 1000) % 60).padStart(2, '0');
  return `${Math.floor(ms / 60000)}:${seconds}.${String(ms % 1000).padStart(3, '0')}`;
}

export function createHandler(call, store, admins) {
  const search = new Map();
  const send = (chat_id, text, reply_markup) => call('sendMessage', { chat_id, text, reply_markup });
  const file = (chat, bytes, name, caption) => {
    const form = new FormData();
    form.set('chat_id', String(chat));
    form.set('document', new Blob([bytes]), name);
    if (caption) form.set('caption', caption);
    return call('sendDocument', form);
  };
  const present = async (chat, message, text, markup) => {
    if (!message) return send(chat, text, markup);
    try {
      return await call('editMessageText', {
        chat_id: chat, message_id: message, text, reply_markup: markup,
      });
    } catch (error) {
      if (!error.message.includes('message is not modified')) throw error;
    }
  };
  const encode = (filter) => [filter.track, filter.class, filter.car, filter.page].join(':');
  const boardButton = (title, filter) => button(title, `b:${encode(filter)}`);

  async function board(chat, message, filter, admin) {
    const { track, class: group, car, page } = filter;
    const trackName = store.choices('track', 0).find((item) => item.id === track)?.name;
    const groupName = store.choices('class', 0).find((item) => item.id === group)?.name;
    const carName = store.choices('car', group).find((item) => item.id === car)?.name;
    const lines = [
      trackName ? `Рейтинг · ${trackName}` : 'Рейтинг · выбери трассу',
      `Класс: ${groupName ?? 'все'} · машина: ${carName ?? 'все'}`,
    ];
    const keys = [[
      button('Трасса', `pick:0:${encode(filter)}`),
      button('Класс', `pick:1:${encode(filter)}`),
      button('Машина', `pick:2:${encode(filter)}`),
    ]];
    if (trackName) {
      const rows = store.board(track, group, car, page);
      if (!rows.length) lines.push('', 'На этой странице результатов нет.');
      for (const [i, run] of rows.slice(0, pageSize).entries()) {
        const rank = page * pageSize + i + 1;
        lines.push(`${rank}. ${formatTime(run.time_ms)} · ${label(run.player)} · ${label(run.car)} (${label(run.class)})`);
        const row = [button(`Реплей #${rank}`, `r:${run.id}`)];
        if (admin) row.push(button(`Удалить #${rank}`, `del:${run.id}`));
        keys.push(row);
      }
      const pages = [];
      if (page) pages.push(boardButton('←', { ...filter, page: page - 1 }));
      if (rows.length > pageSize) pages.push(boardButton('→', { ...filter, page: page + 1 }));
      if (pages.length) keys.push(pages);
    }
    return present(chat, message, lines.join('\n'), keyboard(...keys));
  }

  async function pick(chat, message, field, filter, term = '', page = 0) {
    const size = 8;
    const choices = store.choices(field, field === 'car' ? filter.class : 0)
      .filter(({ name }) => fold(name).includes(fold(term)));
    const keys = choices.slice(page * size, (page + 1) * size).map(({ id, name }) => [
      button(label(name), `set:${fields.indexOf(field)}:${id}:${encode(filter)}`),
    ]);
    if (field !== 'track') keys.unshift([button('Все', `set:${fields.indexOf(field)}:0:${encode(filter)}`)]);
    const pages = [];
    if (page) pages.push(button('←', `find:${page - 1}`));
    if ((page + 1) * size < choices.length) pages.push(button('→', `find:${page + 1}`));
    if (pages.length) keys.push(pages);
    keys.push([boardButton('К рейтингу', filter)]);
    return present(chat, message, choices.length
      ? 'Выбери вариант или пришли часть названия для поиска.'
      : 'Совпадений нет. Пришли другое название.', keyboard(...keys));
  }

  const initial = { track: 0, class: 0, car: 0, page: 0 };
  const decode = (values) => {
    const [track, group, car, page] = values.map(Number);
    if ([track, group, car, page].some((n) => !Number.isSafeInteger(n) || n < 0)) return initial;
    return { track, class: group, car, page };
  };

  return async function update({ message, callback_query: callback }) {
    const chat = message?.chat ?? callback?.message?.chat;
    const from = message?.from ?? callback?.from;
    if (chat?.type !== 'private' || !from) return;
    const id = String(from.id);
    const isAdmin = admins.has(id);
    const player = label(from.username ? `@${from.username}`
      : [from.first_name, from.last_name].filter(Boolean).join(' '), 80);
    store.seeUser(id, player);

    if (callback) {
      await call('answerCallbackQuery', { callback_query_id: callback.id });
      const [action, ...args] = (callback.data ?? '').split(':');
      const messageId = callback.message.message_id;
      if (action === 'b') {
        search.delete(id);
        return board(chat.id, messageId, decode(args), isAdmin);
      }
      if (action === 'pick') {
        const field = fields[Number(args[0])];
        if (!field) return;
        const filter = decode(args.slice(1));
        search.set(id, { field, filter, term: '', messageId });
        return pick(chat.id, messageId, field, filter);
      }
      if (action === 'find') {
        const state = search.get(id);
        const page = Number(args[0]);
        if (!state || state.messageId !== messageId || !Number.isSafeInteger(page) || page < 0) return;
        return pick(chat.id, messageId, state.field, state.filter, state.term, page);
      }
      if (action === 'set') {
        search.delete(id);
        const field = fields[Number(args[0])];
        const value = Number(args[1]);
        if (!field || !Number.isSafeInteger(value) || value < 0) return;
        const filter = decode(args.slice(2));
        filter[field] = value;
        filter.page = 0;
        if (field === 'class') filter.car = 0;
        return board(chat.id, messageId, filter, isAdmin);
      }
      if (action === 'r') {
        const run = store.replay(Number(args[0]));
        if (!run) return send(chat.id, 'Этот результат удалён.');
        const name = `hotlap-${run.id}`;
        await file(chat.id, run.replay, `${name}.rpl`,
          `${run.player} · ${run.track} · ${run.car} · ${formatTime(run.time_ms)}`);
        if (run.replay_ini) await file(chat.id, run.replay_ini, `${name}.ini`);
        return;
      }
      if (!isAdmin) return;
      if (action === 'del') {
        const run = store.replay(Number(args[0]));
        if (!run) return send(chat.id, 'Этот результат уже удалён.');
        return send(chat.id, `${run.player} (ID ${run.user_id}) · ${run.track} · ${run.car} · ${formatTime(run.time_ms)}`,
          keyboard(
            [button('Удалить этот результат', `delete:${run.id}:${run.time_ms}`)],
            [button('Очистить все результаты участника', `askclear:${run.user_id}`)],
            [button('Отмена', 'cancel')],
          ));
      }
      if (action === 'delete') {
        const run = store.replay(Number(args[0]));
        if (!run || run.time_ms !== Number(args[1])) {
          return present(chat.id, messageId, 'Результат изменился. Открой его заново.', keyboard());
        }
        store.delete(run.id);
        return present(chat.id, messageId, 'Результат и реплей удалены.', keyboard());
      }
      if (action === 'clear' && /^\d{1,20}$/.test(args[0] ?? '')) {
        const count = store.clearUser(args[0]);
        return present(chat.id, messageId, `Удалено результатов и реплеев: ${count}.`, keyboard());
      }
      if (action === 'askclear' && /^\d{1,20}$/.test(args[0] ?? '')) {
        return askClear(chat.id, args[0]);
      }
      if (action === 'cancel') return present(chat.id, messageId, 'Отменено.', keyboard());
      return;
    }

    if (typeof message.text !== 'string') return;
    const [command, argument] = message.text.trim().split(/\s+/, 2);
    const name = command.split('@')[0];
    if (name.startsWith('/')) search.delete(id);
    if (name === '/rank') return board(chat.id, undefined, { ...initial }, isAdmin);
    if (name === '/link') {
      const token = store.link(id);
      return file(chat.id, Buffer.from(`${token}\n`), 'Fastest-Attempt-Plugin.token',
        'Сохрани файл в папку Plugins игры и включи загрузку в меню Fastest-Attempt-Plugin. Команда /link заменяет предыдущий ключ.');
    }
    if (name === '/unlink') {
      store.unlink(id);
      return send(chat.id, 'Ключ плагина отозван.');
    }
    if (name === '/id') return send(chat.id, `Твой Telegram ID: ${id}`);
    if (name === '/clear' && isAdmin) {
      if (!/^\d{1,20}$/.test(argument ?? '')) return send(chat.id, 'Формат команды: /clear TELEGRAM_ID');
      return askClear(chat.id, argument);
    }
    const state = search.get(id);
    if (state) {
      state.term = label(message.text.trim(), 100);
      return pick(chat.id, state.messageId, state.field, state.filter, state.term);
    }
    return send(chat.id, '/rank — рейтинг и реплеи\n/link — ключ плагина\n/unlink — отозвать ключ\n/id — твой Telegram ID');
  };

  function askClear(chatId, userId) {
    const count = store.countUser(userId);
    if (!count) return send(chatId, 'У этого пользователя нет результатов.');
    return send(chatId, `Удалить все результаты пользователя ${userId} (${count})?`,
      keyboard([button('Удалить всё', `clear:${userId}`), button('Отмена', 'cancel')]));
  }
}

export async function pollTelegram(token, store, admins, signal) {
  async function call(method, data) {
    const multipart = data instanceof FormData;
    const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: multipart ? undefined : { 'content-type': 'application/json' },
      body: multipart ? data : JSON.stringify(data),
      signal: AbortSignal.any([signal, AbortSignal.timeout(60000)]),
    });
    const payload = await response.json();
    if (!payload.ok) throw new Error(payload.description ?? `Telegram HTTP ${response.status}`);
    return payload.result;
  }
  const handler = createHandler(call, store, admins);
  await call('setMyCommands', { commands: [
    { command: 'rank', description: 'Рейтинг и реплеи' },
    { command: 'link', description: 'Ключ для плагина RBR' },
    { command: 'unlink', description: 'Отозвать ключ' },
    { command: 'id', description: 'Мой Telegram ID' },
  ] });
  let offset = 0;
  while (!signal.aborted) {
    try {
      const updates = await call('getUpdates', {
        offset, timeout: 30, allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        if (signal.aborted) return;
        try { await handler(update); } catch (error) { console.error('Telegram:', error.message); }
        offset = update.update_id + 1;
      }
    } catch (error) {
      if (signal.aborted) return;
      console.error('Telegram:', error.message);
      await delay(2000, undefined, { signal }).catch(() => {});
    }
  }
}
