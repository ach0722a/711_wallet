/**
 * 7-11 商品卡皮夾 - 資料持久化與雙重儲存管理模組 (storage.js)
 * 
 * 設計思路與技術亮點：
 * 1. 雙重保險機制 (LocalStorage + IndexedDB 同步)：雙向防呆，一方遺失另一方自動還原。
 * 2. 永久儲存請求 (Persistent Storage API)：主動告知手機瀏覽器勿自動清理此應用資料。
 * 3. 完整歷程記錄：每次手動改餘額、扣款消費均有時間與金額紀錄。
 * 4. 一鍵 CSV / JSON 匯入匯出：支援備份到本機檔案或 Excel。
 */

// 注意：儲存 key 沿用舊名，改名後既有資料才不會遺失
const STORAGE_KEY = '711_cards_data_v1';
const SETTINGS_KEY = '711_settings_v1';
const DB_NAME = '711CardWalletDB';
const DB_VERSION = 1;
const STORE_NAME = 'cards';

const DELETED_KEY = '711_deleted_ids_v1';

// 條碼分流：通路品牌由使用者在「設定」自行新增，預設只有 7-11 (舊資料沒有 brand 欄位一律視為 7-11)
// 檢查規則皆為正規表示式字串，留空代表不檢查
//   mode:         'dual' 雙段 (卡號 + 檢核碼) | 'single' 單段
//   code1Pattern: 第一段 (主條碼) 必須符合的格式
//   code2Pattern: 第二段 (檢核碼) 必須符合的格式，僅雙段模式使用
//   uppercase:    存檔前是否把英文字母轉大寫
// 內建的 Firebase 專案設定 (這些值本來就會公開在網頁上，資料安全靠 Firestore 安全規則保護)
const DEFAULT_FIREBASE_CONFIG = {
  apiKey: 'AIzaSyDahlDr4Hv8LHCSwQBsWJZZsT52O1ZGS7k',
  authDomain: 'wallet-be3b4.firebaseapp.com',
  projectId: 'wallet-be3b4',
  storageBucket: 'wallet-be3b4.firebasestorage.app',
  messagingSenderId: '871997545197',
  appId: '1:871997545197:web:bb422032ab362f63ae4ae4',
  // Firestore 資料庫 ID (主控台顯示的名稱)；連不上時同步模組會自動改試 (default)
  databaseId: 'default'
};

const DEFAULT_BRAND = '711';
const DEFAULT_BRANDS = [
  {
    id: DEFAULT_BRAND,
    label: '7-11',
    color: '#008148',
    mode: 'dual',
    code1Pattern: '^\\d{10,24}$',
    code2Pattern: '^[A-Za-z0-9]{8}$',
    uppercase: true
  }
];

// 把使用者輸入的規則字串轉成 RegExp，格式錯誤時回傳 null 代表不檢查
function compilePattern(pattern) {
  if (!pattern) return null;
  try {
    return new RegExp(pattern);
  } catch (e) {
    return null;
  }
}

// 解析有效的有限數值 (排除 null / undefined / 空字串 / 布林 / NaN / Infinity)
function parseFiniteNumber(value) {
  if (value === null || value === undefined || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

// 依既有資料規則判斷卡片類型：'item' (商品兌換券) | 'money' (金額卡) | 'unknown' (無法辨識，保守保留)
// 既有程式以 cardType === 'item' 區分商品券，舊資料 (如 batchAddCards 或早期金額卡) 可能沒有 cardType 欄位；
// 若缺少 cardType 但帶有商品券欄位特徵 (非空 itemName 或布林 isRedeemed)，或缺乏有效數值 balance，皆視為 unknown 保守保留
function classifyCardForCleanup(card) {
  if (!card || typeof card !== 'object') return 'unknown';

  if (card.cardType === 'item') return 'item';
  if (card.cardType === 'money') return 'money';

  if (card.cardType !== undefined && card.cardType !== null && card.cardType !== '') {
    return 'unknown';
  }

  const hasItemName = typeof card.itemName === 'string' && card.itemName.trim() !== '';
  const hasIsRedeemed = typeof card.isRedeemed === 'boolean';
  if (hasItemName || hasIsRedeemed) {
    return 'unknown';
  }

  if (parseFiniteNumber(card.balance) === null) {
    return 'unknown';
  }

  return 'money';
}

// 判斷單張卡片是否已用完 (商品券只看 isRedeemed === true；金額卡看有效數值 balance <= 0；不明舊資料保守保留)
function isDepletedCard(card) {
  const type = classifyCardForCleanup(card);
  if (type === 'item') {
    return card.isRedeemed === true;
  }
  if (type === 'money') {
    const balance = parseFiniteNumber(card.balance);
    return balance !== null && balance <= 0;
  }
  return false;
}

class CardStorage {
  constructor() {
    this.cards = [];
    this.settings = {
      defaultFaceValue: 100,
      vibrationEnabled: true,
      soundEnabled: true,
      highBrightnessReminder: true,
      duplicateCooldownSeconds: 2,
      theme: 'dark',
      brands: DEFAULT_BRANDS.map(b => ({ ...b })),
      brandsUpdatedAt: '',
      firebaseConfig: DEFAULT_FIREBASE_CONFIG
    };
    // 雲端同步用：刪除墓碑 { id: 刪除時間 }，讓其他裝置也知道要刪
    this.deletedIds = {};
    // 每次資料變動後呼叫 (雲端同步模組會掛在這裡)
    this.onChange = null;
    this.onSettingsChange = null;
    this.db = null;
    this.initialized = false;
  }

  // 初始化儲存庫 (開啟 IndexedDB、LocalStorage 與請求持久化)
  async init() {
    if (this.initialized) return;

    // 1. 請求瀏覽器持久化儲存權限 (防止 iOS/Android 空間清理時被自動回收)
    if (navigator.storage && navigator.storage.persist) {
      try {
        const isPersisted = await navigator.storage.persist();
        console.log(`[Storage] 持久化儲存狀態: ${isPersisted ? '已永久鎖定 (持久)' : '標準模式'}`);
      } catch (e) {
        console.warn('[Storage] 請求持久化失敗:', e);
      }
    }

    // 2. 讀取設定
    try {
      const savedSettings = localStorage.getItem(SETTINGS_KEY);
      if (savedSettings) {
        this.settings = { ...this.settings, ...JSON.parse(savedSettings) };
      }
    } catch (e) {
      console.warn('[Storage] 讀取設定失敗:', e);
    }

    // 手機裡存的是舊版內建設定 ➔ 換成最新的內建設定
    const savedConfig = this.settings.firebaseConfig;
    if (savedConfig && savedConfig.projectId === DEFAULT_FIREBASE_CONFIG.projectId) {
      this.settings.firebaseConfig = DEFAULT_FIREBASE_CONFIG;
    }

    if (!Array.isArray(this.settings.brands) || !this.settings.brands.some(b => b.id === DEFAULT_BRAND)) {
      this.settings.brands = [...DEFAULT_BRANDS.map(b => ({ ...b })), ...(this.settings.brands || [])];
    }

    try {
      this.deletedIds = JSON.parse(localStorage.getItem(DELETED_KEY) || '{}') || {};
    } catch (e) {
      this.deletedIds = {};
    }

    // 3. 連線 IndexedDB
    try {
      this.db = await this.openIndexedDB();
    } catch (e) {
      console.warn('[Storage] IndexedDB 初始化失敗，降級使用 LocalStorage:', e);
    }

    // 4. 雙向同步載入資料
    await this.syncAndLoad();
    this.initialized = true;
  }

  // 開啟 IndexedDB
  openIndexedDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) {
        return reject(new Error('IndexedDB not supported'));
      }
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = (e) => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          const store = db.createObjectStore(STORE_NAME, { keyPath: 'id' });
          store.createIndex('code', 'code', { unique: false });
          store.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // 雙向同步與恢復資料
  async syncAndLoad() {
    let localCards = [];
    try {
      const localData = localStorage.getItem(STORAGE_KEY);
      if (localData) {
        localCards = JSON.parse(localData);
      }
    } catch (e) {
      console.warn('[Storage] 讀取 LocalStorage 失敗:', e);
    }

    let idbCards = [];
    if (this.db) {
      try {
        idbCards = await this.getAllFromIDB();
      } catch (e) {
        console.warn('[Storage] 讀取 IndexedDB 失敗:', e);
      }
    }

    // 交叉比對：取資料較新/較齊全者
    if (localCards.length >= idbCards.length && localCards.length > 0) {
      this.cards = localCards;
      if (this.db) this.saveAllToIDB(this.cards).catch(console.warn);
    } else if (idbCards.length > 0) {
      this.cards = idbCards;
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.cards));
      } catch (e) {
        console.warn(e);
      }
    } else {
      this.cards = [];
    }
  }

  // 從 IndexedDB 讀取全部
  getAllFromIDB() {
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve([]);
      const tx = this.db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  }

  // 寫入全部至 IndexedDB
  saveAllToIDB(cards) {
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve();
      const tx = this.db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.clear();
      cards.forEach(card => store.put(card));
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // 統一儲存 (同時寫入 LocalStorage 與 IndexedDB)
  async persist() {
    this.saveDeletedIds();

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(this.cards));
    } catch (e) {
      console.error('[Storage] LocalStorage 寫入失敗:', e);
    }

    if (this.db) {
      try {
        await this.saveAllToIDB(this.cards);
      } catch (e) {
        console.error('[Storage] IndexedDB 寫入失敗:', e);
      }
    }

    if (this.onChange) this.onChange();
  }

  saveDeletedIds() {
    try {
      localStorage.setItem(DELETED_KEY, JSON.stringify(this.deletedIds));
    } catch (e) {
      console.error('[Storage] 刪除紀錄寫入失敗:', e);
    }
  }

  // 記錄刪除，供雲端同步把刪除也帶到其他裝置
  markDeleted(ids) {
    const now = new Date().toISOString();
    ids.forEach(id => { this.deletedIds[id] = now; });
  }

  // ===== 通路品牌與檢查規則 =====

  getBrands() {
    return this.settings.brands;
  }

  // 取得品牌設定，找不到就回到預設 7-11
  getBrand(id) {
    const brands = this.settings.brands;
    return brands.find(b => b.id === id) || brands.find(b => b.id === DEFAULT_BRAND) || DEFAULT_BRANDS[0];
  }

  getCardBrand(card) {
    return this.getBrand(card && card.brand);
  }

  // 依品牌規則整理條碼 (去空白、轉大寫)
  normalizeCode(brand, code) {
    const clean = String(code || '').trim().replace(/\s+/g, '');
    return brand.uppercase ? clean.toUpperCase() : clean;
  }

  // 檢查條碼是否符合該品牌第一段 / 第二段規則，規則留空一律通過
  matchesCode1(brand, code) {
    if (!code) return false;
    const re = compilePattern(brand.code1Pattern);
    return re ? re.test(code) : true;
  }

  matchesCode2(brand, code) {
    if (!code) return false;
    const re = compilePattern(brand.code2Pattern);
    return re ? re.test(code) : true;
  }

  // 新增或修改品牌 (回傳錯誤訊息字串，成功回傳 null)
  saveBrand(brand) {
    const label = String(brand.label || '').trim();
    if (!label) return '品牌名稱不能空白';
    for (const key of ['code1Pattern', 'code2Pattern']) {
      if (brand[key]) {
        try {
          new RegExp(brand[key]);
        } catch (e) {
          return `檢查規則格式錯誤：${brand[key]}`;
        }
      }
    }

    const clean = {
      id: brand.id || 'brand_' + Date.now().toString(36),
      label,
      color: brand.color || '#64748B',
      mode: brand.mode === 'single' ? 'single' : 'dual',
      code1Pattern: String(brand.code1Pattern || ''),
      code2Pattern: String(brand.code2Pattern || ''),
      uppercase: Boolean(brand.uppercase)
    };

    const brands = [...this.settings.brands];
    const index = brands.findIndex(b => b.id === clean.id);
    if (index === -1) brands.push(clean);
    else brands[index] = clean;

    this.saveSettings({ brands, brandsUpdatedAt: new Date().toISOString() });
    return null;
  }

  // 刪除品牌 (預設 7-11 與仍有卡片使用的品牌不可刪)
  deleteBrand(id) {
    if (id === DEFAULT_BRAND) return '預設的 7-11 不能刪除';
    const used = this.cards.filter(c => c.brand === id).length;
    if (used > 0) return `還有 ${used} 張卡片屬於這個品牌，請先刪除或移走`;
    this.saveSettings({
      brands: this.settings.brands.filter(b => b.id !== id),
      brandsUpdatedAt: new Date().toISOString()
    });
    return null;
  }

  // 儲存設定
  saveSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch (e) {
      console.error('[Storage] 儲存設定失敗:', e);
    }
    if (this.onSettingsChange) this.onSettingsChange(newSettings);
  }

  // 取得全部卡片 (依最新更新時間排序)
  getCards() {
    return [...this.cards];
  }

  // 根據 ID 取得單張卡片
  getCard(id) {
    return this.cards.find(c => c.id === id);
  }

  // 根據條碼檢查是否已存在
  getCardByCode(code) {
    return this.cards.find(c => c.code.trim() === code.trim());
  }

  // 新增卡片 (支援金額卡 money 與商品兌換券 item)
  async addCard(data) {
    const now = new Date().toISOString();
    const cardType = data.cardType || (data.itemName ? 'item' : 'money'); // 'money' | 'item'
    const faceValue = cardType === 'money' ? (Number(data.faceValue) || Number(this.settings.defaultFaceValue) || 100) : 0;
    const balance = cardType === 'money' ? (data.balance !== undefined ? Number(data.balance) : faceValue) : 0;
    const isRedeemed = Boolean(data.isRedeemed);

    const code1 = String(data.code1 || data.code || '').trim();
    const code2 = String(data.code2 || '').trim();
    const primaryCode = code1 || code2;

    const defaultName = cardType === 'item' 
      ? (data.itemName || `商品兌換券 #${this.cards.length + 1}`) 
      : `商品卡 #${this.cards.length + 1}`;

    const brand = this.getBrand(data.brand).id;

    const newCard = {
      id: 'card_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
      code: primaryCode,
      brand: brand,
      code1: code1,
      code2: code2,
      cardType: cardType, // 'money' 金額型 | 'item' 商品兌換型
      itemName: data.itemName || (cardType === 'item' ? '商品兌換' : ''),
      isRedeemed: isRedeemed, // 商品券是否已使用
      photoUrl: data.photoUrl || '',
      preferredView: data.preferredView || (data.photoUrl ? 'photo' : 'barcode'),
      hasDualBarcode: Boolean(code1 && code2),
      format: data.format || 'CODE128',
      name: data.name || defaultName,
      faceValue: faceValue,
      balance: balance,
      status: cardType === 'item' ? (isRedeemed ? 'depleted' : 'active') : (balance > 0 ? 'active' : 'depleted'),
      note: data.note || '',
      createdAt: now,
      updatedAt: now,
      history: [
        {
          date: now,
          type: 'create',
          amount: faceValue,
          balanceAfter: balance,
          note: cardType === 'item' ? `建立商品兌換券: ${data.name || defaultName}` : '初始建立卡片'
        }
      ]
    };

    this.cards.unshift(newCard);
    await this.persist();
    return newCard;
  }

  // 重新命名卡片/商品名稱
  async renameCard(id, newName) {
    const card = this.getCard(id);
    if (!card) return null;
    const clean = String(newName || '').trim();
    if (!clean) return card;

    return await this.updateCard(id, {
      name: clean,
      itemName: card.cardType === 'item' ? clean : card.itemName,
      historyNote: `修改名稱為: ${clean}`
    });
  }

  // 切換商品券兌換狀態 (已使用 / 未使用)
  async toggleRedeem(id, forceState = null) {
    const card = this.getCard(id);
    if (!card) return null;

    const nextState = forceState !== null ? forceState : !card.isRedeemed;
    return await this.updateCard(id, {
      isRedeemed: nextState,
      status: nextState ? 'depleted' : 'active',
      historyNote: nextState ? '標記商品為【已使用 / 已兌換】' : '重新標記為【未使用】'
    });
  }

  // 批次快速新增卡片 (針對連掃 20 張優化)
  async batchAddCards(codesArray, defaultFaceValue) {
    const faceVal = Number(defaultFaceValue) || Number(this.settings.defaultFaceValue) || 100;
    const added = [];
    const skipped = [];
    const now = new Date().toISOString();

    for (const code of codesArray) {
      const cleanCode = String(code).trim();
      if (!cleanCode) continue;

      // 檢查是否已存在同一條碼
      const exists = this.cards.some(c => c.code === cleanCode);
      if (exists) {
        skipped.push(cleanCode);
        continue;
      }

      const card = {
        id: 'card_' + Date.now() + '_' + Math.random().toString(36).substr(2, 6),
        code: cleanCode,
        brand: DEFAULT_BRAND,
        format: 'CODE128',
        name: `商品卡 #${this.cards.length + added.length + 1}`,
        faceValue: faceVal,
        balance: faceVal,
        status: 'active',
        note: '批次連掃匯入',
        createdAt: now,
        updatedAt: now,
        history: [
          {
            date: now,
            type: 'create',
            amount: faceVal,
            balanceAfter: faceVal,
            note: '批次掃描建立'
          }
        ]
      };
      added.push(card);
    }

    if (added.length > 0) {
      this.cards = [...added, ...this.cards];
      await this.persist();
    }

    return { added, skipped };
  }

  // 修改卡片餘額或資訊
  async updateCard(id, updates) {
    const index = this.cards.findIndex(c => c.id === id);
    if (index === -1) return null;

    const current = this.cards[index];
    const now = new Date().toISOString();
    const prevBalance = current.balance;

    let history = [...(current.history || [])];

    // 如果有修改餘額，加入異動紀錄
    if (updates.balance !== undefined && Number(updates.balance) !== prevBalance) {
      const newBal = Number(updates.balance);
      const diff = newBal - prevBalance;
      history.unshift({
        date: now,
        type: diff < 0 ? 'deduct' : 'edit',
        amount: Math.abs(diff),
        balanceAfter: newBal,
        note: updates.historyNote || (diff < 0 ? `消費扣款 $${Math.abs(diff)}` : `手動修改餘額為 $${newBal}`)
      });
      updates.status = newBal <= 0 ? 'depleted' : 'active';
    }

    this.cards[index] = {
      ...current,
      ...updates,
      history,
      updatedAt: now
    };

    await this.persist();
    return this.cards[index];
  }

  // 快速扣款 (例如消費 $35，輸入 35 自動扣減)
  async deductCard(id, spendAmount, note = '') {
    const card = this.getCard(id);
    if (!card) throw new Error('找不到該卡片');

    const spend = Number(spendAmount);
    if (isNaN(spend) || spend <= 0) throw new Error('扣款金額必須大於 0');

    const newBalance = Math.max(0, card.balance - spend);
    return await this.updateCard(id, {
      balance: newBalance,
      historyNote: note || `結帳扣款 $${spend}`
    });
  }

  // 刪除卡片
  async deleteCard(id) {
    const index = this.cards.findIndex(c => c.id === id);
    if (index === -1) return false;
    this.cards.splice(index, 1);
    this.markDeleted([id]);
    await this.persist();
    return true;
  }

  // 判斷單張卡片是否為可清理的已用完卡片
  isDepletedCard(card) {
    return isDepletedCard(card);
  }

  // 統計待清理的已用完卡片明細 (確認視窗與實際刪除共用同一套判定邏輯)
  getDepletedCardsSummary() {
    const moneyCards = [];
    const redeemedItemCards = [];

    for (const card of this.cards) {
      if (!this.isDepletedCard(card)) continue;
      if (classifyCardForCleanup(card) === 'item') {
        redeemedItemCards.push(card);
      } else {
        moneyCards.push(card);
      }
    }

    const cards = [...moneyCards, ...redeemedItemCards];
    return {
      totalCount: cards.length,
      moneyCount: moneyCards.length,
      redeemedItemCount: redeemedItemCards.length,
      cards,
      ids: cards.map(c => c.id)
    };
  }

  // 批次刪除已用完卡片
  async deleteDepletedCards() {
    const summary = this.getDepletedCardsSummary();
    if (summary.totalCount === 0) {
      return 0;
    }

    const deleteSet = new Set(summary.cards);
    const idsToMark = summary.cards
      .map(c => c.id)
      .filter(id => id !== undefined && id !== null && id !== '');

    this.markDeleted(idsToMark);
    this.cards = this.cards.filter(c => !deleteSet.has(c));
    await this.persist();
    return summary.totalCount;
  }

  // 清空所有卡片
  async clearAll() {
    this.markDeleted(this.cards.map(c => c.id));
    this.cards = [];
    await this.persist();
  }

  // 統計總覽數據
  getStats() {
    const totalCount = this.cards.length;
    const activeCards = this.cards.filter(c => c.status === 'active');
    const depletedCards = this.cards.filter(c => c.status === 'depleted');

    const moneyCards = this.cards.filter(c => c.cardType !== 'item');
    const itemCards = this.cards.filter(c => c.cardType === 'item');

    const totalBalance = moneyCards.reduce((sum, c) => sum + (Number(c.balance) || 0), 0);
    const totalFaceValue = moneyCards.reduce((sum, c) => sum + (Number(c.faceValue) || 0), 0);

    const itemsTotal = itemCards.length;
    const itemsPending = itemCards.filter(c => !c.isRedeemed).length;

    // 今日消費金額計算
    const todayStr = new Date().toISOString().slice(0, 10);
    let todaySpent = 0;
    this.cards.forEach(c => {
      if (c.history) {
        c.history.forEach(h => {
          if (h.type === 'deduct' && h.date && h.date.startsWith(todayStr)) {
            todaySpent += Number(h.amount) || 0;
          }
        });
      }
    });

    return {
      totalCount,
      activeCount: activeCards.length,
      depletedCount: depletedCards.length,
      totalBalance,
      totalFaceValue,
      todaySpent,
      itemsTotal,
      itemsPending
    };
  }

  // 匯出為 JSON 備份檔
  exportJSON() {
    const backupData = {
      app: '711-Card-Wallet',
      version: '1.0',
      exportedAt: new Date().toISOString(),
      stats: this.getStats(),
      cards: this.cards,
      settings: this.settings
    };
    return JSON.stringify(backupData, null, 2);
  }

  // 匯出為 CSV 表格 (可用 Excel 開啟)
  exportCSV() {
    const headers = ['卡片名稱', '主條碼', '第一段(卡號)', '第二段(檢核碼)', '面額', '剩餘餘額', '狀態', '備註', '建立時間', '最後更新時間', '品牌'];
    const rows = this.cards.map(c => [
      `"${(c.name || '').replace(/"/g, '""')}"`,
      `"\t${(c.code || '').replace(/"/g, '""')}"`,
      `"\t${(c.code1 || c.code || '').replace(/"/g, '""')}"`,
      `"\t${(c.code2 || '').replace(/"/g, '""')}"`,
      c.faceValue || 0,
      c.balance || 0,
      c.balance > 0 ? '使用中' : '已用完',
      `"${(c.note || '').replace(/"/g, '""')}"`,
      `"${c.createdAt || ''}"`,
      `"${c.updatedAt || ''}"`,
      `"${this.getCardBrand(c).label.replace(/"/g, '""')}"`
    ]);

    // 加入 UTF-8 BOM，防止 Excel 開啟亂碼
    return '\uFEFF' + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  }

  // 從 JSON 匯入備份 (支援合併或覆蓋)
  async importJSON(jsonStr, mode = 'merge') {
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (e) {
      throw new Error('JSON 格式錯誤，無法解析備份檔');
    }

    const importedCards = Array.isArray(parsed) ? parsed : (parsed.cards || []);
    if (!Array.isArray(importedCards)) {
      throw new Error('備份檔中找不到有效的卡片資料');
    }

    if (mode === 'overwrite') {
      const keepIds = new Set(importedCards.map(c => c.id));
      this.markDeleted(this.cards.filter(c => !keepIds.has(c.id)).map(c => c.id));
      this.cards = importedCards;
    } else {
      // 合併模式：條碼不重複才加入
      const existingCodes = new Set(this.cards.map(c => c.code));
      let addedCount = 0;
      for (const card of importedCards) {
        if (!card.code) continue;
        if (!existingCodes.has(card.code)) {
          this.cards.push(card);
          existingCodes.add(card.code);
          addedCount++;
        }
      }
    }

    await this.persist();
    return { count: importedCards.length, currentTotal: this.cards.length };
  }

  // 從 CSV / 純條碼文字匯入 (例如每行一個條碼)
  async importTextOrCSV(text, defaultFaceVal = 100) {
    const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    const codes = [];

    for (const line of lines) {
      // 如果是 CSV 格式，抓取逗號分隔的條碼欄位或直接當條碼
      const parts = line.split(',').map(p => p.trim().replace(/^["'\t]+|["']+$/g, ''));
      if (parts[0] === '卡片名稱' || parts[0] === '條碼內容') continue; // 略過標題行
      
      const code = parts[1] || parts[0];
      if (code && /^[A-Za-z0-9\-_]+$/.test(code)) {
        codes.push(code);
      }
    }

    return await this.batchAddCards(codes, defaultFaceVal);
  }
}

// 建立全域單例物件
if (typeof window !== 'undefined') {
  window.cardStorage = new CardStorage();
  window.DEFAULT_BRAND = DEFAULT_BRAND;
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    CardStorage,
    STORAGE_KEY,
    DELETED_KEY,
    parseFiniteNumber,
    classifyCardForCleanup,
    isDepletedCard
  };
}
