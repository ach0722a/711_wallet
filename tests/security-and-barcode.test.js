const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadBarcodeView(extraGlobals = {}) {
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'barcode-view.js'), 'utf8');
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id,
      innerHTML: '',
      textContent: '',
      className: '',
      style: {},
      attributes: {},
      classList: { add() {}, remove() {}, contains() { return false; } },
      setAttribute(k, v) { this.attributes[k] = v; },
      getAttribute(k) { return this.attributes[k]; },
      querySelector() { return null; },
      querySelectorAll() { return []; },
      addEventListener() {}
    };
    elements.set(id, el);
    return el;
  };

  ['modal-history-list', 'modal-barcode-container', 'card-detail-modal', 'modal-card-name',
   'modal-card-status-badge', 'modal-balance-panel', 'modal-item-action-panel',
   'modal-deduct-calculator', 'btn-mark-depleted', 'modal-card-balance', 'modal-card-facevalue',
   'quick-spend-input', 'photo-lightbox-modal', 'photo-lightbox-img'].forEach(makeEl);

  const sandbox = {
    console,
    setTimeout: (fn) => fn(),
    clearTimeout() {},
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelector: (sel) => elements.get(sel.replace(/^#/, '')) || null,
      addEventListener() {},
      body: { style: {} },
      visibilityState: 'visible'
    },
    navigator: {},
    window: {
      app: {
        escapeHTML: (s) => String(s || '').replace(/[&<>'"]/g, t => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[t]))
      }
    },
    ...extraGlobals
  };
  vm.runInNewContext(code, sandbox);
  return { presenter: sandbox.window.barcodePresenter, elements, sandbox };
}

test('renderHistoryList escapes XSS payloads in history.note', () => {
  const { presenter, elements } = loadBarcodeView();
  presenter.renderHistoryList([
    { date: '2026-12-23T01:00:00.000Z', type: 'create', amount: 0, balanceAfter: 0, note: '<img src=x onerror="alert(1)">' }
  ]);
  const html = elements.get('modal-history-list').innerHTML;
  assert.doesNotMatch(html, /<img\s/i, 'history note must not render raw HTML tags');
  assert.match(html, /&lt;img/, 'history note must be HTML-escaped');
});

test('renderPresenterContent escapes code1/code2 and rejects unsafe photoUrl without inline onclick', () => {
  const { presenter, elements } = loadBarcodeView();
  presenter.currentCard = {
    id: "bad'id",
    code1: '1234<img src=x onerror=alert(1)>',
    code2: 'ABCD<script>x</script>',
    photoUrl: 'x" onerror="alert(1)',
    format: 'CODE128'
  };
  presenter.currentTab = 'barcode';
  presenter.renderPresenterContent();
  const barcodeHtml = elements.get('modal-barcode-container').innerHTML;
  assert.doesNotMatch(barcodeHtml, /<img\s/i);
  assert.doesNotMatch(barcodeHtml, /<script>/i);

  presenter.currentTab = 'photo';
  presenter.renderPresenterContent();
  const photoHtml = elements.get('modal-barcode-container').innerHTML;
  assert.doesNotMatch(photoHtml, /onerror=/i, 'malicious photoUrl must be rejected');
});

test('renderBarcode never draws fake fallback stripes when JsBarcode is missing or fails, and enforces >= 20px quiet zone', () => {
  // Missing JsBarcode
  const { presenter: p1 } = loadBarcodeView({ JsBarcode: undefined });
  const fakeSvg = {
    innerHTML: '',
    attributes: {},
    style: {},
    setAttribute(k, v) { this.attributes[k] = v; }
  };
  const resMissing = p1.renderBarcode(fakeSvg, '9999000011112222', 'CODE128', 65);
  assert.equal(resMissing && resMissing.ok, false, 'must report failure when JsBarcode missing');
  assert.doesNotMatch(fakeSvg.innerHTML, /<rect[^>]*fill="#000"/i, 'must NOT draw fake black stripes');

  // Verify quiet zone >= 20 and format honored when JsBarcode is present
  const calls = [];
  const { presenter: p2 } = loadBarcodeView({
    JsBarcode: (el, text, opts) => { calls.push({ text, opts }); }
  });
  const resOk = p2.renderBarcode(fakeSvg, '9999000011112222', 'CODE_39', 65);
  assert.equal(resOk && resOk.ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.format, 'CODE39', 'must honor scanned barcode format instead of hardcoding CODE128');
  assert.ok((calls[0].opts.margin || 0) >= 20, 'CODE128/1D quiet zone margin must be >= 20px (>= 10X)');
});

test('index.html and sw.js have no external CDN barcode dependencies and cache local vendor libs', () => {
  const indexHtml = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const swJs = fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8');

  assert.doesNotMatch(indexHtml, /cdn\.jsdelivr\.net|unpkg\.com/, 'index.html must not depend on external barcode CDNs');
  assert.match(indexHtml, /vendor\/JsBarcode\.all\.min\.js/);
  assert.match(indexHtml, /vendor\/html5-qrcode\.min\.js/);
  assert.match(indexHtml, /vendor\/qrcode\.min\.js/);

  assert.doesNotMatch(swJs, /cdn\.jsdelivr\.net|unpkg\.com/, 'sw.js must not cache external barcode CDNs');
  assert.match(swJs, /vendor\/JsBarcode\.all\.min\.js/);
  assert.match(swJs, /vendor\/html5-qrcode\.min\.js/);
});
