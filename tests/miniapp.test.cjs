// Run: node --test tests/miniapp.test.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const html = fs.readFileSync(path.join(__dirname, '../web/index.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const flush = () => new Promise(setImmediate);

function setup({ sdk = true, telegram = true, search = '?job=1' } = {}) {
  const elements = new Map(), pending = [], timers = new Map();
  let tick = 0;
  const WebApp = {
    initDataUnsafe: { user: { language_code: 'ru' } },
    ready() {}, expand() {}, openTelegramLink() {},
  };
  if (sdk) WebApp.Serverless = { call(name, body, cb) { pending.push({ name, jobId: body.jobId, cb }); } };
  const ctx = vm.createContext({
    window: telegram ? { Telegram: { WebApp } } : {}, location: { search }, URLSearchParams,
    document: {
      documentElement: {},
      getElementById(id) {
        if (!elements.has(id)) elements.set(id, { hidden: true, style: {}, classList: { add() {}, remove() {} } });
        return elements.get(id);
      },
    },
    setTimeout(fn, duration) { const id = ++tick; timers.set(id, { fn, duration }); return id; },
    clearTimeout(id) { timers.delete(id); },
  });
  vm.runInContext(script, ctx);
  return {
    elements, pending, timers,
    timer(ms) {
      const match = [...timers.entries()].find(([, v]) => v.duration === ms);
      assert.ok(match, 'Missing fake timer ' + ms);
      timers.delete(match[0]);
      match[1].fn();
    },
  };
}

test('outside the Telegram SDK, explain how to open the Mini App without calling the endpoint', async () => {
  for (const options of [{ sdk: false }, { telegram: false }, { search: '' }]) {
    const app = setup(options);
    await flush();
    assert.equal(app.pending.length, 0);
    assert.equal(app.elements.get('action').hidden, true);
    assert.match(app.elements.get('hint').textContent, /в чате с ботом|in the chat with the bot/);
  }
});

test('a missing callback stops waiting; the user can retry, the late old callback is ignored', async () => {
  const app = setup();
  assert.equal(app.pending.length, 1);
  assert.equal(app.pending[0].name, 'continue_pack');
  app.timer(45000);
  await flush();
  assert.equal(app.pending.length, 1, 'no automatic retries after an unknown result');
  const button = app.elements.get('action');
  assert.equal(button.hidden, false);
  assert.match(app.elements.get('hint').textContent, /Ошибка сети/);
  button.onclick();
  assert.equal(app.pending.length, 2);
  app.pending[0].cb(null, { lang: 'ru', finished: true, done: 1, total: 1 });
  await flush();
  assert.equal(button.hidden, true, 'the expired callback did not finish the renewed action');
  app.pending[1].cb(null, { lang: 'ru', finished: true, done: 2, total: 2 });
  await flush();
  assert.match(app.elements.get('count').textContent, /2 из 2/);
  assert.equal(button.textContent, 'Добавить пак');
  assert.equal(app.timers.size, 0);
});

test('successful multi-step progress is unchanged and leaves no timeout after completion', async () => {
  const app = setup();
  app.pending[0].cb(null, { lang: 'ru', status: 'running', done: 1, total: 2 });
  await flush();
  assert.match(app.elements.get('count').textContent, /1 из 2/);
  assert.equal(app.pending.length, 2);
  app.pending[1].cb(null, { lang: 'ru', finished: true, done: 2, total: 2 });
  await flush();
  assert.match(app.elements.get('count').textContent, /2 из 2/);
  assert.equal(app.timers.size, 0);
});
