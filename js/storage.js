/**
 * 7-11 商品卡皮夾 - 資料持久化與雙重儲存管理模組 (storage.js)
 *
 * 設計重點：
 * 1. 雙重儲存 (IndexedDB 為主 + LocalStorage 輕量備援)：照片存 IndexedDB 獨立表，避免撐爆 LocalStorage 5MB 上限。
 * 2. 自動升級與遷移前備份：格式升級前先保留原始快照，任何步驟失敗皆不覆蓋原資料。
 * 3. 跨分頁安全同步：以 updatedAt + deletedIds 合併並透過 BroadcastChannel / storage 事件即時同步，避免多分頁互蓋。
 * 4. 本地時區統計與完整 RFC-4180 CSV / JSON 匯入匯出。
 */

// 注意：儲存 key 沿用舊名，改名後既有資料才不會遺失
const STORAGE_KEY = '711_cards_data_v1';
const SETTINGS_KEY = '711_settings_v1';
const DELETED_KEY = '711_deleted_ids_v1';
const SCHEMA_VERSION_KEY = '711_schema_version';
const MIGRATION_BACKUP_KEY = '711_migration_backup_v1';
const CURRENT_SCHEMA_VERSION = 2;

const DB_NAME = '711CardWalletDB';
const DB_VERSION = 2;
const STORE_NAME = 'cards';
const PHOTOS_STORE = 'photos';
const BACKUPS_STORE = 'backups';
const SYNC_CHANNEL_NAME = '711_wallet_sync_v1';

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

// 四捨五入至整數或小數點後兩位，避免浮點誤差
function roundMoney(num) {
  return Math.round((Number(num) || 0) * 100) / 100;
}

// 取得本地時區的 YYYY-MM-DD 字串 (避免 UTC 時差造成台灣凌晨 00:00~07:59 算成昨天)
function formatLocalDate(dateInput = new Date()) {
  const d = dateInput instanceof Date ? dateInput : new Date(dateInput);
  if (Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

// 嚴格驗證照片 URL，僅允許合法 base64 圖片 DataURL，防範 XSS 注入
function sanitizePhotoUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  if (/^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed)) {
    return trimmed;
  }
  return '';
}

// 嚴格驗證品牌色碼 (避免 style 屬性 CSS 注入)
function sanitizeColor(color) {
  if (typeof color === 'string' && /^#[0-9A-Fa-f]{3,8}$/.test(color.trim())) {
    return color.trim();
  }
  return '#64748B';
}

// 產出不含大體積 Base64 照片的輕量卡片快照 (供 LocalStorage 備援，不超 5MB 配額)
function toLightCard(card) {
  if (!card || typeof card !== 'object') return card;
  const copy = { ...card };
  const hasPhoto = Boolean(copy.photoUrl || copy.hasPhoto);
  copy.hasPhoto = hasPhoto;
  if (copy.photoUrl) {
    copy.photoUrl = '';
  }
  return copy;
}

// 依既有資料規則判斷卡片類型：'item' (商品兌換券) | 'money' (金額卡) | 'unknown' (無法辨識，保守保留)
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

// 產生唯一卡片 ID
function generateCardId() {
  return 'card_' + Date.now() + '_' + Math.random().toString(36).slice(2, 8);
}

// 正規化單張卡片資料 (補齊缺少的 id、狀態、合法數值與安全照片網址，保留既有欄位)
function normalizeCardRecord(raw, defaultBrand = DEFAULT_BRAND) {
  if (!raw || typeof raw !== 'object') return null;
  const now = new Date().toISOString();
  const code1 = String(raw.code1 || raw.code || '').trim();
  const code2 = String(raw.code2 || '').trim();
  const primaryCode = code1 || code2;
  if (!primaryCode) return null;

  const isItem = raw.cardType === 'item';
  const cardType = isItem ? 'item' : (raw.cardType || 'money');
  const parsedFace = parseFiniteNumber(raw.faceValue);
  const parsedBal = parseFiniteNumber(raw.balance);
  const faceValue = isItem ? 0 : Math.max(0, roundMoney(parsedFace !== null ? parsedFace : 100));
  const balance = isItem ? 0 : Math.max(0, roundMoney(parsedBal !== null ? parsedBal : faceValue));
  const isRedeemed = Boolean(raw.isRedeemed);
  const status = isItem
    ? (isRedeemed ? 'depleted' : 'active')
    : (balance > 0 ? 'active' : 'depleted');
  const photoUrl = sanitizePhotoUrl(raw.photoUrl || '');

  return {
    ...raw,
    id: (typeof raw.id === 'string' && raw.id.trim()) ? raw.id.trim() : generateCardId(),
    code: primaryCode,
    brand: (typeof raw.brand === 'string' && raw.brand.trim()) ? raw.brand.trim() : defaultBrand,
    code1: code1 || primaryCode,
    code2,
    cardType,
    itemName: isItem ? (String(raw.itemName || raw.name || '商品兌換券')) : (raw.itemName || ''),
    isRedeemed,
    photoUrl,
    hasPhoto: Boolean(photoUrl || raw.hasPhoto),
    preferredView: raw.preferredView || (photoUrl ? 'photo' : 'barcode'),
    hasDualBarcode: Boolean(code1 && code2),
    format: raw.format || 'CODE128',
    name: String(raw.name || (isItem ? (raw.itemName || '商品兌換券') : '商品卡')),
    faceValue,
    balance,
    status,
    note: String(raw.note || ''),
    createdAt: raw.createdAt || now,
    updatedAt: raw.updatedAt || raw.createdAt || now,
    history: Array.isArray(raw.history) ? raw.history : []
  };
}

// 產生嚴格遞增的 ISO 時間戳 (避免同毫秒內多次更新造成合併平手)
function nextTimestamp(prevIso = '') {
  const nowMs = Date.now();
  const prevMs = prevIso ? Date.parse(prevIso) : 0;
  const nextMs = Number.isFinite(prevMs) && prevMs >= nowMs ? prevMs + 1 : nowMs;
  return new Date(nextMs).toISOString();
}

// 依 id 與 updatedAt 合併兩份卡片清單，並套用 deletedIds 墓碑 (避免舊快照覆寫新資料或復活已刪卡片)
function mergeCardLists(listA = [], listB = [], deletedIds = {}) {
  const mapA = new Map();
  const mapB = new Map();
  for (const c of (Array.isArray(listA) ? listA : [])) {
    if (c && c.id) mapA.set(c.id, c);
  }
  for (const c of (Array.isArray(listB) ? listB : [])) {
    if (c && c.id) mapB.set(c.id, c);
  }

  const allIds = new Set([...mapA.keys(), ...mapB.keys()]);
  const merged = [];

  for (const id of allIds) {
    const a = mapA.get(id);
    const b = mapB.get(id);
    const delAt = (deletedIds && deletedIds[id]) || '';

    let winner;
    if (a && b) {
      const aAt = a.updatedAt || '';
      const bAt = b.updatedAt || '';
      const aHist = Array.isArray(a.history) ? a.history.length : 0;
      const bHist = Array.isArray(b.history) ? b.history.length : 0;
      // 時間較新者勝出；相同時優先保留異動紀錄較多者，並保留完整照片
      if (bAt > aAt || (bAt === aAt && bHist > aHist)) {
        winner = { ...b };
        if (!winner.photoUrl && a.photoUrl) winner.photoUrl = a.photoUrl;
      } else {
        winner = { ...a };
        if (!winner.photoUrl && b.photoUrl) winner.photoUrl = b.photoUrl;
      }
    } else {
      winner = { ...(a || b) };
    }

    const winAt = winner.updatedAt || '';
    if (delAt && delAt > winAt) {
      continue;
    }
    merged.push(winner);
  }

  merged.sort((x, y) => (y.updatedAt || y.createdAt || '').localeCompare(x.updatedAt || x.createdAt || ''));
  return merged;
}

// 合併兩份 deletedIds 墓碑，各取較新的刪除時間
function mergeDeletedIds(a = {}, b = {}) {
  const result = { ...(a || {}) };
  for (const [id, ts] of Object.entries(b || {})) {
    if (!result[id] || String(ts) > String(result[id])) {
      result[id] = ts;
    }
  }
  return result;
}

// CSV 欄位防 Excel 公式注入 (對 = + - @ 開頭文字加前導單引號)
function neutralizeCSVFormula(str) {
  const s = String(str || '');
  if (/^[\s]*[=+\-@]/.test(s)) {
    return "'" + s;
  }
  return s;
}

// 還原防公式注入加上的單一前導單引號
function restoreCSVFormula(str) {
  const s = String(str || '');
  if (/^'[\s]*[=+\-@]/.test(s)) {
    return s.slice(1);
  }
  return s;
}

// 標準 RFC-4180 CSV 解析器 (支援雙引號內的逗號、換行與 "" 跳脫，並處理 UTF-8 BOM)
function parseCSV(text) {
  const input = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else {
      if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\r') {
        if (input[i + 1] === '\n') i++;
        row.push(field);
        if (row.some(cell => cell.trim() !== '')) rows.push(row);
        row = [];
        field = '';
      } else if (ch === '\n') {
        row.push(field);
        if (row.some(cell => cell.trim() !== '')) rows.push(row);
        row = [];
        field = '';
      } else {
        field += ch;
      }
    }
  }
  row.push(field);
  if (row.some(cell => cell.trim() !== '')) rows.push(row);
  return rows;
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
      firebaseConfig: DEFAULT_FIREBASE_CONFIG,
      lastCloudUid: ''
    };
    // 雲端同步用：刪除墓碑 { id: 刪除時間 }，讓其他裝置也知道要刪
    this.deletedIds = {};
    // 每次資料變動後呼叫 (雲端同步模組會掛在這裡)
    this.onChange = null;
    this.onSettingsChange = null;
    // 跨分頁同步回呼 (app.js 掛上 refreshUI)
    this.onExternalSync = null;
    // 儲存空間異常警告回呼
    this.onStorageWarning = null;
    this.lastPersistError = '';
    this.db = null;
    this.channel = null;
    this.tabId = 'tab_' + Date.now() + '_' + Math.random().toString(36).slice(2, 7);
    this.initialized = false;
  }

  // 初始化儲存庫 (開啟 IndexedDB、自動遷移、載入並啟動跨分頁監聽)
  async init() {
    if (this.initialized) return;

    if (typeof navigator !== 'undefined' && navigator.storage && navigator.storage.persist) {
      try {
        const isPersisted = await navigator.storage.persist();
        console.log(`[Storage] 持久化儲存狀態: ${isPersisted ? '已永久鎖定 (持久)' : '標準模式'}`);
      } catch (e) {
        console.warn('[Storage] 請求持久化失敗:', e);
      }
    }

    this.loadSettingsFromLocalStorage();
    this.loadDeletedIdsFromLocalStorage();

    try {
      this.db = await this.openIndexedDB();
    } catch (e) {
      console.warn('[Storage] IndexedDB 初始化失敗，降級使用 LocalStorage:', e);
    }

    await this.syncAndLoad();
    await this.runMigrationIfNeeded();
    this.setupCrossTabSync();
    this.initialized = true;
  }

  loadSettingsFromLocalStorage() {
    try {
      const savedSettings = localStorage.getItem(SETTINGS_KEY);
      if (savedSettings) {
        this.settings = { ...this.settings, ...JSON.parse(savedSettings) };
      }
    } catch (e) {
      console.warn('[Storage] 讀取設定失敗:', e);
    }

    const savedConfig = this.settings.firebaseConfig;
    if (savedConfig && savedConfig.projectId === DEFAULT_FIREBASE_CONFIG.projectId) {
      this.settings.firebaseConfig = DEFAULT_FIREBASE_CONFIG;
    }

    if (!Array.isArray(this.settings.brands) || !this.settings.brands.some(b => b.id === DEFAULT_BRAND)) {
      this.settings.brands = [...DEFAULT_BRANDS.map(b => ({ ...b })), ...(this.settings.brands || [])];
    }
  }

  loadDeletedIdsFromLocalStorage() {
    try {
      const parsed = JSON.parse(localStorage.getItem(DELETED_KEY) || '{}');
      this.deletedIds = (parsed && typeof parsed === 'object') ? parsed : {};
    } catch (e) {
      this.deletedIds = {};
    }
  }

  readLocalCardsRaw() {
    try {
      const localData = localStorage.getItem(STORAGE_KEY);
      if (!localData) return [];
      const parsed = JSON.parse(localData);
      return Array.isArray(parsed) ? parsed : [];
    } catch (e) {
      console.warn('[Storage] 讀取 LocalStorage 失敗:', e);
      return [];
    }
  }

  // 開啟 IndexedDB (v2 新增 photos 與 backups 儲存區，保留原 cards 儲存區)
  openIndexedDB() {
    return new Promise((resolve, reject) => {
      if (typeof window === 'undefined' || !window.indexedDB) {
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
        if (!db.objectStoreNames.contains(PHOTOS_STORE)) {
          db.createObjectStore(PHOTOS_STORE, { keyPath: 'id' });
        }
        if (!db.objectStoreNames.contains(BACKUPS_STORE)) {
          db.createObjectStore(BACKUPS_STORE, { keyPath: 'key' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  // 啟動跨分頁即時同步 (BroadcastChannel + storage event)
  setupCrossTabSync() {
    if (typeof window === 'undefined') return;
    if (typeof BroadcastChannel !== 'undefined' && !this.channel) {
      try {
        this.channel = new BroadcastChannel(SYNC_CHANNEL_NAME);
        this.channel.onmessage = async (ev) => {
          if (!ev.data || ev.data.tabId === this.tabId) return;
          await this.reloadFromStorage();
        };
      } catch (e) {
        console.warn('[Storage] BroadcastChannel 初始化失敗:', e);
      }
    }
    window.addEventListener('storage', async (ev) => {
      if ([STORAGE_KEY, SETTINGS_KEY, DELETED_KEY].includes(ev.key)) {
        await this.reloadFromStorage();
      }
    });
  }

  broadcastSync(type = 'cards') {
    if (this.channel) {
      try {
        this.channel.postMessage({ tabId: this.tabId, type, ts: Date.now() });
      } catch (e) {}
    }
  }

  async reloadFromStorage() {
    this.loadSettingsFromLocalStorage();
    this.loadDeletedIdsFromLocalStorage();
    await this.syncAndLoad({ writeBack: false });
    if (this.onExternalSync) this.onExternalSync();
  }

  // 自動格式遷移：升級前先完整備份，任一步失敗均不覆蓋既有資料
  async runMigrationIfNeeded() {
    let currentVer = 1;
    try {
      currentVer = Number(localStorage.getItem(SCHEMA_VERSION_KEY)) || 1;
    } catch (e) {}

    const rawLocalCards = this.readLocalCardsRaw();
    const hasInlinePhotosInLs = rawLocalCards.some(c => c && typeof c.photoUrl === 'string' && c.photoUrl.length > 0);
    if (currentVer >= CURRENT_SCHEMA_VERSION && !hasInlinePhotosInLs) {
      return { migrated: false };
    }

    if (this.cards.length === 0 && rawLocalCards.length === 0) {
      try { localStorage.setItem(SCHEMA_VERSION_KEY, String(CURRENT_SCHEMA_VERSION)); } catch (e) {}
      return { migrated: false };
    }

    // 1. 轉換前先保存完整原始備份快照
    const snapshot = {
      key: 'pre_v2_migration',
      fromVersion: currentVer,
      toVersion: CURRENT_SCHEMA_VERSION,
      backedUpAt: new Date().toISOString(),
      cards: JSON.parse(JSON.stringify(this.cards)),
      settings: JSON.parse(JSON.stringify(this.settings)),
      deletedIds: JSON.parse(JSON.stringify(this.deletedIds))
    };

    try {
      if (this.db && this.db.objectStoreNames && this.db.objectStoreNames.contains(BACKUPS_STORE)) {
        await this.saveMigrationBackupToIDB(snapshot);
      }
    } catch (e) {
      console.warn('[Storage] IDB 遷移前備份失敗，改存 LocalStorage 輕量備份:', e);
    }

    try {
      const lsBackup = { ...snapshot, cards: snapshot.cards.map(toLightCard) };
      localStorage.setItem(MIGRATION_BACKUP_KEY, JSON.stringify(lsBackup));
    } catch (e) {
      console.warn('[Storage] LocalStorage 遷移前備份失敗 (空間不足):', e);
    }

    // 2. 在新陣列上執行轉換，若任何一步拋錯則保留原始資料不覆寫
    const originalCards = this.cards;
    try {
      const migrated = [];
      for (const raw of originalCards) {
        const norm = normalizeCardRecord(raw, DEFAULT_BRAND);
        if (norm) migrated.push(norm);
        else if (raw) migrated.push(raw); // 保守保留無法正規化的紀錄
      }
      this.cards = migrated;
      await this.persist({ mergeWithStorage: false, notifyChange: false });
      try { localStorage.setItem(SCHEMA_VERSION_KEY, String(CURRENT_SCHEMA_VERSION)); } catch (e) {}
      return { migrated: true, count: migrated.length };
    } catch (e) {
      console.error('[Storage] 資料遷移失敗，已還原原始資料:', e);
      this.cards = originalCards;
      return { migrated: false, error: e.message };
    }
  }

  saveMigrationBackupToIDB(backupObj) {
    return new Promise((resolve, reject) => {
      if (!this.db || !this.db.objectStoreNames.contains(BACKUPS_STORE)) return resolve();
      const tx = this.db.transaction(BACKUPS_STORE, 'readwrite');
      tx.objectStore(BACKUPS_STORE).put(backupObj);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  getMigrationBackupFromIDB(key = 'pre_v2_migration') {
    return new Promise((resolve, reject) => {
      if (!this.db || !this.db.objectStoreNames.contains(BACKUPS_STORE)) return resolve(null);
      const tx = this.db.transaction(BACKUPS_STORE, 'readonly');
      const req = tx.objectStore(BACKUPS_STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => reject(req.error);
    });
  }

  // 雙向合併載入：依單卡 updatedAt 與刪除墓碑合併 LocalStorage 與 IndexedDB (不再以張數互相覆蓋)
  async syncAndLoad({ writeBack = true } = {}) {
    const localCards = this.readLocalCardsRaw();
    let idbCards = [];
    let photoMap = new Map();

    if (this.db) {
      try {
        idbCards = await this.getAllFromIDB();
      } catch (e) {
        console.warn('[Storage] 讀取 IndexedDB 失敗:', e);
      }
      try {
        photoMap = await this.getAllPhotosFromIDB();
      } catch (e) {
        console.warn('[Storage] 讀取照片表失敗:', e);
      }
    }

    // 載入最新版本墓碑
    let lsDeleted = {};
    try {
      lsDeleted = JSON.parse(localStorage.getItem(DELETED_KEY) || '{}') || {};
    } catch (e) {}
    this.deletedIds = mergeDeletedIds(this.deletedIds, lsDeleted);

    const merged = mergeCardLists(idbCards, localCards, this.deletedIds);
    // 掛回 IndexedDB 獨立照片表的照片
    for (const card of merged) {
      if (!card.photoUrl && photoMap.has(card.id)) {
        card.photoUrl = sanitizePhotoUrl(photoMap.get(card.id));
        card.hasPhoto = Boolean(card.photoUrl);
      }
    }

    this.cards = merged;

    if (writeBack && merged.length > 0) {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(this.cards.map(toLightCard)));
      } catch (e) {
        console.warn('[Storage] 同步寫回 LocalStorage 失敗:', e);
      }
      if (this.db) {
        this.saveAllToIDB(this.cards).catch(console.warn);
      }
    }
  }

  // 從 IndexedDB 讀取全部卡片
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

  // 從 IndexedDB 獨立照片表讀取全部照片
  getAllPhotosFromIDB() {
    return new Promise((resolve, reject) => {
      if (!this.db || !this.db.objectStoreNames || !this.db.objectStoreNames.contains(PHOTOS_STORE)) {
        return resolve(new Map());
      }
      const tx = this.db.transaction(PHOTOS_STORE, 'readonly');
      const req = tx.objectStore(PHOTOS_STORE).getAll();
      req.onsuccess = () => {
        const map = new Map();
        for (const item of (req.result || [])) {
          if (item && item.id && item.photoUrl) map.set(item.id, item.photoUrl);
        }
        resolve(map);
      };
      req.onerror = () => reject(req.error);
    });
  }

  // 寫入全部卡片與照片至 IndexedDB (自動確保每筆都有合法 id，照片獨立存 photos 表)
  saveAllToIDB(cards) {
    return new Promise((resolve, reject) => {
      if (!this.db) return resolve();
      const hasPhotosStore = this.db.objectStoreNames && this.db.objectStoreNames.contains(PHOTOS_STORE);
      const storeNames = hasPhotosStore ? [STORE_NAME, PHOTOS_STORE] : [STORE_NAME];
      const tx = this.db.transaction(storeNames, 'readwrite');
      const cardStore = tx.objectStore(STORE_NAME);
      const photoStore = hasPhotosStore ? tx.objectStore(PHOTOS_STORE) : null;

      cardStore.clear();
      if (photoStore) photoStore.clear();

      cards.forEach(card => {
        if (!card || typeof card !== 'object') return;
        const safeCard = card.id ? card : { ...card, id: generateCardId() };
        if (photoStore) {
          if (safeCard.photoUrl) {
            photoStore.put({ id: safeCard.id, photoUrl: safeCard.photoUrl });
          }
          cardStore.put(toLightCard(safeCard));
        } else {
          cardStore.put(safeCard);
        }
      });

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  }

  // 統一儲存 (先與最新跨分頁快照合併避免互蓋，再寫入輕量 LocalStorage 與完整 IndexedDB)
  async persist({ mergeWithStorage = true, notifyChange = true } = {}) {
    if (mergeWithStorage) {
      let latestDeleted = {};
      try {
        latestDeleted = JSON.parse(localStorage.getItem(DELETED_KEY) || '{}') || {};
      } catch (e) {}
      this.deletedIds = mergeDeletedIds(this.deletedIds, latestDeleted);

      const latestLocal = this.readLocalCardsRaw();
      let latestIdb = [];
      let photoMap = new Map();
      if (this.db) {
        try { latestIdb = await this.getAllFromIDB(); } catch (e) {}
        try { photoMap = await this.getAllPhotosFromIDB(); } catch (e) {}
      }
      const latestDisk = mergeCardLists(latestIdb, latestLocal, this.deletedIds);
      this.cards = mergeCardLists(this.cards, latestDisk, this.deletedIds);
      for (const card of this.cards) {
        if (!card.photoUrl && photoMap.has(card.id)) {
          card.photoUrl = sanitizePhotoUrl(photoMap.get(card.id));
          card.hasPhoto = Boolean(card.photoUrl);
        }
      }
    }

    this.saveDeletedIds();

    let lsError = null;
    let idbError = null;
    const lightCards = this.cards.map(toLightCard);

    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(lightCards));
    } catch (e) {
      lsError = e;
      console.error('[Storage] LocalStorage 寫入失敗:', e);
    }

    if (this.db) {
      try {
        await this.saveAllToIDB(this.cards);
      } catch (e) {
        idbError = e;
        console.error('[Storage] IndexedDB 寫入失敗:', e);
      }
    }

    if (lsError && (idbError || !this.db)) {
      this.lastPersistError = '本機儲存空間不足或受限，請立即匯出 JSON 備份以免資料遺失！';
      if (this.onStorageWarning) this.onStorageWarning(this.lastPersistError);
    } else if (lsError) {
      this.lastPersistError = 'LocalStorage 空間已滿，資料已改存 IndexedDB，建議定期匯出備份。';
      if (this.onStorageWarning) this.onStorageWarning(this.lastPersistError);
    } else {
      this.lastPersistError = '';
    }

    this.broadcastSync('cards');
    if (notifyChange && this.onChange) this.onChange();
  }

  saveDeletedIds() {
    try {
      localStorage.setItem(DELETED_KEY, JSON.stringify(this.deletedIds));
    } catch (e) {
      console.error('[Storage] 刪除紀錄寫入失敗:', e);
    }
  }

  // 記錄刪除，供雲端同步與跨分頁合併使用
  markDeleted(ids) {
    ids.forEach(id => {
      if (id !== undefined && id !== null && id !== '') {
        const card = this.cards.find(c => c.id === id);
        const prev = (card && card.updatedAt) || this.deletedIds[id] || '';
        this.deletedIds[id] = nextTimestamp(prev);
      }
    });
  }

  // ===== 通路品牌與檢查規則 =====

  getBrands() {
    return this.settings.brands;
  }

  getBrand(id) {
    const brands = this.settings.brands;
    return brands.find(b => b.id === id) || brands.find(b => b.id === DEFAULT_BRAND) || DEFAULT_BRANDS[0];
  }

  getCardBrand(card) {
    return this.getBrand(card && card.brand);
  }

  normalizeCode(brand, code) {
    const clean = String(code || '').trim().replace(/\s+/g, '');
    return brand.uppercase ? clean.toUpperCase() : clean;
  }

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
      color: sanitizeColor(brand.color),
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

  deleteBrand(id) {
    if (id === DEFAULT_BRAND) return '預設的 7-11 不能刪除';
    const used = this.cards.filter(c => c.brand === id).length;
    if (used > 0) return `還有 ${used} 張卡片屬於這個品牌，請先刪除或到詳情頁變更品牌`;
    this.saveSettings({
      brands: this.settings.brands.filter(b => b.id !== id),
      brandsUpdatedAt: new Date().toISOString()
    });
    return null;
  }

  saveSettings(newSettings) {
    this.settings = { ...this.settings, ...newSettings };
    try {
      localStorage.setItem(SETTINGS_KEY, JSON.stringify(this.settings));
    } catch (e) {
      console.error('[Storage] 儲存設定失敗:', e);
    }
    this.broadcastSync('settings');
    if (this.onSettingsChange) this.onSettingsChange(newSettings);
  }

  getCards() {
    return [...this.cards];
  }

  getCard(id) {
    return this.cards.find(c => c.id === id);
  }

  getCardByCode(code) {
    const target = String(code || '').trim();
    if (!target) return undefined;
    return this.cards.find(c => String(c.code || '').trim() === target || String(c.code1 || '').trim() === target);
  }

  // 新增卡片 (嚴格驗證金額不得為負、清理照片 URL)
  async addCard(data) {
    const now = new Date().toISOString();
    const cardType = data.cardType || (data.itemName ? 'item' : 'money');
    const defaultFace = Math.max(0, roundMoney(parseFiniteNumber(this.settings.defaultFaceValue) ?? 100));
    const parsedFace = parseFiniteNumber(data.faceValue);
    const faceValue = cardType === 'money'
      ? Math.max(0, roundMoney(parsedFace !== null ? parsedFace : defaultFace))
      : 0;
    const parsedBal = parseFiniteNumber(data.balance);
    const balance = cardType === 'money'
      ? Math.max(0, roundMoney(parsedBal !== null ? parsedBal : faceValue))
      : 0;
    const isRedeemed = Boolean(data.isRedeemed);

    const code1 = String(data.code1 || data.code || '').trim();
    const code2 = String(data.code2 || '').trim();
    const primaryCode = code1 || code2;
    const photoUrl = sanitizePhotoUrl(data.photoUrl || '');

    const defaultName = cardType === 'item'
      ? (data.itemName || `商品兌換券 #${this.cards.length + 1}`)
      : `商品卡 #${this.cards.length + 1}`;

    const brand = this.getBrand(data.brand).id;

    const newCard = {
      id: generateCardId(),
      code: primaryCode,
      brand,
      code1: code1 || primaryCode,
      code2,
      cardType,
      itemName: data.itemName || (cardType === 'item' ? '商品兌換' : ''),
      isRedeemed,
      photoUrl,
      hasPhoto: Boolean(photoUrl),
      preferredView: data.preferredView || (photoUrl ? 'photo' : 'barcode'),
      hasDualBarcode: Boolean(code1 && code2),
      format: data.format || 'CODE128',
      name: data.name || defaultName,
      faceValue,
      balance,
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
    return this.getCard(newCard.id) || newCard;
  }

  async renameCard(id, newName) {
    const card = this.getCard(id);
    if (!card) return null;
    const clean = String(newName || '').trim();
    if (!clean) return card;

    return await this.updateCard(id, {
      name: clean,
      itemName: card.cardType === 'item' ? clean : card.itemName,
      historyNote: `修改名稱為: ${clean}`,
      historyType: 'info'
    });
  }

  async toggleRedeem(id, forceState = null) {
    const card = this.getCard(id);
    if (!card) return null;

    const nextState = forceState !== null ? Boolean(forceState) : !card.isRedeemed;
    return await this.updateCard(id, {
      isRedeemed: nextState,
      status: nextState ? 'depleted' : 'active',
      historyNote: nextState ? '標記商品為【已使用 / 已兌換】' : '重新標記為【未使用】',
      historyType: 'info'
    });
  }

  async batchAddCards(codesArray, defaultFaceValue) {
    const parsedFace = parseFiniteNumber(defaultFaceValue);
    const faceVal = Math.max(0, roundMoney(parsedFace !== null ? parsedFace : (parseFiniteNumber(this.settings.defaultFaceValue) ?? 100)));
    const added = [];
    const skipped = [];
    const now = new Date().toISOString();

    for (const code of codesArray) {
      const cleanCode = String(code).trim();
      if (!cleanCode) continue;

      const exists = this.cards.some(c => c.code === cleanCode || c.code1 === cleanCode);
      if (exists) {
        skipped.push(cleanCode);
        continue;
      }

      const card = {
        id: generateCardId(),
        code: cleanCode,
        code1: cleanCode,
        code2: '',
        brand: DEFAULT_BRAND,
        cardType: 'money',
        itemName: '',
        isRedeemed: false,
        photoUrl: '',
        hasPhoto: false,
        hasDualBarcode: false,
        format: 'CODE128',
        name: `商品卡 #${this.cards.length + added.length + 1}`,
        faceValue: faceVal,
        balance: faceVal,
        status: faceVal > 0 ? 'active' : 'depleted',
        note: '批次匯入',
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

  // 修改卡片餘額或資訊 (無論餘額有無變動，只要傳入 historyNote 均留下紀錄；區分 deduct 與 edit)
  async updateCard(id, updates) {
    const index = this.cards.findIndex(c => c.id === id);
    if (index === -1) return null;

    const current = this.cards[index];
    const now = nextTimestamp(current.updatedAt);
    const prevBalance = roundMoney(current.balance);
    const history = [...(current.history || [])];

    const { historyNote, historyType, ...cleanUpdates } = updates || {};

    if (cleanUpdates.photoUrl !== undefined) {
      cleanUpdates.photoUrl = sanitizePhotoUrl(cleanUpdates.photoUrl);
      cleanUpdates.hasPhoto = Boolean(cleanUpdates.photoUrl);
    }

    if (cleanUpdates.faceValue !== undefined) {
      const parsedFace = parseFiniteNumber(cleanUpdates.faceValue);
      if (parsedFace !== null) {
        cleanUpdates.faceValue = Math.max(0, roundMoney(parsedFace));
      } else {
        delete cleanUpdates.faceValue;
      }
    }

    if (cleanUpdates.code1 !== undefined || cleanUpdates.code2 !== undefined) {
      const nextCode1 = cleanUpdates.code1 !== undefined ? String(cleanUpdates.code1).trim() : (current.code1 || current.code || '');
      const nextCode2 = cleanUpdates.code2 !== undefined ? String(cleanUpdates.code2).trim() : (current.code2 || '');
      cleanUpdates.code1 = nextCode1;
      cleanUpdates.code2 = nextCode2;
      cleanUpdates.code = nextCode1 || nextCode2;
      cleanUpdates.hasDualBarcode = Boolean(nextCode1 && nextCode2);
    }

    let balanceChanged = false;
    if (cleanUpdates.balance !== undefined) {
      const parsedNew = parseFiniteNumber(cleanUpdates.balance);
      if (parsedNew === null) {
        delete cleanUpdates.balance;
      } else {
        const newBal = Math.max(0, roundMoney(parsedNew));
        cleanUpdates.balance = newBal;
        if (newBal !== prevBalance) {
          balanceChanged = true;
          const diff = roundMoney(newBal - prevBalance);
          const entryType = historyType || (diff < 0 ? 'edit' : 'edit');
          history.unshift({
            date: now,
            type: entryType,
            amount: Math.abs(diff),
            balanceAfter: newBal,
            note: historyNote || (entryType === 'deduct' ? `消費扣款 $${Math.abs(diff)}` : `手動修改餘額為 $${newBal}`)
          });
          if ((cleanUpdates.cardType || current.cardType) !== 'item') {
            cleanUpdates.status = newBal <= 0 ? 'depleted' : 'active';
          }
        }
      }
    }

    if (!balanceChanged && historyNote) {
      history.unshift({
        date: now,
        type: historyType || 'info',
        amount: 0,
        balanceAfter: cleanUpdates.balance !== undefined ? cleanUpdates.balance : prevBalance,
        note: historyNote
      });
    }

    this.cards[index] = {
      ...current,
      ...cleanUpdates,
      history,
      updatedAt: now
    };

    await this.persist();
    return this.getCard(id);
  }

  // 快速扣款 (明確驗證金額 > 0、餘額 > 0，超扣時紀錄實際扣款金額)
  async deductCard(id, spendAmount, note = '') {
    const card = this.getCard(id);
    if (!card) throw new Error('找不到該卡片');
    if (card.cardType === 'item') throw new Error('商品兌換券請使用「標記已使用」');

    const spend = parseFiniteNumber(spendAmount);
    if (spend === null || spend <= 0) throw new Error('扣款金額必須大於 0');

    const currentBal = roundMoney(card.balance);
    if (currentBal <= 0) throw new Error('此卡餘額已為 $0');

    const newBalance = Math.max(0, roundMoney(currentBal - spend));
    const actualDeduct = roundMoney(currentBal - newBalance);
    const defaultNote = spend > currentBal
      ? `結帳扣款 $${actualDeduct} (原消費 $${roundMoney(spend)}，餘額歸零)`
      : `結帳扣款 $${actualDeduct}`;

    return await this.updateCard(id, {
      balance: newBalance,
      historyType: 'deduct',
      historyNote: note || defaultNote
    });
  }

  async deleteCard(id) {
    const index = this.cards.findIndex(c => c.id === id);
    if (index === -1) return false;
    this.markDeleted([id]);
    this.cards.splice(index, 1);
    await this.persist();
    return true;
  }

  isDepletedCard(card) {
    return isDepletedCard(card);
  }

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

  async clearAll() {
    this.markDeleted(this.cards.map(c => c.id));
    this.cards = [];
    await this.persist({ mergeWithStorage: false });
  }

  // 統計總覽數據 (今日已扣款改用本地時區，且只計入 type === 'deduct')
  getStats() {
    const totalCount = this.cards.length;
    const activeCards = this.cards.filter(c => c.status === 'active');
    const depletedCards = this.cards.filter(c => c.status === 'depleted');

    const moneyCards = this.cards.filter(c => c.cardType !== 'item');
    const itemCards = this.cards.filter(c => c.cardType === 'item');

    const totalBalance = roundMoney(moneyCards.reduce((sum, c) => sum + Math.max(0, Number(c.balance) || 0), 0));
    const totalFaceValue = roundMoney(moneyCards.reduce((sum, c) => sum + Math.max(0, Number(c.faceValue) || 0), 0));

    const itemsTotal = itemCards.length;
    const itemsPending = itemCards.filter(c => !c.isRedeemed).length;

    const todayLocal = formatLocalDate(new Date());
    let todaySpent = 0;
    this.cards.forEach(c => {
      if (Array.isArray(c.history)) {
        c.history.forEach(h => {
          if (h && h.type === 'deduct' && h.date && formatLocalDate(h.date) === todayLocal) {
            todaySpent = roundMoney(todaySpent + (Number(h.amount) || 0));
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
      version: '2.0',
      exportedAt: new Date().toISOString(),
      stats: this.getStats(),
      cards: this.cards,
      settings: this.settings
    };
    return JSON.stringify(backupData, null, 2);
  }

  // 匯出為 CSV 表格 (修正商品券狀態顯示 + 防公式注入)
  exportCSV() {
    const headers = ['卡片名稱', '主條碼', '第一段(卡號)', '第二段(檢核碼)', '面額', '剩餘餘額', '狀態', '備註', '建立時間', '最後更新時間', '品牌'];
    const escCSV = (val) => `"${neutralizeCSVFormula(val).replace(/"/g, '""')}"`;
    const rows = this.cards.map(c => {
      const statusText = c.cardType === 'item'
        ? (c.isRedeemed ? '已兌換' : '未兌換')
        : (isDepletedCard(c) ? '已用完' : '使用中');
      return [
        escCSV(c.name || ''),
        `"\t${String(c.code || '').replace(/"/g, '""')}"`,
        `"\t${String(c.code1 || c.code || '').replace(/"/g, '""')}"`,
        `"\t${String(c.code2 || '').replace(/"/g, '""')}"`,
        c.faceValue || 0,
        c.balance || 0,
        statusText,
        escCSV(c.note || ''),
        `"${String(c.createdAt || '').replace(/"/g, '""')}"`,
        `"${String(c.updatedAt || '').replace(/"/g, '""')}"`,
        escCSV(this.getCardBrand(c).label)
      ];
    });

    return '\uFEFF' + [headers.join(','), ...rows.map(r => r.join(','))].join('\r\n');
  }

  // 從 JSON 匯入備份 (支援合併/覆蓋、合併自訂品牌、正規化缺欄位、清除衝突墓碑並回傳正確新增張數)
  async importJSON(jsonStr, mode = 'merge') {
    let parsed;
    try {
      parsed = JSON.parse(jsonStr);
    } catch (e) {
      throw new Error('JSON 格式錯誤，無法解析備份檔');
    }

    const rawCards = Array.isArray(parsed) ? parsed : (parsed && parsed.cards);
    if (!Array.isArray(rawCards)) {
      throw new Error('備份檔中找不到有效的卡片資料');
    }

    // 合併匯入自訂品牌設定
    let importedBrandsCount = 0;
    const importedBrands = parsed && parsed.settings && Array.isArray(parsed.settings.brands)
      ? parsed.settings.brands
      : [];
    if (importedBrands.length > 0) {
      const currentBrands = [...this.settings.brands];
      const existingBrandIds = new Set(currentBrands.map(b => b.id));
      for (const b of importedBrands) {
        if (!b || !b.id || !b.label) continue;
        if (!existingBrandIds.has(b.id)) {
          currentBrands.push({
            id: String(b.id),
            label: String(b.label).trim(),
            color: sanitizeColor(b.color),
            mode: b.mode === 'single' ? 'single' : 'dual',
            code1Pattern: String(b.code1Pattern || ''),
            code2Pattern: String(b.code2Pattern || ''),
            uppercase: Boolean(b.uppercase)
          });
          existingBrandIds.add(b.id);
          importedBrandsCount++;
        }
      }
      if (importedBrandsCount > 0) {
        this.saveSettings({ brands: currentBrands, brandsUpdatedAt: new Date().toISOString() });
      }
    }

    const now = new Date().toISOString();
    const normalizedCards = [];
    for (const raw of rawCards) {
      const norm = normalizeCardRecord(raw, DEFAULT_BRAND);
      if (norm) normalizedCards.push(norm);
    }

    let addedCount = 0;
    let skippedCount = 0;

    if (mode === 'overwrite') {
      const keepIds = new Set(normalizedCards.map(c => c.id));
      this.markDeleted(this.cards.filter(c => !keepIds.has(c.id)).map(c => c.id));
      for (const card of normalizedCards) {
        if (this.deletedIds[card.id]) {
          const prevDel = this.deletedIds[card.id];
          delete this.deletedIds[card.id];
          card.updatedAt = nextTimestamp(prevDel);
        }
      }
      this.cards = normalizedCards;
      addedCount = normalizedCards.length;
      this.saveDeletedIds();
      await this.persist({ mergeWithStorage: false });
    } else {
      const existingCodes = new Set(this.cards.map(c => c.code));
      const existingIds = new Set(this.cards.map(c => c.id));
      for (const card of normalizedCards) {
        if (existingCodes.has(card.code)) {
          skippedCount++;
          continue;
        }
        if (existingIds.has(card.id)) {
          card.id = generateCardId();
        }
        if (this.deletedIds[card.id]) {
          const prevDel = this.deletedIds[card.id];
          delete this.deletedIds[card.id];
          card.updatedAt = nextTimestamp(prevDel);
        }
        this.cards.push(card);
        existingCodes.add(card.code);
        existingIds.add(card.id);
        addedCount++;
      }
      this.saveDeletedIds();
      await this.persist();
    }

    return {
      count: addedCount,
      addedCount,
      skippedCount,
      importedBrandsCount,
      currentTotal: this.cards.length
    };
  }

  // 從 CSV / 純條碼文字匯入 (支援完整 11 欄 CSV 還原含逗號名稱、檢核碼、商品券與品牌；純文字則逐行匯入)
  async importTextOrCSV(text, defaultFaceVal = 100) {
    const rows = parseCSV(text);
    if (rows.length === 0) {
      return { added: [], skipped: [] };
    }

    const firstHeader = String(rows[0][0] || '').trim();
    const isStructuredCSV = firstHeader === '卡片名稱' && rows[0].length >= 6;

    if (!isStructuredCSV) {
      const codes = [];
      for (const cols of rows) {
        const first = String(cols[0] || '').trim();
        if (first === '卡片名稱' || first === '條碼內容') continue;
        const raw = String(cols[1] || cols[0] || '').trim().replace(/^[\t']+/, '');
        if (raw && /^[A-Za-z0-9\-_]+$/.test(raw)) {
          codes.push(raw);
        }
      }
      return await this.batchAddCards(codes, defaultFaceVal);
    }

    const added = [];
    const skipped = [];
    const existingCodes = new Set(this.cards.map(c => c.code));
    const brands = this.getBrands();
    const now = new Date().toISOString();

    for (let i = 1; i < rows.length; i++) {
      const cols = rows[i];
      const name = restoreCSVFormula(String(cols[0] || '').trim());
      const mainCode = String(cols[1] || '').replace(/^[\t\s]+/, '').trim();
      const code1 = String(cols[2] || '').replace(/^[\t\s]+/, '').trim() || mainCode;
      const code2 = String(cols[3] || '').replace(/^[\t\s]+/, '').trim();
      const primaryCode = code1 || code2;
      if (!primaryCode) continue;

      if (existingCodes.has(primaryCode)) {
        skipped.push(primaryCode);
        continue;
      }

      const statusCol = String(cols[6] || '').trim();
      const isItem = statusCol === '未兌換' || statusCol === '已兌換';
      const isRedeemed = statusCol === '已兌換';
      const faceValue = isItem ? 0 : Math.max(0, roundMoney(parseFiniteNumber(cols[4]) ?? defaultFaceVal));
      const balance = isItem ? 0 : Math.max(0, roundMoney(parseFiniteNumber(cols[5]) ?? faceValue));
      const note = restoreCSVFormula(String(cols[7] || '').trim());
      const createdAt = String(cols[8] || '').trim() || now;
      const updatedAt = String(cols[9] || '').trim() || now;
      const brandLabel = restoreCSVFormula(String(cols[10] || '').trim());
      const matchedBrand = brands.find(b => b.label === brandLabel || b.id === brandLabel);
      const brandId = matchedBrand ? matchedBrand.id : DEFAULT_BRAND;

      const card = normalizeCardRecord({
        id: generateCardId(),
        code: primaryCode,
        code1,
        code2,
        brand: brandId,
        cardType: isItem ? 'item' : 'money',
        itemName: isItem ? (name || '商品兌換券') : '',
        isRedeemed,
        name: name || (isItem ? '商品兌換券' : `商品卡 #${this.cards.length + added.length + 1}`),
        faceValue,
        balance,
        note,
        createdAt,
        updatedAt,
        history: [{
          date: now,
          type: 'create',
          amount: faceValue,
          balanceAfter: balance,
          note: 'CSV 匯入還原'
        }]
      }, DEFAULT_BRAND);

      if (card) {
        added.push(card);
        existingCodes.add(primaryCode);
      }
    }

    if (added.length > 0) {
      this.cards = [...added, ...this.cards];
      await this.persist();
    }
    return { added, skipped };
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
    SETTINGS_KEY,
    DELETED_KEY,
    SCHEMA_VERSION_KEY,
    MIGRATION_BACKUP_KEY,
    parseFiniteNumber,
    roundMoney,
    formatLocalDate,
    sanitizePhotoUrl,
    sanitizeColor,
    classifyCardForCleanup,
    isDepletedCard,
    normalizeCardRecord,
    mergeCardLists,
    parseCSV
  };
}
