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
