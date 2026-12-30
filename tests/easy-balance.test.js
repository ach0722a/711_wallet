// easy-balance：自動記使用、事後補記、老實標示餘額、日期、合併與升級相容 (全部使用假資料)
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const storageMod = require('../js/storage.js');
const {
  CardStorage, STORAGE_KEY, SETTINGS_KEY, SCHEMA_VERSION_KEY, MIGRATION_BACKUP_KEY, CURRENT_SCHEMA_VERSION,
  normalizeCardRecord, mergeCardLists, mergeUsageInto, sanitizeUsageList,
  getCardAddedAt, getCardLastUsedAt, countUnrecordedUses, getBalanceLabel,
  orderWalletCards, computeQuickAmounts, detectBrandForCode, USAGE_DEDUP_MS
} = storageMod;

function memLS() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => store.clear()
  };
}

function fresh() {
  global.localStorage = memLS();
  return new CardStorage();
}

function fakeCard(over = {}) {
  return {
    id: 'c_' + Math.random().toString(36).slice(2, 8),
    code: '9999000011112222', code1: '9999000011112222', code2: 'FAKE0001',
    cardType: 'money', name: '假卡', brand: '711',
    faceValue: 2000, balance: 2000, status: 'active',
    createdAt: '2026-12-01T01:00:00.000Z', updatedAt: '2026-12-01T01:00:00.000Z',
    history: [], ...over
  };
}

// ---------- 日期 ----------

test('added date: new cards get addedAt; legacy cards fall back to createdAt; missing dates are never invented', async () => {
  const s = fresh();
  const added = await s.addCard({ code1: '9999000000000001', code2: 'FAKE0002', faceValue: 1000 });
  assert.ok(added.addedAt && added.addedAt === added.createdAt);
  assert.equal(getCardAddedAt(added), added.addedAt);

  const legacyNoField = fakeCard({ createdAt: '2026-10-05T03:00:00.000Z' });
  delete legacyNoField.addedAt;
  assert.equal(getCardAddedAt(legacyNoField), '2026-10-05T03:00:00.000Z');

  const normWithCreated = normalizeCardRecord({ code: '9999000000000002', faceValue: 500, createdAt: '2026-09-01T00:00:00.000Z' });
  assert.equal(normWithCreated.addedAt, '2026-09-01T00:00:00.000Z');

  const normNoDate = normalizeCardRecord({ code: '9999000000000003', faceValue: 500 });
  assert.equal(normNoDate.addedAt, '', 'no creation time in source data -> addedAt stays empty');
  assert.equal(getCardAddedAt(normNoDate), '', 'display helper must not fall back to the fabricated createdAt');
});

test('CSV import without a creation date does not invent an added date', async () => {
  const s = fresh();
  const csv = '卡片名稱,主條碼,第一段(卡號),第二段(檢核碼),面額,剩餘餘額,狀態,備註,建立時間,最後更新時間,品牌\r\n'
    + '"假卡A","\t9999000000000010","\t9999000000000010","\tFAKE0010",1000,800,使用中,"","","",7-11\r\n'
    + '"假卡B","\t9999000000000011","\t9999000000000011","\tFAKE0011",1000,1000,使用中,"","2026-11-02T00:00:00.000Z","",7-11';
  const res = await s.importTextOrCSV(csv);
  assert.equal(res.added.length, 2);
  const a = s.cards.find(c => c.code1 === '9999000000000010');
  const b = s.cards.find(c => c.code1 === '9999000000000011');
  assert.equal(getCardAddedAt(a), '');
  assert.equal(getCardAddedAt(b), '2026-11-02T00:00:00.000Z');
});

// ---------- 自動記使用 ----------

test('recordPossibleUse only records time, never deducts, and dedups the same card within 10 minutes', async () => {
  const s = fresh();
  s.cards = [fakeCard({ id: 'm1' })];
  const t0 = '2026-12-24T00:12:00.000Z';
  const ev1 = await s.recordPossibleUse('m1', t0);
  assert.ok(ev1 && ev1.status === 'pending');
  assert.equal(s.getCard('m1').balance, 2000, 'recording a possible use must not change balance');

  const within = new Date(Date.parse(t0) + USAGE_DEDUP_MS - 1000).toISOString();
  assert.equal(await s.recordPossibleUse('m1', within), null, 'same card within 10 minutes counts once');

  const after = new Date(Date.parse(t0) + USAGE_DEDUP_MS + 1000).toISOString();
  assert.ok(await s.recordPossibleUse('m1', after), 'after 10 minutes it counts again');
  assert.equal(s.getCard('m1').usage.length, 2);
  assert.equal(getCardLastUsedAt(s.getCard('m1')), after);
});

test('recordPossibleUse ignores item vouchers and depleted cards', async () => {
  const s = fresh();
  s.cards = [
    fakeCard({ id: 'item1', cardType: 'item', itemName: '假咖啡', faceValue: 0, balance: 0 }),
    fakeCard({ id: 'zero', balance: 0, status: 'depleted' })
  ];
  assert.equal(await s.recordPossibleUse('item1'), null);
  assert.equal(await s.recordPossibleUse('zero'), null);
});

// ---------- 事後補記 + 老實標示 ----------

test('answering a pending use deducts once, can be undone, and the balance label stays honest', async () => {
  const s = fresh();
  s.cards = [fakeCard({ id: 'm1', balance: 1900 })];
  await s.recordPossibleUse('m1', '2026-12-24T00:12:00.000Z');
  await s.recordPossibleUse('m1', '2026-12-24T05:00:00.000Z');

  assert.equal(getBalanceLabel(s.getCard('m1')), '最多剩 $1,900・有 2 次沒記');

  // 只問「這次打開之前」的紀錄，舊的先問
  const pending = s.getPendingUses('2026-12-24T06:00:00.000Z');
  assert.equal(pending.length, 2);
  assert.equal(pending[0].event.at, '2026-12-24T00:12:00.000Z');
  assert.equal(s.getPendingUses('2026-12-24T01:00:00.000Z').length, 1, 'uses recorded in the current session are not asked yet');

  const res = await s.answerUsage('m1', pending[0].event.id, { type: 'paid', amount: 50 });
  assert.equal(res.deducted, 50);
  assert.equal(s.getCard('m1').balance, 1850);
  assert.equal(getBalanceLabel(s.getCard('m1')), '最多剩 $1,850・有 1 次沒記');
  await assert.rejects(() => s.answerUsage('m1', pending[0].event.id, { type: 'paid', amount: 50 }), /記過/);

  await s.answerUsage('m1', pending[1].event.id, { type: 'none' });
  assert.equal(getBalanceLabel(s.getCard('m1')), '剩 $1,850', 'all answered -> exact balance');

  // 復原扣款
  await s.undoUsageAnswer('m1', pending[0].event.id, res.previousStatus);
  const card = s.getCard('m1');
  assert.equal(card.balance, 1900);
  assert.equal(card.history.filter(h => h.usageId === pending[0].event.id).length, 0, 'undo removes the deduct entry');
  assert.equal(card.usage.find(e => e.id === pending[0].event.id).status, 'pending');
});

test('"不記得" and skip-all keep the use unrecorded ("最多剩"); overspend caps at zero', async () => {
  const s = fresh();
  s.cards = [fakeCard({ id: 'm1', balance: 30 }), fakeCard({ id: 'm2', code: '9999000000000099', code1: '9999000000000099' })];
  await s.recordPossibleUse('m1', '2026-12-20T00:00:00.000Z');
  await s.recordPossibleUse('m2', '2026-12-21T00:00:00.000Z');
  await s.recordPossibleUse('m2', '2026-12-22T00:00:00.000Z');

  const [first] = s.getPendingUses();
  const res = await s.answerUsage('m1', first.event.id, { type: 'paid', amount: 50 });
  assert.equal(res.deducted, 30);
  assert.equal(s.getCard('m1').balance, 0);
  assert.equal(s.getCard('m1').status, 'depleted');

  const n = await s.skipAllPendingUses();
  assert.equal(n, 2);
  assert.equal(s.getPendingUses().length, 0);
  assert.equal(countUnrecordedUses(s.getCard('m2')), 2);
  assert.equal(s.getCard('m2').balance, 2000, 'skipping must never guess an amount');
});

test('setting the correct balance resets the unrecorded count to zero', async () => {
  const s = fresh();
  s.cards = [fakeCard({ id: 'm1', balance: 1850 })];
  await s.recordPossibleUse('m1', '2026-12-20T00:00:00.000Z');
  const [p] = s.getPendingUses();
  await s.answerUsage('m1', p.event.id, { type: 'unknown' });
  assert.equal(countUnrecordedUses(s.getCard('m1')), 1);

  await s.setVerifiedBalance('m1', 1700);
  const card = s.getCard('m1');
  assert.equal(card.balance, 1700);
  assert.equal(countUnrecordedUses(card), 0);
  assert.equal(getBalanceLabel(card), '剩 $1,700');
  assert.ok(card.balanceVerifiedAt);
  await assert.rejects(() => s.setVerifiedBalance('m1', -1));
});

test('quick amounts: defaults 35/50/100/150 without data, then the user\'s most frequent amounts', () => {
  assert.deepEqual(computeQuickAmounts([]), [35, 50, 100, 150]);
  const deduct = (amount) => ({ type: 'deduct', amount, date: '2026-12-01T00:00:00.000Z' });
  const cards = [{ history: [deduct(65), deduct(65), deduct(65), deduct(42), deduct(42), deduct(99)] }];
  assert.deepEqual(computeQuickAmounts(cards), [35, 42, 50, 65], 'amounts used at least twice come first, defaults fill the rest');
  const many = [{ history: [12, 12, 23, 23, 34, 34, 45, 45, 56, 56, 56].map(deduct) }];
  assert.deepEqual(computeQuickAmounts(many), [12, 23, 34, 56]);
});

// ---------- 預設顯示哪張 ----------

test('wallet order: opened & not used up first (most recent), else the earliest added; depleted excluded', () => {
  const fresh1 = fakeCard({ id: 'new_late', addedAt: '2026-12-10T00:00:00.000Z' });
  const fresh2 = fakeCard({ id: 'new_early', addedAt: '2026-11-01T00:00:00.000Z' });
  const used = fakeCard({ id: 'used', addedAt: '2026-12-15T00:00:00.000Z', balance: 1500 });
  const usedRecent = fakeCard({ id: 'used_recent', addedAt: '2026-12-16T00:00:00.000Z', usage: [{ id: 'u1', at: '2026-12-23T00:00:00.000Z', status: 'pending' }] });
  const empty = fakeCard({ id: 'empty', balance: 0, status: 'depleted' });
  const item = fakeCard({ id: 'item', cardType: 'item', itemName: '假咖啡', faceValue: 0, balance: 0, isRedeemed: false });

  assert.deepEqual(orderWalletCards([fresh1, fresh2, empty, item]).map(c => c.id), ['new_early', 'new_late', 'item']);
  assert.deepEqual(orderWalletCards([fresh1, used, usedRecent, fresh2, empty]).map(c => c.id).slice(0, 2), ['used_recent', 'used']);
});

// ---------- 多裝置合併不能讓餘額錯 ----------

test('merge keeps possible uses recorded on both devices and never double-deducts', () => {
  const base = fakeCard({ id: 'm1', balance: 2000 });
  // 裝置 A：補記 E1 花 150 (較新)
  const a = {
    ...base, balance: 1850, updatedAt: '2026-12-24T03:00:00.000Z',
    usage: [{ id: 'E1', at: '2026-12-24T00:00:00.000Z', status: 'paid', amount: 150 }],
    history: [{ type: 'deduct', amount: 150, usageId: 'E1', date: '2026-12-24T03:00:00.000Z', balanceAfter: 1850 }]
  };
  // 裝置 B：較舊，記到另一次 E2，且自己也把 E3 補記扣了 50 (A 不知道)
  const b = {
    ...base, balance: 1950, updatedAt: '2026-12-24T02:00:00.000Z',
    usage: [
      { id: 'E2', at: '2026-12-24T01:00:00.000Z', status: 'pending' },
      { id: 'E3', at: '2026-12-23T01:00:00.000Z', status: 'paid', amount: 50 }
    ]
  };

  const [merged] = mergeCardLists([a], [b], {});
  assert.equal(merged.balance, 1850, 'winner balance kept, B\'s deduction is not applied twice');
  const byId = Object.fromEntries(merged.usage.map(e => [e.id, e]));
  assert.equal(byId.E1.status, 'paid');
  assert.equal(byId.E2.status, 'pending', 'other device pending use is kept and will be asked');
  assert.equal(byId.E3.status, 'unknown', 'a deduction the winner never saw is shown as unrecorded');
  assert.equal(getBalanceLabel(merged), '最多剩 $1,850・有 2 次沒記');
  assert.ok(merged.updatedAt > a.updatedAt, 'merged version must win on the next sync');

  // 再合併一次不會一直變動
  const [again] = mergeCardLists([merged], [b], {});
  assert.equal(again.updatedAt, merged.updatedAt);
  assert.equal(again.usage.length, 3);
});

test('usage merge never resurrects a deleted card', () => {
  const a = fakeCard({ id: 'gone', updatedAt: '2026-12-24T01:00:00.000Z', usage: [{ id: 'E1', at: '2026-12-24T00:00:00.000Z', status: 'pending' }] });
  const b = fakeCard({ id: 'gone', updatedAt: '2026-12-24T00:30:00.000Z', usage: [{ id: 'E2', at: '2026-12-23T00:00:00.000Z', status: 'pending' }] });
  const merged = mergeCardLists([a], [b], { gone: '2026-12-24T02:00:00.000Z' });
  assert.equal(merged.length, 0);
});

test('cloud sync merges usage from both sides and uploads the merged card', async () => {
  global.localStorage = memLS();
  const storage = new CardStorage();
  storage.db = null;
  const local = fakeCard({ id: 'm1', balance: 2000, updatedAt: '2026-12-24T01:00:00.000Z', usage: [{ id: 'L1', at: '2026-12-24T00:30:00.000Z', status: 'pending' }] });
  const remote = fakeCard({
    id: 'm1', balance: 1900, updatedAt: '2026-12-24T02:00:00.000Z',
    usage: [{ id: 'R1', at: '2026-12-23T08:00:00.000Z', status: 'paid', amount: 100 }]
  });
  storage.cards = [local];

  const written = [];
  const fb = {
    collection: (...p) => ({ path: p.slice(1).join('/') }),
    doc: (...p) => ({ path: p.slice(1).join('/') }),
    getDocsFromServer: async () => ({ forEach: (fn) => fn({ id: 'm1', data: () => remote }) }),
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
  cloud.fb = fb;
  cloud.db = {};
  cloud.user = { uid: 'fake-uid' };
  await cloud.syncNow();

  const card = storage.getCard('m1');
  assert.equal(card.balance, 1900, 'remote (newer) balance wins');
  assert.equal(JSON.stringify(card.usage.map(e => e.id).sort()), '["L1","R1"]');
  assert.equal(card.usage.find(e => e.id === 'L1').status, 'pending');
  const upload = written.find(w => w.ref.path.endsWith('cards/m1'));
  assert.ok(upload, 'merged card is uploaded so the other device also gets the local use');
  assert.equal(JSON.stringify(upload.data.usage.map(e => e.id).sort()), '["L1","R1"]');
});

// ---------- 備份 / 匯入 / 升級相容 ----------

test('JSON export/import round-trip keeps usage, added date and balance; bad usage entries are dropped', async () => {
  const s = fresh();
  s.cards = [fakeCard({ id: 'm1', balance: 1850, addedAt: '2026-12-01T01:00:00.000Z' })];
  await s.recordPossibleUse('m1', '2026-12-24T00:12:00.000Z');
  const json = s.exportJSON();

  const t = fresh();
  const res = await t.importJSON(json, 'overwrite');
  assert.equal(res.addedCount, 1);
  const c = t.getCard('m1');
  assert.equal(c.balance, 1850);
  assert.equal(c.addedAt, '2026-12-01T01:00:00.000Z');
  assert.equal(c.usage.length, 1);
  assert.equal(countUnrecordedUses(c), 1);

  const bad = JSON.stringify({ cards: [fakeCard({ id: 'b1', code: '9999000000000777', code1: '9999000000000777', balance: 600, usage: [null, { id: 'x' }, { id: 'y', at: 'not-a-date' }, { id: 'z', at: '2026-12-01T00:00:00.000Z', status: 'weird', amount: -5 }, 'str'] })] });
  const u = fresh();
  await u.importJSON(bad, 'merge');
  const b1 = u.cards.find(x => x.code === '9999000000000777');
  assert.equal(b1.balance, 600, 'malformed usage must never change balance');
  assert.deepEqual(b1.usage.map(e => [e.id, e.status]), [['z', 'unknown']]);
});

test('JSON from before this version (no usage / addedAt fields) imports cleanly', async () => {
  const s = fresh();
  const old = JSON.stringify({ app: '711-Card-Wallet', version: '2.0', cards: [{ id: 'old1', code: '9999000000000555', faceValue: 1000, balance: 400, createdAt: '2026-08-08T00:00:00.000Z', updatedAt: '2026-08-09T00:00:00.000Z', history: [] }] });
  await s.importJSON(old, 'merge');
  const c = s.getCard('old1');
  assert.equal(c.balance, 400);
  assert.equal(getCardAddedAt(c), '2026-08-08T00:00:00.000Z');
  assert.equal(getBalanceLabel(c), '剩 $400');
});

test('upgrade from schema v2 backs up first, bumps the version, and keeps balances', async () => {
  const ls = memLS();
  global.localStorage = ls;
  const v2Cards = [
    fakeCard({ id: 'v2a', balance: 1234, createdAt: '2026-07-01T00:00:00.000Z' }),
    fakeCard({ id: 'v2b', code: '9999000000000666', code1: '9999000000000666', balance: 50 })
  ];
  delete v2Cards[1].createdAt;
  ls.setItem(STORAGE_KEY, JSON.stringify(v2Cards));
  ls.setItem(SCHEMA_VERSION_KEY, '2');
  ls.setItem(SETTINGS_KEY, JSON.stringify({ theme: 'light' }));

  const s = new CardStorage();
  const idbBackups = [];
  s.saveMigrationBackupToIDB = async (snap) => { idbBackups.push(snap); };
  s.loadSettingsFromLocalStorage();
  s.cards = JSON.parse(JSON.stringify(v2Cards));
  const r = await s.runMigrationIfNeeded();

  assert.equal(r.migrated, true);
  assert.equal(CURRENT_SCHEMA_VERSION, 3);
  assert.equal(ls.getItem(SCHEMA_VERSION_KEY), '3');
  const backup = JSON.parse(ls.getItem(MIGRATION_BACKUP_KEY));
  assert.equal(backup.fromVersion, 2);
  assert.equal(backup.cards.length, 2, 'pre-upgrade backup saved');
  assert.equal(backup.cards.find(c => c.id === 'v2a').balance, 1234);
  assert.equal(s.getCard('v2a').balance, 1234);
  assert.equal(s.getCard('v2b').balance, 50);
  assert.equal(s.getCard('v2a').addedAt, '2026-07-01T00:00:00.000Z');
  assert.ok(Array.isArray(s.getCard('v2b').usage));
});

test('sanitizeUsageList dedups ids and drops invalid entries', () => {
  const list = sanitizeUsageList([
    { id: 'a', at: '2026-12-02T00:00:00.000Z', status: 'pending' },
    { id: 'a', at: '2026-12-03T00:00:00.000Z', status: 'paid', amount: 5 },
    { id: 'b', at: '2026-12-01T00:00:00.000Z', status: 'paid', amount: 20 }
  ]);
  assert.deepEqual(list.map(e => e.id), ['b', 'a']);
  assert.equal(list[0].amount, 20);
  assert.equal(mergeUsageInto({ usage: list }, { usage: [] }).changed, false);
});

// ---------- 加卡流程 ----------

test('brand auto-detection picks the only brand whose rule matches, otherwise asks nothing', () => {
  const s = fresh();
  s.settings.brands = [
    ...s.settings.brands,
    { id: 'fake_b', label: '假通路', color: '#123456', mode: 'single', code1Pattern: '^FK\\d{6}$', code2Pattern: '', uppercase: true },
    { id: 'no_rule', label: '沒規則', color: '#654321', mode: 'single', code1Pattern: '', code2Pattern: '', uppercase: false }
  ];
  assert.equal(detectBrandForCode(s, '9999000011112222'), '711');
  assert.equal(detectBrandForCode(s, 'fk123456'), 'fake_b');
  assert.equal(detectBrandForCode(s, 'zzz'), null);
});

function loadScanner(storage) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner.js'), 'utf8');
  const sandbox = {
    console, setTimeout, clearTimeout,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
    navigator: {},
    document: { querySelector: () => null, getElementById: () => null, createElement: () => ({ getContext: () => null }) },
    window: { cardStorage: storage, DEFAULT_BRAND: '711' },
    detectBrandForCode
  };
  vm.runInNewContext(code, sandbox);
  return sandbox.window.cardScanner;
}

test('scanner asks face value only after reading a new card; cancel saves nothing; "same for the rest" stops asking', async () => {
  const s = fresh();
  const scanner = loadScanner(s);
  scanner.setBrand('711');
  scanner.setScanMode('single');
  const asked = [];
  let answer = null;
  const cb = (ev) => {
    if (ev.status === 'need_face_value') {
      asked.push(ev.code1);
      scanner.provideFaceValue(answer, { remember: answer === 1000 });
    }
  };

  answer = null;
  await scanner.handleIncomingBarcode('9999000000001001', {}, cb);
  assert.equal(s.cards.length, 0, 'cancelled face value -> card not saved');

  answer = 1000;
  await scanner.handleIncomingBarcode('9999000000001002', {}, cb);
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].faceValue, 1000);
  assert.equal(s.cards[0].balance, 1000);

  scanner.resetBuffer();
  answer = 'should-not-be-asked';
  await scanner.handleIncomingBarcode('9999000000001003', {}, cb);
  assert.equal(s.cards.length, 2);
  assert.equal(s.cards[0].faceValue, 1000);
  assert.deepEqual(asked, ['9999000000001001', '9999000000001002']);
});

test('scanner switches brand automatically when the code only fits another brand rule', async () => {
  const s = fresh();
  s.settings.brands = [...s.settings.brands, { id: 'fake_b', label: '假通路', color: '#123456', mode: 'single', code1Pattern: '^FK\\d{7}$', code2Pattern: '', uppercase: true }];
  const scanner = loadScanner(s);
  scanner.setBrand('711');
  const events = [];
  // 9 碼：不像 7-11 的卡號也不像 8 碼檢核碼
  await scanner.handleIncomingBarcode('FK0001234', {}, (ev) => {
    events.push(ev.status);
    if (ev.status === 'need_face_value') scanner.provideFaceValue(500);
  });
  assert.ok(events.includes('brand_switched'));
  assert.equal(scanner.brandId, 'fake_b');
  assert.equal(scanner.scanMode, 'single');
  assert.equal(s.cards[0].brand, 'fake_b');
  assert.equal(s.cards[0].code2, '');
});

// ---------- 離線 / 版本 ----------

test('service worker cache version is bumped and caches the new wallet script offline', () => {
  const sw = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  assert.match(sw, /711-wallet-cache-v21/);
  assert.match(sw, /\.\/js\/wallet-view\.js\?v=21\.0/);
  assert.match(html, /js\/wallet-view\.js\?v=21\.0/);
  assert.doesNotMatch(html, /\?v=20\.0/);
  const assetVersions = [...sw.matchAll(/\?v=([\d.]+)/g)].map(m => m[1]);
  assert.ok(assetVersions.length > 0 && assetVersions.every(v => v === '21.0'));
  const htmlVersions = [...html.matchAll(/\?v=([\d.]+)/g)].map(m => m[1]);
  assert.ok(htmlVersions.length > 0 && htmlVersions.every(v => v === '21.0'));
  assert.match(html, /id="wallet-view"/);
  assert.match(html, /id="usage-prompt"/);
  assert.match(html, /id="app-menu"/);
});
