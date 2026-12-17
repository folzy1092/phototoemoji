// Run with Node.js >=22.13: node --test tests/album-status.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const test = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, '../tgcloud/lib/album.js'), 'utf8')
  .replace(/^import .*$/gm, '')
  .replace('export async function onAlbumPhoto', 'async function onAlbumPhoto');

class BotApiError extends Error {
  constructor(code) { super('synthetic Telegram rejection'); this.code = code; }
}

function setup(t, sendMessage) {
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE albums (group_id TEXT PRIMARY KEY, user_id INTEGER, chat_id INTEGER, status_msg INTEGER);' +
    'CREATE TABLE album_items (group_id TEXT, file_id TEXT, msg_id INTEGER, UNIQUE(group_id, msg_id));');
  const sql = (parts, ...values) => [parts.join('?'), values];
  const db = {
    async run([query, values]) { return { rowsAffected: sqlite.prepare(query).run(...values).changes }; },
    async get([query, values]) { return sqlite.prepare(query).get(...values); },
  };
  const sent = [], edits = [];
  const api = {
    async sendMessage(params) { sent.push(params); return sendMessage(params, sent.length); },
    async editMessageText(params) { edits.push(params); },
  };
  const context = {
    api, db, sql, BotApiError, MAX_ALBUM: 10,
    tr: async () => (key, n) => n === undefined ? key : key + ':' + n,
    messageFileId: (m) => m.syntheticFile,
  };
  const onAlbumPhoto = vm.runInNewContext(source + '\nonAlbumPhoto;', context);
  return {
    sqlite, sent, edits,
    update(n) {
      return onAlbumPhoto({ media_group_id: '123', message_id: n, from: { id: 777 },
        chat: { id: 777 }, syntheticFile: 'offline-photo-' + n });
    },
    status() { return sqlite.prepare('SELECT status_msg FROM albums').get()?.status_msg; },
    count() { return sqlite.prepare('SELECT count(*) AS n FROM album_items').get().n; },
  };
}

test('definite rejection releases the status claim; concurrent next photos post one collage button', async t => {
  const a = setup(t, (_, attempt) => {
    if (attempt === 1) throw new BotApiError(429);
    return { message_id: 501 };
  });
  await assert.rejects(a.update(1), BotApiError);
  assert.equal(a.status(), null);
  await Promise.all([a.update(2), a.update(3), a.update(1)]);
  assert.equal(a.count(), 3);
  assert.equal(a.sent.length, 2, 'one rejected attempt, exactly one replacement');
  assert.equal(a.sent[1].reply_markup.inline_keyboard[0][0].callback_data, 'alb:123');
  assert.equal(a.status(), 501);
  assert.equal(a.sent[1].text === 'album_got:3' || a.edits.some(x => x.text === 'album_got:3'), true);
});

test('other photos are recorded but do not send while the first status is in flight', async t => {
  let begin, resolve;
  const sending = new Promise(r => { begin = r; });
  const result = new Promise(r => { resolve = r; });
  const a = setup(t, () => { begin(); return result; });
  const first = a.update(1);
  await sending;
  await Promise.all([a.update(2), a.update(3)]);
  assert.equal(a.sent.length, 1);
  assert.equal(a.count(), 3);
  resolve({ message_id: 501 });
  await first;
  assert.equal(a.status(), 501);
  assert.ok(a.edits.some(x => x.text === 'album_got:3'));
});

test('unknown outcome can already be delivered: later updates do not send again', async t => {
  const a = setup(t, () => { throw new Error('simulated transport timeout'); });
  await assert.rejects(a.update(1), /transport timeout/);
  await Promise.all([a.update(2), a.update(3)]);
  assert.equal(a.sent.length, 1);
  assert.equal(a.count(), 3);
  assert.equal(a.status(), 0);
});

test('a successful send followed by a database failure is not sent again', async t => {
  const a = setup(t, () => ({ message_id: 501 }));
  a.sqlite.exec("CREATE TRIGGER reject_status BEFORE UPDATE OF status_msg ON albums " +
    "WHEN NEW.status_msg > 0 BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
  await assert.rejects(a.update(1), /fixture write failure/);
  a.sqlite.exec('DROP TRIGGER reject_status');
  await a.update(2);
  assert.equal(a.sent.length, 1);
  assert.equal(a.status(), 0);
});

test('a Telegram error with an ambiguous timeout code is not retried on later updates', async t => {
  const a = setup(t, () => { throw new BotApiError(408); });
  await assert.rejects(a.update(1), BotApiError);
  await a.update(2);
  assert.equal(a.sent.length, 1);
  assert.equal(a.status(), 0);
});
