// bug-hunt：逐一重現後才修的 bug (全部使用假卡號，不連任何線上服務)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const storageMod = require('../js/storage.js');
const { CardStorage, mergeCardLists, getBalanceLabel, countUnrecordedUses } = storageMod;

function memLS() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear()
  };
}

function fakeCard(over = {}) {
  return {
    id: 'm1', code: '9999000011112222', code1: '9999000011112222', code2: 'FAKE0001',
    cardType: 'money', name: '假卡', brand: '711',
    faceValue: 1000, balance: 1000, status: 'active',
    createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T01:00:00.000Z', addedAt: '2026-12-01T01:00:00.000Z',
    usage: [],
    history: [{ date: '2026-12-01T01:00:00.000Z', type: 'create', amount: 1000, balanceAfter: 1000, note: '初始建立卡片' }],
    ...over
  };
}

// 兩台裝置都從同一版開始：A 在詳情頁直接扣 $100；B 還沒同步就出示了條碼 (自動記一次可能用過，updatedAt 較新)
function twoDevices() {
  const base = fakeCard();
  const a = {
    ...base, balance: 900, updatedAt: '2026-12-24T02:00:00.000Z',
    history: [{ date: '2026-12-24T02:00:00.000Z', type: 'deduct', amount: 100, balanceAfter: 900, note: '結帳扣款 $100' }, ...base.history]
  };
  const b = {
    ...base, updatedAt: '2026-12-24T03:00:00.000Z',
    usage: [{ id: 'B1', at: '2026-12-24T02:59:00.000Z', status: 'pending' }]
  };
  return { a, b };
}

test('merge: a manual deduction made only on the losing device is not silently dropped (balance becomes "最多剩")', () => {
  const { a, b } = twoDevices();
  const [merged] = mergeCardLists([a], [b], {});
  assert.equal(merged.balance, 1000, 'winner balance kept (never guess / double deduct)');
  assert.notEqual(getBalanceLabel(merged).startsWith('剩 '), true, 'must not claim an exact balance while a deduction from the other device is missing');
  assert.equal(countUnrecordedUses(merged), 2, 'B1 still pending + the other device deduction');

  // 合併結果再跟任一邊合併都不會一直變 (不會每次同步都多一筆)
  const [again] = mergeCardLists([merged], [a], {});
  assert.equal(again.updatedAt, merged.updatedAt);
  assert.equal(again.usage.length, merged.usage.length);
});

test('merge: nothing is flagged when the winner already contains the loser history (normal newer version)', () => {
  const { a } = twoDevices();
  const newer = {
    ...a, balance: 850, updatedAt: '2026-12-24T04:00:00.000Z',
    history: [{ date: '2026-12-24T04:00:00.000Z', type: 'deduct', amount: 50, balanceAfter: 850, note: '結帳扣款 $50' }, ...a.history]
  };
  const [merged] = mergeCardLists([newer], [a], {});
  assert.equal(getBalanceLabel(merged), '剩 $850');
  assert.equal(merged.updatedAt, newer.updatedAt);
});

test('merge: an undone answer (history entry removed on purpose) is not flagged as missing', () => {
  const paid = fakeCard({
    balance: 950, updatedAt: '2026-12-24T02:00:00.000Z',
    usage: [{ id: 'U1', at: '2026-12-24T01:00:00.000Z', status: 'paid', amount: 50 }],
    history: [{ date: '2026-12-24T02:00:00.000Z', type: 'deduct', amount: 50, spent: 50, usageId: 'U1', balanceAfter: 950 }]
  });
  const undone = fakeCard({ balance: 1000, updatedAt: '2026-12-24T02:00:01.000Z', usage: [{ id: 'U1', at: '2026-12-24T01:00:00.000Z', status: 'pending' }] });
  const [merged] = mergeCardLists([undone], [paid], {});
  assert.equal(merged.balance, 1000);
  assert.equal(countUnrecordedUses(merged), 1, 'only the pending use itself');
});

test('merge: a lost deduction older than the winner\'s verified balance is already covered', () => {
  const { a } = twoDevices();
  const verified = fakeCard({ balance: 880, balanceVerifiedAt: '2026-12-24T05:00:00.000Z', updatedAt: '2026-12-24T05:00:00.000Z' });
  const [merged] = mergeCardLists([verified], [a], {});
  assert.equal(getBalanceLabel(merged), '剩 $880');
});

test('cloud sync: a deduction on this device that lost to a newer cloud copy is flagged, not dropped', async () => {
  global.localStorage = memLS();
  const storage = new CardStorage();
  storage.db = null;
  const { a, b } = twoDevices();
  storage.cards = [a];
  const written = [];
  const fb = {
    collection: (...p) => ({ path: p.slice(1).join('/') }),
    doc: (...p) => ({ path: p.slice(1).join('/') }),
    getDocsFromServer: async () => ({ forEach: (fn) => fn({ id: 'm1', data: () => JSON.parse(JSON.stringify(b)) }) }),
    getDocFromServer: async () => ({ exists: () => true, data: () => ({ brands: storage.settings.brands, brandsUpdatedAt: '9999' }) }),
    writeBatch: () => ({ set: (ref, data) => written.push({ ref, data }), commit: async () => {} })
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'cloud-sync.js'), 'utf8');
  const sandbox = {
    console, setTimeout, clearTimeout, navigator: { onLine: true },
    document: { addEventListener() {}, visibilityState: 'visible' },
    window: { cardStorage: storage },
    mergeUsageInto: storageMod.mergeUsageInto,
    nextTimestamp: (prev) => new Date(Math.max(Date.now(), Date.parse(prev) + 1)).toISOString()
  };
  vm.runInNewContext(code, sandbox);
  const cloud = sandbox.window.cloudSync;
  cloud.fb = fb; cloud.db = {}; cloud.user = { uid: 'fake-uid' };
  await cloud.syncNow();
  const card = storage.getCard('m1');
  assert.ok(getBalanceLabel(card).startsWith('最多剩'), getBalanceLabel(card));
  const upload = written.find(w => w.ref.path.endsWith('cards/m1'));
  assert.ok(upload, 'flagged card is uploaded so the other device shows it too');
});

// ---------- 結帳畫面 (wallet-view.js 用假 DOM 跑) ----------

function loadWalletView({ cards = [] } = {}) {
  const listeners = {};
  const els = {};
  const el = (id) => {
    if (!els[id]) {
      els[id] = {
        id, hidden: false, dataset: {}, innerHTML: '', textContent: '', style: {},
        classList: { contains: () => false, toggle() {}, add() {}, remove() {} },
        addEventListener(type, fn) { (this._l = this._l || {})[type] = fn; },
        querySelector: () => null, querySelectorAll: () => [], setAttribute() {}, getBoundingClientRect: () => ({})
      };
    }
    return els[id];
  };
  const document = {
    visibilityState: 'visible',
    getElementById: el,
    querySelector: () => null,
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); }
  };
  global.localStorage = memLS();
  const storage = new CardStorage();
  storage.db = null;
  storage.cards = cards;
  const wake = { requests: 0 };
  const sandbox = {
    console, setTimeout, clearTimeout, setInterval: () => 0, Date, document,
    window: {
      cardStorage: storage,
      barcodePresenter: { requestWakeLock: () => { wake.requests++; }, renderBarcode() {}, formatCardCode: (c) => c, openFullscreenBarcode() {} },
      app: { refreshUI() {}, showToast() {}, showActionToast() {} }
    },
    getBalanceInfo: storageMod.getBalanceInfo, getBalanceLabel: storageMod.getBalanceLabel,
    orderWalletCards: storageMod.orderWalletCards, getCardAddedAt: storageMod.getCardAddedAt, getCardLastUsedAt: storageMod.getCardLastUsedAt
  };
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'wallet-view.js'), 'utf8');
  vm.runInNewContext(code, sandbox);
  const view = sandbox.window.walletView;
  view.init();
  return { view, document, listeners, els, storage, wake };
}

test('wallet: coming back from the background re-acquires the screen wake lock while the barcode is shown', () => {
  const { view, document, listeners, wake } = loadWalletView({ cards: [fakeCard()] });
  view.currentId = 'm1';
  view.renderedKey = 'x';
  const before = wake.requests;
  document.visibilityState = 'hidden';
  listeners.visibilitychange.forEach(fn => fn());
  document.visibilityState = 'visible';
  listeners.visibilitychange.forEach(fn => fn());
  assert.ok(wake.requests > before, 'the browser drops the wake lock when hidden; it must be requested again');
});

test('wallet: a fast double tap on an amount does not also answer the next pending use', async () => {
  const card = fakeCard({ usage: [
    { id: 'U1', at: '2026-12-22T00:12:00.000Z', status: 'pending' },
    { id: 'U2', at: '2026-12-23T11:40:00.000Z', status: 'pending' }
  ] });
  const { view, els, storage } = loadWalletView({ cards: [card] });
  view.sessionStartedAt = '2026-12-24T00:00:00.000Z';
  view.currentId = 'm1';
  view.renderPrompt();
  const box = els['usage-prompt'];
  assert.equal(box.dataset.usageId, 'U1');
  const tapFifty = () => view.handlePromptClick({ target: { closest: () => ({ dataset: { usage: 'amount', amount: '50' } }) } });
  tapFifty();
  // 等第一下存好、提示條換成下一筆 (實機約 50~150ms)，第二下才落在新提示上
  await new Promise(r => setTimeout(r, 30));
  view.renderPrompt();
  assert.equal(box.dataset.usageId, 'U2');
  tapFifty();
  await new Promise(r => setTimeout(r, 30));
  const c = storage.getCard('m1');
  assert.equal(c.balance, 950, 'only one $50 deducted');
  assert.equal(c.usage.find(u => u.id === 'U2').status, 'pending', 'second prompt is still waiting for its own answer');
});

test('detail prompt: skip-all only skips this card and preserves this-session uses and other cards; undo stays exact', async () => {
  const cardA = fakeCard({
    id: 'cardA', balance: 1000,
    usage: [
      { id: 'A1', at: '2026-12-22T01:00:00.000Z', status: 'pending' },
      { id: 'A2', at: '2026-12-23T02:00:00.000Z', status: 'pending' },
      { id: 'A_NOW', at: '2026-12-24T00:05:00.000Z', status: 'pending' } // recorded after sessionStartedAt
    ]
  });
  const cardB = fakeCard({
    id: 'cardB', code: '9999000033334444', code1: '9999000033334444', code2: 'FAKE0002', balance: 500,
    usage: [{ id: 'B1', at: '2026-12-22T03:00:00.000Z', status: 'pending' }]
  });
  const { view, els, storage } = loadWalletView({ cards: [cardA, cardB] });
  const toasts = [];
  let undoFn = null;
  view.sessionStartedAt = '2026-12-24T00:00:00.000Z';
  const appMock = {
    refreshUI() {},
    showToast(msg) { toasts.push(msg); },
    showActionToast(msg, label, fn) { toasts.push(msg); undoFn = fn; }
  };
  // Re-wire via global sandbox references on view's window? Better: test both answer+undo and per-card skipAll!
  // Check getPending('cardA') excludes cardB and excludes A_NOW
  const pendingA = view.getPending('cardA');
  assert.deepEqual(pendingA.map(p => p.event.id), ['A1', 'A2']);

  // Render prompt scoped to cardA -> UI must say "還有 1 筆・全部略過" (2 total for A)
  view.renderPrompt('cardA');
  const box = els['usage-prompt'];
  assert.equal(box.dataset.usageId, 'A1');
  assert.equal(box.dataset.scopeCardId, 'cardA');
  assert.match(box.innerHTML, /還有 1 筆・全部略過/);

  // Answer A1 ($50), then undo -> A1 returns to pending, balance returns to 1000, B1 & A_NOW untouched
  const ans = await storage.answerUsage('cardA', 'A1', { type: 'paid', amount: 50 });
  assert.equal(storage.getCard('cardA').balance, 950);
  await storage.undoUsageAnswer('cardA', 'A1', ans.previousStatus);
  assert.equal(storage.getCard('cardA').balance, 1000);
  assert.equal(storage.getCard('cardA').usage.find(u => u.id === 'A1').status, 'pending');
  assert.equal(storage.getCard('cardB').usage.find(u => u.id === 'B1').status, 'pending');

  // Skip all inside cardA's detail -> only A1 & A2 become skipped; B1 and A_NOW remain pending
  await view.skipAll();
  const afterA = storage.getCard('cardA');
  const afterB = storage.getCard('cardB');
  assert.equal(afterA.usage.find(u => u.id === 'A1').status, 'skipped');
  assert.equal(afterA.usage.find(u => u.id === 'A2').status, 'skipped');
  assert.equal(afterA.usage.find(u => u.id === 'A_NOW').status, 'pending', 'this-session use must not be skipped');
  assert.equal(afterB.usage.find(u => u.id === 'B1').status, 'pending', 'other card must not be skipped');
  assert.equal(view.getPending('cardA').length, 0);
  assert.equal(view.getPending('cardB').length, 1);
});

// ---------- 主人決定 (1)：補記 / 略過之後，這次打開要連續出示 20 秒才記；全螢幕或換卡照 5 秒 ----------

async function ticks(view, n) {
  for (let i = 0; i < n; i++) view.tick();
  await new Promise(r => setTimeout(r, 20));
}

function answeredSetup(extraCards = []) {
  const card = fakeCard({ usage: [{ id: 'U1', at: '2026-12-22T00:12:00.000Z', status: 'pending' }] });
  const env = loadWalletView({ cards: [card, ...extraCards] });
  env.view.sessionStartedAt = '2026-12-24T00:00:00.000Z';
  env.view.currentId = 'm1';
  env.view.renderedKey = 'k';
  env.view.renderPrompt();
  return env;
}
const newUses = (storage, id = 'm1') => storage.getCard(id).usage.filter(u => u.id.startsWith('use_')).length;

test('dwell: without answering the prompt a 5-second showing is still recorded (checkout is not missed)', async () => {
  const { view, storage } = answeredSetup();
  await ticks(view, 6);
  assert.equal(newUses(storage), 1);
});

test('dwell: after answering the prompt, 5-19 seconds of showing is not recorded; 20 seconds is', async () => {
  const { view, storage } = answeredSetup();
  view.handlePromptClick({ target: { closest: () => ({ dataset: { usage: 'none' } }) } });
  await new Promise(r => setTimeout(r, 20));
  assert.equal(storage.getCard('m1').usage.find(u => u.id === 'U1').status, 'none');
  await ticks(view, 16);
  assert.equal(newUses(storage), 0, 'answering at home must not log another possible use');
  await ticks(view, 5);
  assert.equal(newUses(storage), 1, 'continuously shown for 20 s still counts');
});

test('dwell: after skip-all the 20-second rule also applies', async () => {
  const { view, storage } = answeredSetup();
  await view.skipAll();
  await ticks(view, 10);
  assert.equal(newUses(storage), 0);
});

test('dwell: after answering, opening fullscreen goes back to the normal 5 seconds', async () => {
  const { view, storage } = answeredSetup();
  view.handlePromptClick({ target: { closest: () => ({ dataset: { usage: 'unknown' } }) } });
  await new Promise(r => setTimeout(r, 20));
  view.openFullscreen();
  await ticks(view, 6);
  assert.equal(newUses(storage), 1);
});

test('dwell: after answering, swiping to another card goes back to the normal 5 seconds', async () => {
  const other = fakeCard({ id: 'm2', code: '9999000033334444', code1: '9999000033334444', code2: 'FAKE0002', addedAt: '2026-12-02T01:00:00.000Z', createdAt: '2026-12-02T01:00:00.000Z' });
  const { view, storage } = answeredSetup([other]);
  view.render();
  view.handlePromptClick({ target: { closest: () => ({ dataset: { usage: 'none' } }) } });
  await new Promise(r => setTimeout(r, 20));
  view.step(1);
  const shown = view.currentId;
  assert.notEqual(shown, 'm1');
  await ticks(view, 6);
  assert.equal(newUses(storage, shown), 1);
});

// ---------- 主人決定 (4)：新版接管後，出示條碼時不重新載入；切到背景或離開條碼畫面才載入 ----------

function loadAppScript({ walletHidden = false, currentId = 'm1', activeModal = false } = {}) {
  const listeners = {};
  const els = { 'wallet-view': { hidden: walletHidden }, 'list-view': { hidden: !walletHidden } };
  const document = {
    visibilityState: 'visible',
    getElementById: (id) => els[id] || null,
    querySelector: () => (activeModal ? {} : null),
    addEventListener: (type, fn) => { (listeners[type] = listeners[type] || []).push(fn); }
  };
  const timers = [];
  const sandbox = {
    console, document, sessionStorage: memLS(),
    setInterval: (fn) => { timers.push(fn); return timers.length; }, clearInterval: (id) => { timers[id - 1] = null; },
    window: { walletView: { currentId } }
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8'), sandbox);
  const runTimers = () => timers.forEach(fn => fn && fn());
  const hide = () => { document.visibilityState = 'hidden'; (listeners.visibilitychange || []).forEach(fn => fn()); };
  return { sandbox, app: sandbox.window.app, document, els, runTimers, hide };
}

test('update reload: waits while the barcode is shown and reloads as soon as the app goes to the background', () => {
  const env = loadAppScript();
  let reloads = 0;
  const r = env.sandbox.createDeferredReloader({ isBusy: () => env.app.isPresentingForReload(), reload: () => { reloads++; }, doc: env.document });
  r.request();
  env.runTimers(); env.runTimers();
  assert.equal(reloads, 0, 'no reload while the checkout barcode is on screen');
  env.hide();
  assert.equal(reloads, 1);
  env.runTimers();
  assert.equal(reloads, 1, 'only once');
});

test('update reload: reloads once the user leaves the barcode screen (list view, no dialog open)', () => {
  const env = loadAppScript();
  let reloads = 0;
  const r = env.sandbox.createDeferredReloader({ isBusy: () => env.app.isPresentingForReload(), reload: () => { reloads++; }, doc: env.document });
  r.request();
  env.runTimers();
  assert.equal(reloads, 0);
  env.els['wallet-view'].hidden = true;
  env.els['list-view'].hidden = false;
  env.runTimers();
  assert.equal(reloads, 1);
});

test('update reload: not presenting -> reloads right away; a dialog (fullscreen, detail, scanner) counts as busy', () => {
  const idle = loadAppScript({ walletHidden: true });
  let n = 0;
  idle.sandbox.createDeferredReloader({ isBusy: () => idle.app.isPresentingForReload(), reload: () => { n++; }, doc: idle.document }).request();
  assert.equal(n, 1);
  const noCards = loadAppScript({ currentId: null });
  assert.equal(noCards.app.isPresentingForReload(), false, 'empty wallet has no barcode to protect');
  const modal = loadAppScript({ walletHidden: true, activeModal: true });
  assert.equal(modal.app.isPresentingForReload(), true);
});
