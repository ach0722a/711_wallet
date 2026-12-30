const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const { CardStorage } = require('../js/storage.js');

function createMemoryLocalStorage() {
  const store = new Map();
  return {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); }
  };
}

function loadScanner(extraGlobals = {}) {
  global.localStorage = createMemoryLocalStorage();
  const storage = new CardStorage();
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'scanner.js'), 'utf8');

  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    navigator: {},
    document: {
      querySelector: () => null,
      getElementById: () => null,
      createElement: () => ({ getContext: () => null })
    },
    window: {
      cardStorage: storage,
      DEFAULT_BRAND: '711'
    },
    ...extraGlobals
  };
  vm.runInNewContext(code, sandbox);
  return { scanner: sandbox.window.cardScanner, storage, sandbox };
}

// 讀到新卡後才問面額 (easy-balance 起)：測試中由「使用者」立即回答 100 元
function recorder(scanner, events) {
  return (ev) => {
    events.push(ev);
    if (ev.status === 'need_face_value') scanner.provideFaceValue(100);
  };
}

test('same-frame dual barcode requires 2 consecutive identical detections before auto-saving', async () => {
  const { scanner, storage } = loadScanner();
  scanner.setBrand('711');
  const events = [];

  assert.equal(typeof scanner.handleSameFrameDetections, 'function', 'scanner must expose handleSameFrameDetections');

  // Frame 1: both detected -> should NOT save yet
  await scanner.handleSameFrameDetections([
    { rawValue: '9999000011112222', format: 'code_128' },
    { rawValue: 'TEST0001', format: 'code_128' }
  ], recorder(scanner, events));
  assert.equal(storage.cards.length, 0, 'single frame detection must not auto-save');

  // Frame 2 with DIFFERENT code2 -> streak resets, still must not save
  await scanner.handleSameFrameDetections([
    { rawValue: '9999000011112222', format: 'code_128' },
    { rawValue: 'TEST9999', format: 'code_128' }
  ], recorder(scanner, events));
  assert.equal(storage.cards.length, 0, 'mismatched second frame must reset streak');

  // Frame 3 identical to Frame 2 -> now 2 consecutive identical frames -> saves!
  await scanner.handleSameFrameDetections([
    { rawValue: '9999000011112222', format: 'code_128' },
    { rawValue: 'TEST9999', format: 'code_128' }
  ], recorder(scanner, events));
  assert.equal(storage.cards.length, 1, 'two consecutive identical same-frame detections must save');
  assert.equal(storage.cards[0].code1, '9999000011112222');
  assert.equal(storage.cards[0].code2, 'TEST9999');
});

test('separate scan never pairs expired code2 from previous card with next card', async () => {
  const { scanner, storage } = loadScanner();
  scanner.setBrand('711');
  scanner.pairTimeoutMs = 50; // speed up test
  const events = [];

  await scanner.handleIncomingBarcode('AAAA1111', {}, recorder(scanner, events));
  await new Promise(r => setTimeout(r, 90));
  assert.equal(scanner.collectedCode2, null, 'orphan code2 must be cleared after timeout');

  await scanner.handleIncomingBarcode('9999000022223333', {}, recorder(scanner, events));
  assert.equal(storage.cards.length, 0, 'card B must not be auto-paired with expired card A code2');
  assert.equal(scanner.collectedCode2, null);
});

test('separate step-by-step pairing requires explicit user confirmation before saving', async () => {
  const { scanner, storage } = loadScanner();
  scanner.setBrand('711');
  scanner.pairTimeoutMs = 5000;
  const events = [];

  await scanner.handleIncomingBarcode('9999000033334444', {}, recorder(scanner, events));
  await scanner.handleIncomingBarcode('CONF1234', {}, recorder(scanner, events));

  assert.equal(storage.cards.length, 0, 'separate scan pairing must wait for explicit user confirmation');
  const confirmEv = events.find(e => e.status === 'pair_confirm');
  assert.ok(confirmEv, 'must emit pair_confirm event with paired codes');
  assert.equal(confirmEv.code1, '9999000033334444');
  assert.equal(confirmEv.code2, 'CONF1234');

  // Now user confirms pairing
  assert.equal(typeof scanner.confirmPendingPair, 'function');
  await scanner.confirmPendingPair(recorder(scanner, events));
  assert.equal(storage.cards.length, 1);
  assert.equal(storage.cards[0].code1, '9999000033334444');
  assert.equal(storage.cards[0].code2, 'CONF1234');
});

test('batch album import classifies ok, duplicate, and failed files and saves only selected valid cards', async () => {
  const { scanner, storage } = loadScanner();
  scanner.setBrand('711');
  await storage.addCard({ code1: '9999000077770001', code2: 'DUPL0001', faceValue: 100 });

  assert.equal(typeof scanner.scanImageFiles, 'function', 'scanner must expose batch scanImageFiles');

  // Mock decodeImageFile for deterministic unit test
  scanner.decodeImageFile = async (file) => {
    if (file.name === 'ok.png') return { code1: '9999000077770002', code2: 'GOOD0002', format: 'CODE128', photoUrl: '' };
    if (file.name === 'dup.png') return { code1: '9999000077770001', code2: 'DUPL0001', format: 'CODE128', photoUrl: '' };
    return { code1: '', code2: '', format: 'CODE128', photoUrl: '', error: '圖片中未辨識到符合規則的條碼' };
  };

  const results = await scanner.scanImageFiles([
    { name: 'ok.png' },
    { name: 'dup.png' },
    { name: 'bad.png' }
  ]);

  assert.equal(results.length, 3);
  assert.equal(results[0].status, 'ok');
  assert.equal(results[1].status, 'duplicate');
  assert.equal(results[2].status, 'failed');
  assert.ok(results[2].reason.length > 0);

  // Batch save only the selected 'ok' item
  const commitRes = await scanner.commitAlbumImportResults(results.filter(r => r.selected));
  assert.equal(commitRes.saved.length, 1);
  assert.equal(storage.cards.length, 2);
});
