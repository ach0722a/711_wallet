// 第二輪：CSV 沒記次數、較舊 JSON 備份覆蓋匯入 vs 雲端較新版本
const test = require('node:test');
const assert = require('node:assert/strict');
const storageMod = require('../js/storage.js');
const { CardStorage, getBalanceLabel } = storageMod;

function memLS() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear() };
}
async function freshStorage() {
  global.localStorage = memLS();
  const s = new CardStorage();
  s.db = null;
  await s.init();
  return s;
}
const quiet = () => { console.warn = () => {}; console.log = () => {}; };

test('CSV round trip keeps "有 N 次沒記" so the balance still shows 最多剩', async () => {
  quiet();
  const a = await freshStorage();
  const c = await a.addCard({ code1: '0099990000111122223333', code2: 'FAKE0001', faceValue: 500 });
  await a.deductCard(c.id, 35);
  await a.recordPossibleUse(c.id, new Date(Date.now() - 3600e3).toISOString());
  await a.recordPossibleUse(c.id, new Date(Date.now() - 7200e3).toISOString());
  assert.equal(getBalanceLabel(a.getCard(c.id)), '最多剩 $465・有 2 次沒記');
  const csv = a.exportCSV();
  assert.match(csv.split('\r\n')[0], /,沒記次數$/);

  const b = await freshStorage();
  const res = await b.importTextOrCSV(csv);
  assert.equal(res.added.length, 1);
  const card = b.cards[0];
  assert.equal(card.code1, '0099990000111122223333', 'leading zero kept');
  assert.equal(getBalanceLabel(card), '最多剩 $465・有 2 次沒記');
  // 再匯出一次也一樣
  assert.match(b.exportCSV().split('\r\n')[1], /,2$/);
});

test('old 11-column CSV without 沒記次數 still imports with an exact balance', async () => {
  quiet();
  const csv = '\uFEFF卡片名稱,主條碼,第一段(卡號),第二段(檢核碼),面額,剩餘餘額,狀態,備註,建立時間,最後更新時間,品牌\r\n'
    + '"舊卡","\t9999000044445555","\t9999000044445555","\tFAKE0002",300,120,使用中,"","2026-12-01T00:00:00.000Z","2026-12-02T00:00:00.000Z","7-11"';
  const b = await freshStorage();
  const res = await b.importTextOrCSV(csv);
  assert.equal(res.added.length, 1);
  assert.equal(getBalanceLabel(b.cards[0]), '剩 $120');
});

// ---------- 較舊 JSON 備份匯入 vs 雲端 ----------
// 固定時鐘：每一步由測試自己往前推，不靠真實時間 (電腦很忙或同一毫秒時結果才不會變)
const RealDate = Date;
let clock = 0;
class FixedDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock); else super(...a); }
  static now() { return clock; }
}
async function withFixedClock(fn) {
  clock = RealDate.parse('2026-12-01T08:00:00.000Z');
  global.Date = FixedDate;
  try { await fn(); } finally { global.Date = RealDate; }
}
const later = (ms = 60000) => { clock += ms; };
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function fakeCloud(storage, remote) {
  const fb = {
    collection: (...p) => ({ path: p.slice(1).join('/') }),
    doc: (...p) => ({ path: p.slice(1).join('/'), id: p[p.length - 1] }),
    getDocsFromServer: async () => ({ forEach: (fn) => { for (const [id, v] of remote) fn({ id, data: () => JSON.parse(JSON.stringify(v)) }); } }),
    getDocFromServer: async () => ({ exists: () => false, data: () => null }),
    writeBatch: () => { const w = []; return { set: (ref, data) => w.push({ ref, data }), commit: async () => { for (const x of w) if (x.ref.path.includes('/cards/')) remote.set(x.ref.id, JSON.parse(JSON.stringify(x.data))); } }; }
  };
  const sandbox = {
    console: { warn() {}, log() {} }, setTimeout: () => 0, clearTimeout() {}, navigator: { onLine: true }, Date: FixedDate,
    document: { addEventListener() {}, visibilityState: 'visible' },
    window: { cardStorage: storage },
    mergeUsageInto: storageMod.mergeUsageInto,
    nextTimestamp: (prev) => new FixedDate(Math.max(FixedDate.now(), (prev ? FixedDate.parse(prev) : 0) + 1)).toISOString()
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'js', 'cloud-sync.js'), 'utf8'), sandbox);
  const cloud = sandbox.window.cloudSync;
  cloud.fb = fb; cloud.db = {}; cloud.user = { uid: 'fake-uid' };
  return cloud;
}

test('a card deleted and synced, then restored from an older JSON backup, is not deleted again by the cloud', () => withFixedClock(async () => {
  quiet();
  const remote = new Map();
  const s = await freshStorage();
  const cloud = fakeCloud(s, remote);
  const c = await s.addCard({ code1: '9999000055556666', code2: 'FAKE0003', faceValue: 300 });
  await s.deductCard(c.id, 50);
  const backup = s.exportJSON();
  await cloud.syncNow();
  later();
  await s.deleteCard(c.id);
  await cloud.syncNow();
  assert.equal(s.cards.length, 0);
  assert.equal(Object.keys(s.deletedIds).length, 0, 'tombstone was pushed and cleared locally');
  assert.equal(remote.get(c.id).deleted, true);

  // 刪錯了，用較舊的備份匯回來 (介面上的匯入是 merge)
  later();
  const res = await s.importJSON(backup, 'merge');
  assert.equal(res.addedCount, 1);
  await cloud.syncNow();
  assert.equal(s.cards.length, 1, 'restored card must survive the next sync');
  assert.equal(getBalanceLabel(s.cards[0]), '剩 $250');
  assert.ok(!remote.get(c.id).deleted, 'restored card is uploaded so other devices get it back too');

  // 之後真的刪掉，還是刪得掉
  later();
  await s.deleteCard(s.cards[0].id);
  await cloud.syncNow();
  assert.equal(s.cards.length, 0);
  assert.equal(remote.get(c.id).deleted, true);
}));

test('the restore also wins when the backup is imported in the same millisecond as the synced delete', () => withFixedClock(async () => {
  quiet();
  const remote = new Map();
  const s = await freshStorage();
  const cloud = fakeCloud(s, remote);
  const c = await s.addCard({ code1: '9999000066667777', code2: 'FAKE0005', faceValue: 300 });
  const backup = s.exportJSON();
  await cloud.syncNow();
  later();
  await s.deleteCard(c.id);
  await cloud.syncNow();
  // 不推時鐘：匯入時間和雲端刪除紀錄同一毫秒
  await s.importJSON(backup, 'merge');
  await cloud.syncNow();
  assert.equal(s.cards.length, 1, 'a tie keeps the restored card (data must not disappear)');
  assert.ok(!remote.get(c.id).deleted);
}));

test('importing an older backup on a fresh device does not override newer cloud balances', () => withFixedClock(async () => {
  quiet();
  const remote = new Map();
  const a = await freshStorage();
  const cloudA = fakeCloud(a, remote);
  const c = await a.addCard({ code1: '9999000077778888', code2: 'FAKE0004', faceValue: 500 });
  const backup = a.exportJSON();
  later();
  await a.deductCard(c.id, 120);
  await cloudA.syncNow();

  const b = await freshStorage();
  await b.importJSON(backup, 'merge');
  assert.equal(getBalanceLabel(b.cards[0]), '剩 $500');
  await fakeCloud(b, remote).syncNow();
  assert.equal(b.cards.length, 1, 'no duplicate');
  assert.equal(getBalanceLabel(b.cards[0]), '剩 $380');
}));

test('an old-format backup (bare array, only "code", no timestamps) also restores a card deleted on the cloud', () => withFixedClock(async () => {
  quiet();
  const remote = new Map();
  const s = await freshStorage();
  const cloud = fakeCloud(s, remote);
  const c = await s.addCard({ code1: '9999000088889999', faceValue: 200 });
  await cloud.syncNow();
  later();
  await s.deleteCard(c.id);
  await cloud.syncNow();
  assert.equal(remote.get(c.id).deleted, true);

  later();
  const oldBackup = JSON.stringify([{ id: c.id, code: '9999000088889999', name: '舊卡', faceValue: 200, balance: 150 }]);
  const res = await s.importJSON(oldBackup, 'merge');
  assert.equal(res.addedCount, 1);
  await cloud.syncNow();
  assert.equal(s.cards.length, 1, 'restored card must survive the next sync');
  assert.equal(s.cards[0].code1, '9999000088889999');
  assert.equal(getBalanceLabel(s.cards[0]), '剩 $150');
  assert.ok(!remote.get(c.id).deleted);
}));
