// 大量隨機操作序列對照簡單正確模型：兩台裝置各自操作、互相合併、重開，餘額不能比真實少 (重複扣款)，標「剩」時要剛好等於真實餘額
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const storageMod = require('../js/storage.js');
const CLOUD_CODE = fs.readFileSync(path.join(__dirname, '..', 'js', 'cloud-sync.js'), 'utf8');

// 假的 Firestore：所有裝置共用一份 remote
function makeCloud(storageRef, remote) {
  const fb = {
    collection: (...p) => ({ path: p.slice(1).join('/') }),
    doc: (...p) => ({ path: p.slice(1).join('/'), id: p[p.length - 1] }),
    getDocsFromServer: async () => ({ forEach: (fn) => { for (const [id, v] of remote.cards) fn({ id, data: () => JSON.parse(JSON.stringify(v)) }); } }),
    getDocFromServer: async () => ({ exists: () => false, data: () => null }),
    writeBatch: () => { const w = []; return { set: (ref, data) => w.push({ ref, data }), commit: async () => { for (const x of w) if (x.ref.path.includes('/cards/')) remote.cards.set(x.ref.id, JSON.parse(JSON.stringify(x.data))); } }; }
  };
  const sandbox = {
    console: { warn() {}, log() {} }, setTimeout: () => 0, clearTimeout() {}, navigator: { onLine: true }, Date: FakeDate,
    document: { addEventListener() {}, visibilityState: 'visible' },
    window: { cardStorage: storageRef() },
    mergeUsageInto: storageMod.mergeUsageInto,
    nextTimestamp: (prev) => { const p = prev ? FakeDate.parse(prev) : 0; return new FakeDate(Number.isFinite(p) && p >= FakeDate.now() ? p + 1 : FakeDate.now()).toISOString(); }
  };
  vm.runInNewContext(CLOUD_CODE, sandbox);
  const cloud = sandbox.window.cloudSync;
  cloud.fb = fb; cloud.db = {}; cloud.user = { uid: 'fake-uid' };
  return { cloud, sandbox };
}
const { CardStorage, mergeCardLists, getBalanceInfo } = storageMod;

const RealDate = Date;
let clock = RealDate.parse('2026-12-01T00:00:00.000Z');
class FakeDate extends RealDate {
  constructor(...a) { if (a.length === 0) super(clock); else super(...a); }
  static now() { return clock; }
}
FakeDate.parse = RealDate.parse; FakeDate.UTC = RealDate.UTC;

function memLS() {
  const m = new Map();
  return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), clear: () => m.clear() };
}

function rng(seed) { let s = seed >>> 0; return () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; }; }

async function runSeed(seed, steps = 120) {
  global.Date = FakeDate;
  const r = rng(seed);
  const pick = (arr) => arr[Math.floor(r() * arr.length)];
  const devs = [0, 1].map(() => ({ ls: memLS(), s: null }));
  const use = (d) => { global.localStorage = d.ls; return d.s; };
  for (const d of devs) { use(d); d.s = new CardStorage(); await d.s.init(); }
  const remote = { cards: new Map() };
  const truth = new Map(); // code -> { bal, face, spends: [{id, amt, known:Set}] }
  const knownBal = (t, di) => t.face - t.spends.filter(x => x.known.has(di)).reduce((a, x) => a + x.amt, 0);
  const spend = (t, di, amt) => { const id = 'sp' + (n++); t.spends.push({ id, amt, known: new Set([di]) }); t.bal -= amt; return id; };
  const realUse = new Map(); // usageId -> amount actually spent (0 = 沒刷)
  const log = [];
  const check = (where) => {
    for (const [di, d] of devs.entries()) {
      for (const c of d.s.cards) {
        const t = truth.get(c.code);
        if (!t) continue;
        const info = getBalanceInfo(c);
        const kb = knownBal(t, di);
        const ctx = `seed ${seed} ${where} dev${di} ${c.code} bal=${info.balance} exact=${info.exact} true=${t.bal} known=${kb}\n` + log.slice(-25).join('\n');
        assert.ok(info.balance >= t.bal - 1e-9, 'double deduct: ' + ctx);
        if (info.exact) assert.equal(info.balance, kb, 'exact but wrong: ' + ctx);
      }
    }
  };
  let n = 0;
  for (let i = 0; i < steps; i++) {
    clock += Math.floor(r() * 20 * 60 * 1000) + 1;
    const di = r() < 0.5 ? 0 : 1; const d = devs[di]; use(d);
    const cards = d.s.cards.filter(c => truth.has(c.code) && c.cardType !== 'item');
    const op = r();
    if (op < 0.08 || cards.length === 0) {
      const code = '99990000' + String(seed).padStart(4, '0') + String(n++).padStart(4, '0');
      const face = pick([100, 200, 500]);
      await d.s.addCard({ code1: code, code2: 'FAKE0001', faceValue: face });
      truth.set(code, { bal: face, face, spends: [] });
      log.push(`dev${di} add ${code} ${face}`);
    } else {
      const c = pick(cards); const t = truth.get(c.code);
      if (op < 0.2) {
        if (c.balance > 0 && t.bal > 0) {
          const amt = Math.min(t.bal, pick([10, 35, 50, 99]));
          spend(t, di, amt); await d.s.deductCard(c.id, amt); log.push(`dev${di} deduct ${c.code} ${amt}`);
        }
      } else if (op < 0.4) {
        // 在店裡出示條碼：可能真的有刷
        const ev = await d.s.recordPossibleUse(c.id, new Date(clock).toISOString());
        if (ev) {
          const amt = (r() < 0.7 && t.bal > 0) ? Math.min(t.bal, pick([20, 35, 60])) : 0;
          // 有刷但還沒補記：這台知道「有一筆沒記」(pending)，不算已知的扣款
          const sid = amt > 0 ? spend(t, -1, amt) : null; realUse.set(ev.id, { amt, sid, code: c.code }); log.push(`dev${di} use ${c.code} ${ev.id} spent ${amt}`);
        }
      } else if (op < 0.62) {
        const pend = d.s.getPendingUses();
        if (pend.length) {
          const p = pick(pend); const ru = realUse.get(p.event.id) || { amt: 0 }; const amt = ru.amt;
          const sp = (ru.sid && truth.get(ru.code)) ? truth.get(ru.code).spends.find(x => x.id === ru.sid) : null;
          const card = d.s.getCard(p.cardId);
          const how = r();
          if (how < 0.15) {
            // 按錯金額再復原
            if (card.balance > 0) {
              const res = await d.s.answerUsage(p.cardId, p.event.id, { type: 'paid', amount: 77 });
              await d.s.undoUsageAnswer(p.cardId, p.event.id, res.previousStatus);
              log.push(`dev${di} wrong+undo ${p.event.id}`);
            }
          } else if (how < 0.3) {
            await d.s.answerUsage(p.cardId, p.event.id, { type: pick(['unknown', 'skipped']) }); log.push(`dev${di} unknown ${p.event.id}`);
          } else if (amt > 0) {
            if (card.balance > 0) { await d.s.answerUsage(p.cardId, p.event.id, { type: 'paid', amount: amt }); if (sp) sp.known.add(di); log.push(`dev${di} paid ${p.event.id} ${amt}`); }
          } else {
            await d.s.answerUsage(p.cardId, p.event.id, { type: 'none' }); log.push(`dev${di} none ${p.event.id}`);
          }
        }
      } else if (op < 0.68) {
        await d.s.setVerifiedBalance(c.id, t.bal); t.spends.forEach(x => x.known.add(di)); log.push(`dev${di} verify ${c.code} ${t.bal}`);
      } else if (op < 0.72) {
        await d.s.skipAllPendingUses(''); log.push(`dev${di} skipAll`);
      } else if (op < 0.76) {
        await d.s.deleteCard(c.id); truth.delete(c.code); log.push(`dev${di} delete ${c.code}`);
      } else if (op < 0.84 && process.env.FUZZ_CLOUD !== '0') {
        // 透過雲端同步 (cloud-sync.js 的 syncNow)
        const { cloud, sandbox } = makeCloud(() => d.s, remote);
        sandbox.window.cardStorage = d.s;
        await cloud.syncNow();
        // 雲端裡的版本 = 這台合併後上傳的；之後同步的裝置會知道這台知道的
        d.cloudKnown = true;
        for (const t of truth.values()) for (const x of t.spends) { if (x.known.has(di)) x.known.add('cloud'); else if (x.known.has('cloud')) x.known.add(di); }
        log.push(`dev${di} cloudsync`);
      } else if (op < 0.9) {
        // 兩台合併 (同 mergeCardLists 規則)
        const [A, B] = devs;
        const del = storageMod.mergeCardLists ? { ...A.s.deletedIds, ...B.s.deletedIds } : {};
        const m = mergeCardLists(A.s.cards, B.s.cards, del);
        for (const x of devs) { use(x); x.s.deletedIds = { ...del }; x.s.cards = JSON.parse(JSON.stringify(m)); await x.s.persist(); }
        for (const t of truth.values()) for (const x of t.spends) { if (x.known.has(0) || x.known.has(1)) { x.known.add(0); x.known.add(1); }  }
        log.push('merge');
      } else {
        use(d); d.s = new CardStorage(); await d.s.init(); log.push(`dev${di} reopen`);
      }
    }
    check(`step ${i}`);
  }
  global.Date = RealDate;
}

console.warn = () => {}; console.log = () => {};
test('random op sequences on two devices keep balances honest', async () => {
  const seeds = Number(process.env.FUZZ_SEEDS || 300);
  try {
    for (let s = 1; s <= seeds; s++) await runSeed(s);
  } finally {
    global.Date = RealDate;
  }
});
