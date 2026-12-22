const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const {
  CardStorage,
  STORAGE_KEY,
  DELETED_KEY,
  classifyCardForCleanup,
  isDepletedCard
} = require('../js/storage.js');

function createMemoryLocalStorage() {
  const store = new Map();
  return {
    getItem(key) {
      return store.has(key) ? store.get(key) : null;
    },
    setItem(key, value) {
      store.set(key, String(value));
    },
    removeItem(key) {
      store.delete(key);
    },
    clear() {
      store.clear();
    }
  };
}

function createStorageWithCards(cards) {
  global.localStorage = createMemoryLocalStorage();
  const storage = new CardStorage();
  storage.cards = cards.map(card => ({ ...card }));
  storage.deletedIds = {};
  return storage;
}

function loadAppController(storage) {
  const appCode = fs.readFileSync(path.join(__dirname, '..', 'js', 'app.js'), 'utf8');
  const elements = new Map();

  function makeElement(id) {
    const classes = new Set();
    const listeners = new Map();
    const el = {
      id,
      textContent: '',
      classList: {
        add(cls) { classes.add(cls); },
        remove(cls) { classes.delete(cls); },
        contains(cls) { return classes.has(cls); }
      },
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      async click() {
        for (const fn of (listeners.get('click') || [])) {
          await fn({ target: el });
        }
      }
    };
    elements.set(id, el);
    return el;
  }

  const btnClean = makeElement('btn-clean-depleted');
  const modal = makeElement('clean-depleted-modal');
  const messageEl = makeElement('clean-depleted-message');
  const btnCancel = makeElement('btn-cancel-clean-depleted');
  const btnConfirm = makeElement('btn-confirm-clean-depleted');
  const btnClose = makeElement('btn-close-clean-depleted');

  const toasts = [];
  let confirmCalls = 0;
  let refreshCalls = 0;

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    localStorage: global.localStorage,
    window: {
      cardStorage: storage
    },
    document: {
      getElementById(id) {
        return elements.get(id) || null;
      },
      querySelectorAll() {
        return [];
      },
      addEventListener() {}
    },
    confirm() {
      confirmCalls += 1;
      return true;
    }
  };

  vm.runInNewContext(appCode, sandbox);
  const app = sandbox.window.app;
  app.showToast = (msg, type) => {
    toasts.push({ msg, type });
  };
  app.refreshUI = () => {
    refreshCalls += 1;
  };
  app.bindBackupEvents();

  return {
    app,
    btnClean,
    modal,
    messageEl,
    btnCancel,
    btnConfirm,
    btnClose,
    toasts,
    getConfirmCalls: () => confirmCalls,
    getRefreshCalls: () => refreshCalls
  };
}

test('Scenario 1-5: deleteDepletedCards preserves unredeemed items, active money, and ambiguous legacy cards while deleting only confirmed depleted cards', async () => {
  const sampleCards = [
    // 1. 未兌換商品券 -> 保留、不進 markDeleted
    { id: 'item-unredeemed', code: 'TEST-001', cardType: 'item', name: '測試商品券-未兌換', balance: 0, isRedeemed: false },
    { id: 'item-missing-flag', code: 'TEST-002', cardType: 'item', name: '測試商品券-缺狀態', balance: 0 },
    // 2. 已兌換商品券 -> 刪除、進 markDeleted
    { id: 'item-redeemed', code: 'TEST-003', cardType: 'item', name: '測試商品券-已兌換', balance: 0, isRedeemed: true },
    // 3. 餘額 0 金額卡 -> 刪除、進 markDeleted
    { id: 'money-zero', code: 'TEST-004', cardType: 'money', name: '測試金額卡-零元', faceValue: 100, balance: 0 },
    // 4. 餘額大於 0 金額卡 -> 保留、不進 markDeleted
    { id: 'money-active', code: 'TEST-005', cardType: 'money', name: '測試金額卡-有餘額', faceValue: 200, balance: 150 },
    // 金額卡缺餘額 / NaN -> 保守保留
    { id: 'money-nan', code: 'TEST-006', cardType: 'money', name: '測試金額卡-異常餘額', faceValue: 100, balance: Number.NaN },
    // 5a. 舊資料沒有 cardType，依既有規則可辨識為餘額 0 金額卡 -> 刪除、進 markDeleted
    { id: 'legacy-money-zero', code: 'TEST-007', name: '測試舊金額卡-零元', faceValue: 100, balance: 0 },
    // 5b. 舊資料沒有 cardType，餘額 > 0 金額卡 -> 保留、不進 markDeleted
    { id: 'legacy-money-active', code: 'TEST-008', name: '測試舊金額卡-有餘額', faceValue: 100, balance: 80 },
    // 5c. 舊資料沒有 cardType，無法辨識 / 缺 balance -> 必保留、不進 markDeleted
    { id: 'legacy-no-balance', code: 'TEST-009', name: '測試舊資料-缺餘額' },
    { id: 'legacy-null-balance', code: 'TEST-010', name: '測試舊資料-null餘額', balance: null },
    { id: 'legacy-empty-balance', code: 'TEST-011', name: '測試舊資料-空字串餘額', balance: '' },
    { id: 'legacy-with-itemName', code: 'TEST-012', name: '測試舊資料-含商品名稱', itemName: '測試咖啡', balance: 0 },
    { id: 'legacy-with-isRedeemed', code: 'TEST-013', name: '測試舊資料-含兌換欄位', balance: 0, isRedeemed: false },
    { id: 'unknown-type', code: 'TEST-014', cardType: 'coupon', name: '測試未知類型', balance: 0 }
  ];

  const storage = createStorageWithCards(sampleCards);
  const summary = storage.getDepletedCardsSummary();

  assert.equal(summary.totalCount, 3);
  assert.equal(summary.moneyCount, 2);
  assert.equal(summary.redeemedItemCount, 1);
  assert.equal(summary.moneyCount + summary.redeemedItemCount, summary.totalCount);
  assert.deepEqual(summary.ids.sort(), ['item-redeemed', 'legacy-money-zero', 'money-zero']);

  const deletedCount = await storage.deleteDepletedCards();
  assert.equal(deletedCount, 3);

  const remainingIds = storage.getCards().map(c => c.id);
  assert.deepEqual(remainingIds, [
    'item-unredeemed',
    'item-missing-flag',
    'money-active',
    'money-nan',
    'legacy-money-active',
    'legacy-no-balance',
    'legacy-null-balance',
    'legacy-empty-balance',
    'legacy-with-itemName',
    'legacy-with-isRedeemed',
    'unknown-type'
  ]);

  // 驗證 markDeleted 只記錄實際刪除的 3 張卡
  const deletedIds = Object.keys(storage.deletedIds).sort();
  assert.deepEqual(deletedIds, ['item-redeemed', 'legacy-money-zero', 'money-zero']);

  // 驗證 localStorage 同步寫入一致
  const savedCards = JSON.parse(global.localStorage.getItem(STORAGE_KEY));
  const savedDeleted = JSON.parse(global.localStorage.getItem(DELETED_KEY));
  assert.deepEqual(savedCards.map(c => c.id), remainingIds);
  assert.deepEqual(Object.keys(savedDeleted).sort(), ['item-redeemed', 'legacy-money-zero', 'money-zero']);
});

test('Scenario 6: N === 0 shows hint, does not open confirm dialog, and does not delete or persist', async () => {
  const storage = createStorageWithCards([
    { id: 'item-unredeemed', code: 'TEST-101', cardType: 'item', name: '測試商品券', balance: 0, isRedeemed: false },
    { id: 'money-active', code: 'TEST-102', cardType: 'money', name: '測試金額卡', faceValue: 100, balance: 150 },
    { id: 'legacy-unknown', code: 'TEST-103', name: '測試舊資料-缺餘額' }
  ]);

  let deleteCalled = false;
  const origDelete = storage.deleteDepletedCards.bind(storage);
  storage.deleteDepletedCards = async () => {
    deleteCalled = true;
    return origDelete();
  };

  const ui = loadAppController(storage);
  await ui.btnClean.click();

  assert.equal(ui.modal.classList.contains('active'), false);
  assert.equal(ui.getConfirmCalls(), 0);
  assert.equal(deleteCalled, false);
  assert.equal(ui.toasts.length, 1);
  assert.match(ui.toasts[0].msg, /沒有可清理/);
  assert.equal(storage.getCards().length, 3);
  assert.deepEqual(storage.deletedIds, {});
});

test('UI confirmation dialog displays exact breakdown and deletes only on confirm', async () => {
  const storage = createStorageWithCards([
    { id: 'item-unredeemed', code: 'TEST-201', cardType: 'item', name: '測試商品券-未兌換', balance: 0, isRedeemed: false },
    { id: 'item-redeemed', code: 'TEST-202', cardType: 'item', name: '測試商品券-已兌換', balance: 0, isRedeemed: true },
    { id: 'money-zero', code: 'TEST-203', cardType: 'money', name: '測試金額卡-零元', faceValue: 100, balance: 0 },
    { id: 'legacy-money-zero', code: 'TEST-204', name: '測試舊金額卡-零元', faceValue: 100, balance: 0 },
    { id: 'money-active', code: 'TEST-205', cardType: 'money', name: '測試金額卡-有餘額', faceValue: 200, balance: 150 }
  ]);

  const ui = loadAppController(storage);

  // 點擊「清理已用完」開啟確認視窗
  await ui.btnClean.click();
  assert.equal(ui.modal.classList.contains('active'), true);
  assert.equal(
    ui.messageEl.textContent,
    '會刪除 3 張：金額卡 2 張、已兌換商品券 1 張；未兌換的不會刪'
  );

  // 點擊取消不刪除
  await ui.btnCancel.click();
  assert.equal(ui.modal.classList.contains('active'), false);
  assert.equal(storage.getCards().length, 5);
  assert.deepEqual(storage.deletedIds, {});

  // 再次開啟並確認刪除
  await ui.btnClean.click();
  assert.equal(ui.modal.classList.contains('active'), true);
  await ui.btnConfirm.click();

  assert.equal(ui.modal.classList.contains('active'), false);
  assert.equal(ui.getRefreshCalls(), 1);
  assert.deepEqual(storage.getCards().map(c => c.id), ['item-unredeemed', 'money-active']);
  assert.deepEqual(Object.keys(storage.deletedIds).sort(), ['item-redeemed', 'legacy-money-zero', 'money-zero']);
  assert.equal(ui.toasts[0].msg, '🧹 已清理 3 張已用完卡片');
});

test('Helper classification edge cases', () => {
  assert.equal(classifyCardForCleanup(null), 'unknown');
  assert.equal(isDepletedCard(null), false);
  assert.equal(isDepletedCard({ cardType: 'item', balance: 0, isRedeemed: 'true' }), false);
  assert.equal(isDepletedCard({ cardType: 'money', balance: '0' }), true);
  assert.equal(isDepletedCard({ cardType: 'money', balance: Infinity }), false);
  assert.equal(isDepletedCard({ cardType: 'money', balance: false }), false);
});
