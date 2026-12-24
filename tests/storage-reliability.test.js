const test = require('node:test');
const assert = require('node:assert/strict');

const storageMod = require('../js/storage.js');
const { CardStorage, STORAGE_KEY, DELETED_KEY } = storageMod;

function createMemoryLocalStorage(opts = {}) {
  const store = new Map();
  let quotaExceeded = Boolean(opts.quotaExceeded);
  return {
    _store: store,
    setQuotaExceeded(v) { quotaExceeded = v; },
    getItem(key) { return store.has(key) ? store.get(key) : null; },
    setItem(key, value) {
      if (quotaExceeded && key === STORAGE_KEY) {
        const err = new Error('QuotaExceededError');
        err.name = 'QuotaExceededError';
        throw err;
      }
      store.set(key, String(value));
    },
    removeItem(key) { store.delete(key); },
    clear() { store.clear(); }
  };
}

function setupFreshStorage() {
  global.localStorage = createMemoryLocalStorage();
  const s = new CardStorage();
  return s;
}

test('syncAndLoad merges by updatedAt instead of letting stale localStorage overwrite newer IDB', async () => {
  const s = setupFreshStorage();
  const staleCard = {
    id: 'c1', code: '9999000011112222', cardType: 'money', name: '測試卡',
    faceValue: 100, balance: 100, status: 'active',
    createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T01:00:00.000Z', history: []
  };
  const newerCard = {
    ...staleCard, balance: 20, updatedAt: '2026-12-22T05:00:00.000Z'
  };

  global.localStorage.setItem(STORAGE_KEY, JSON.stringify([staleCard]));
  s.db = {}; // mock presence
  s.getAllFromIDB = async () => [newerCard];
  s.saveAllToIDB = async () => {};

  await s.syncAndLoad();
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].balance, 20, 'newer IDB balance must win over stale localStorage');
});

test('syncAndLoad does not resurrect deleted cards using deletedIds tombstone', async () => {
  const s = setupFreshStorage();
  const deletedCard = {
    id: 'c_del', code: '9999000011110001', cardType: 'money', name: '已刪卡',
    faceValue: 100, balance: 100, status: 'active',
    createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T01:00:00.000Z', history: []
  };
  const keptCard = {
    id: 'c_keep', code: '9999000011110002', cardType: 'money', name: '保留卡',
    faceValue: 100, balance: 50, status: 'active',
    createdAt: '2026-12-22T01:00:00.000Z', updatedAt: '2026-12-22T02:00:00.000Z', history: []
  };

  global.localStorage.setItem(STORAGE_KEY, JSON.stringify([deletedCard, keptCard]));
  s.deletedIds = { c_del: '2026-12-22T03:00:00.000Z' };
  s.db = {};
  s.getAllFromIDB = async () => [keptCard];
  s.saveAllToIDB = async () => {};

  await s.syncAndLoad();
  assert.deepEqual(s.cards.map(c => c.id), ['c_keep']);
});

test('persist strips large photos from localStorage snapshot so localStorage never blows 5MB quota', async () => {
  const s = setupFreshStorage();
  const fakePhoto = 'data:image/jpeg;base64,' + 'A'.repeat(200000);
  await s.addCard({
    code1: '9999000011112222',
    name: '帶照片測試卡',
    faceValue: 100,
    balance: 100,
    photoUrl: fakePhoto
  });
  const savedLs = JSON.parse(global.localStorage.getItem(STORAGE_KEY));
  assert.equal(savedLs.length, 1);
  assert.equal(savedLs[0].photoUrl || '', '', 'localStorage snapshot should not embed large base64 photos');
  assert.equal(s.cards[0].photoUrl, fakePhoto, 'in-memory card still retains photoUrl');
});

test('CSV export preserves item voucher status, prevents formula injection, and round-trips all fields including commas and code2', async () => {
  const s = setupFreshStorage();
  s.saveBrand({
    id: 'brand_fami', label: '全家', color: '#0066B3', mode: 'single',
    code1Pattern: '^[A-Za-z0-9]{12,20}$', code2Pattern: '', uppercase: true
  });
  await s.addCard({
    brand: '711',
    code1: '9999123412341234',
    code2: 'TEST1234',
    cardType: 'money',
    name: '測試卡,含逗號',
    faceValue: 500,
    balance: 250,
    note: '=SUM(A1)'
  });
  await s.addCard({
    brand: '711',
    code1: '9999567856785678',
    code2: 'ITEM5678',
    cardType: 'item',
    itemName: '熱美式',
    name: '熱美式',
    isRedeemed: false
  });

  const csv = s.exportCSV();
  assert.match(csv, /未兌換/, 'unredeemed item voucher must not be exported as 已用完');
  assert.doesNotMatch(csv, /"=SUM\(A1\)"/, 'formula cell must be neutralized');

  await s.clearAll();
  const res = await s.importTextOrCSV(csv);
  assert.equal(res.added.length, 2, 'both cards including comma-named card must restore');

  const moneyCard = s.cards.find(c => c.code1 === '9999123412341234');
  assert.ok(moneyCard, 'comma-named money card restored');
  assert.equal(moneyCard.name, '測試卡,含逗號');
  assert.equal(moneyCard.code2, 'TEST1234');
  assert.equal(moneyCard.faceValue, 500);
  assert.equal(moneyCard.balance, 250);

  const itemCard = s.cards.find(c => c.code1 === '9999567856785678');
  assert.ok(itemCard, 'item voucher restored');
  assert.equal(itemCard.cardType, 'item');
  assert.equal(itemCard.code2, 'ITEM5678');
  assert.equal(itemCard.isRedeemed, false);
});

test('JSON import merges custom brands, normalizes missing id, clears deletedIds tombstones, and returns real addedCount', async () => {
  const s = setupFreshStorage();
  const c = await s.addCard({ code1: '9999000011119999', name: '原本的卡', faceValue: 100 });
  const exported = s.exportJSON();

  // Re-importing identical JSON in merge mode should report addedCount = 0
  const dupRes = await s.importJSON(exported, 'merge');
  assert.equal(dupRes.addedCount, 0);

  // Delete card (creates tombstone), then import old backup -> tombstone must be cleared
  await s.deleteCard(c.id);
  assert.ok(s.deletedIds[c.id]);
  const restoreRes = await s.importJSON(exported, 'merge');
  assert.equal(restoreRes.addedCount, 1);
  assert.equal(s.deletedIds[c.id], undefined, 'restored card tombstone must be cleared');

  // Import JSON with custom brand & a card missing id
  const payload = {
    cards: [{ code: '9999000022228888', name: '缺ID卡', balance: 50, faceValue: 100, brand: 'brand_custom1' }],
    settings: {
      brands: [
        { id: '711', label: '7-11', color: '#008148', mode: 'dual', code1Pattern: '^\\d{10,24}$', code2Pattern: '^[A-Za-z0-9]{8}$', uppercase: true },
        { id: 'brand_custom1', label: '萊爾富', color: '#E60012', mode: 'single', code1Pattern: '', code2Pattern: '', uppercase: false }
      ]
    }
  };
  const brandRes = await s.importJSON(JSON.stringify(payload), 'merge');
  assert.equal(brandRes.addedCount, 1);
  assert.ok(s.getBrands().some(b => b.id === 'brand_custom1'), 'custom brand must be merged');
  const importedNoId = s.cards.find(x => x.code === '9999000022228888');
  assert.ok(importedNoId && typeof importedNoId.id === 'string' && importedNoId.id.length > 0, 'missing id must be generated');
});

test('getStats todaySpent uses local date (not UTC) and excludes manual balance edits', async () => {
  const s = setupFreshStorage();
  const now = new Date();
  // Today at 00:30 local time (in UTC+8 this is yesterday in UTC)
  const localEarlyMorning = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 30, 0);
  const c = await s.addCard({ code1: '9999000033334444', name: '時區測試卡', faceValue: 100, balance: 100 });
  c.history.unshift({
    date: localEarlyMorning.toISOString(),
    type: 'deduct',
    amount: 35,
    balanceAfter: 65,
    note: '凌晨消費'
  });
  c.balance = 65;

  // Manual balance edit lowering balance should NOT count as todaySpent
  await s.updateCard(c.id, { balance: 50, historyNote: '手動更正餘額', historyType: 'edit' });

  const stats = s.getStats();
  assert.equal(stats.todaySpent, 35);
});

test('amount validation rejects negative face values and updateCard logs historyNote even when balance is unchanged', async () => {
  const s = setupFreshStorage();
  const neg = await s.addCard({ code1: '9999000044445555', name: '負額防呆', faceValue: -50, balance: -50 });
  assert.ok(neg.faceValue >= 0 && neg.balance >= 0, 'balance and faceValue must never be negative');

  const histBefore = neg.history.length;
  await s.renameCard(neg.id, '新名稱');
  assert.equal(s.getCard(neg.id).history.length, histBefore + 1, 'renameCard must record history entry');

  // Over-deduct on $30 card with $50 spend
  const c2 = await s.addCard({ code1: '9999000044446666', name: '超扣卡', faceValue: 100, balance: 30 });
  await s.deductCard(c2.id, 50);
  const lastHist = s.getCard(c2.id).history[0];
  assert.equal(lastHist.amount, 30);
  assert.match(lastHist.note, /30/, 'over-deduct note should reflect actual deducted $30');
});

test('multi-tab reloadFromStorage merges concurrent writes without losing cards or deductions', async () => {
  const sharedLs = createMemoryLocalStorage();
  global.localStorage = sharedLs;

  const tabA = new CardStorage();
  const initCard = await tabA.addCard({ code1: '9999000055550000', name: '初始卡', faceValue: 100, balance: 100 });

  // Tab B loads same initial state
  const tabB = new CardStorage();
  await tabB.syncAndLoad();

  // Tab A deducts $40 and adds Card A
  await tabA.deductCard(initCard.id, 40);
  await tabA.addCard({ code1: '9999000055551111', name: '分頁A卡', faceValue: 200, balance: 200 });

  // Tab B (stale memory) adds Card B — persist must merge with latest storage first!
  await tabB.addCard({ code1: '9999000055552222', name: '分頁B卡', faceValue: 50, balance: 50 });

  // Reload fresh Tab C to check surviving data
  const tabC = new CardStorage();
  await tabC.syncAndLoad();
  const names = tabC.cards.map(c => c.name).sort();
  assert.deepEqual(names, ['分頁A卡', '分頁B卡', '初始卡']);
  assert.equal(tabC.cards.find(c => c.name === '初始卡').balance, 60);
});

test('auto migration upgrades 947af29 data, preserves pre-migration backup, and keeps all cards/settings intact', async () => {
  const ls = createMemoryLocalStorage();
  global.localStorage = ls;

  // Simulate exact 947af29 localStorage format (no schema version, inline photoUrl, legacy card without cardType, custom brand)
  const v1Photo = 'data:image/jpeg;base64,' + 'B'.repeat(40000);
  const v1Cards = [
    {
      id: 'card_v1_money',
      code: '9999000011110001',
      code1: '9999000011110001',
      code2: 'OLD12345',
      brand: 'brand_fami',
      cardType: 'money',
      name: '舊版金額卡',
      faceValue: 200,
      balance: 135,
      status: 'active',
      photoUrl: v1Photo,
      createdAt: '2026-12-20T01:00:00.000Z',
      updatedAt: '2026-12-21T01:00:00.000Z',
      history: []
    },
    {
      // legacy card without cardType or id
      code: '9999000011110002',
      name: '超舊卡缺ID',
      faceValue: 100,
      balance: 100,
      createdAt: '2026-12-19T01:00:00.000Z',
      updatedAt: '2026-12-19T01:00:00.000Z'
    }
  ];
  const v1Settings = {
    theme: 'dark',
    brands: [
      { id: '711', label: '7-11', color: '#008148', mode: 'dual', code1Pattern: '^\\d{10,24}$', code2Pattern: '^[A-Za-z0-9]{8}$', uppercase: true },
      { id: 'brand_fami', label: '全家', color: '#0066B3', mode: 'single', code1Pattern: '', code2Pattern: '', uppercase: true }
    ]
  };
  ls.setItem(STORAGE_KEY, JSON.stringify(v1Cards));
  ls.setItem(storageMod.SETTINGS_KEY, JSON.stringify(v1Settings));
  ls.setItem(DELETED_KEY, JSON.stringify({ old_deleted_1: '2026-12-18T00:00:00.000Z' }));

  const s = new CardStorage();
  const idbBackupSaved = [];
  s.saveMigrationBackupToIDB = async (snap) => { idbBackupSaved.push(snap); };
  s.loadSettingsFromLocalStorage();
  s.loadDeletedIdsFromLocalStorage();
  // Simulate v1 load + migration
  s.cards = v1Cards;
  const migRes = await s.runMigrationIfNeeded();

  assert.equal(migRes.migrated, true);
  assert.equal(migRes.count, 2);
  assert.equal(ls.getItem(storageMod.SCHEMA_VERSION_KEY), String(storageMod.CURRENT_SCHEMA_VERSION));

  // Pre-migration backup exists in localStorage
  const lsBackup = JSON.parse(ls.getItem(storageMod.MIGRATION_BACKUP_KEY));
  assert.ok(lsBackup && lsBackup.cards.length === 2, 'pre-migration backup must be saved before migration');

  // All cards, balances, photos, and brands preserved
  assert.equal(s.cards.length, 2);
  const c1 = s.cards.find(c => c.code === '9999000011110001');
  assert.equal(c1.balance, 135);
  assert.equal(c1.code2, 'OLD12345');
  assert.equal(c1.photoUrl, v1Photo);
  const c2 = s.cards.find(c => c.code === '9999000011110002');
  assert.ok(c2.id && c2.id.length > 0, 'legacy card without id gets normalized id');
  assert.ok(s.getBrands().some(b => b.id === 'brand_fami'), 'custom brands preserved');
  assert.equal(s.deletedIds.old_deleted_1, '2026-12-18T00:00:00.000Z');

  // LocalStorage snapshot after migration has inline photo stripped
  const afterLs = JSON.parse(ls.getItem(STORAGE_KEY));
  assert.equal(afterLs.find(c => c.code === '9999000011110001').photoUrl, '');
});

test('migration failure does not lose original cards', async () => {
  const ls = createMemoryLocalStorage();
  global.localStorage = ls;
  const origCards = [{ id: 'c_safe', code: '9999000099998888', name: '保護卡', faceValue: 100, balance: 80, updatedAt: '2026-12-22T00:00:00.000Z' }];
  ls.setItem(STORAGE_KEY, JSON.stringify(origCards));

  const s = new CardStorage();
  s.cards = origCards;
  s.persist = async () => { throw new Error('Simulated disk failure'); };
  const migRes = await s.runMigrationIfNeeded();
  assert.equal(migRes.migrated, false);
  assert.equal(s.cards.length, 1);
  assert.equal(s.cards[0].id, 'c_safe');
  assert.equal(ls.getItem(storageMod.SCHEMA_VERSION_KEY), null, 'schema version must not bump on failure');
});
