const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

function loadRepairTool() {
  const code = fs.readFileSync(path.join(__dirname, '..', 'js', 'repair-tool.js'), 'utf8');
  const elements = new Map();
  const makeEl = (id) => {
    const el = {
      id, value: '', textContent: '', innerHTML: '', src: '', className: '',
      style: {},
      classList: { add() {}, remove() {}, toggle() {} },
      querySelectorAll: () => [],
      querySelector: () => null,
      addEventListener() {}
    };
    elements.set(id, el);
    return el;
  };
  [
    'repair-modal', 'repair-photo-preview', 'repair-photo-placeholder', 'repair-garbled-input',
    'repair-candidates-grid', 'repair-bit-tuner', 'repair-final-code', 'repair-overlay-svg',
    'repair-simulated-svg', 'repair-comparator-box', 'repair-split-box',
    'slider-scale', 'val-scale', 'slider-offset-x', 'val-offset-x', 'slider-offset-y', 'val-offset-y'
  ].forEach(makeEl);

  const sandbox = {
    console,
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: () => [],
      querySelector: () => null,
      body: { style: {} }
    },
    window: {
      app: {
        escapeHTML: (s) => String(s || ''),
        showToast() {},
        refreshUI() {}
      },
      barcodePresenter: {
        renderBarcode() { return { ok: true }; }
      },
      cardStorage: {
        getCard: () => null
      }
    }
  };
  vm.runInNewContext(code, sandbox);
  return { tool: sandbox.window.barcodeRepairTool, elements };
}

test('repair tool generates dynamic OCR candidates from input instead of hardcoded test codes', () => {
  const { tool, elements } = loadRepairTool();
  tool.generateCandidates('A0S1B8Z2');
  const html = elements.get('repair-candidates-grid').innerHTML;
  assert.doesNotMatch(html, /B5SJBN13/, 'must not output hardcoded developer test code B5SJBN13');
  assert.match(html, /A0S1B8Z2/, 'must include cleaned user input as primary candidate');
});

test('repair tool closeModal clears photo preview and fitFullWidth resets Y slider', () => {
  const { tool, elements } = loadRepairTool();
  elements.get('repair-photo-preview').src = 'data:image/png;base64,AAA';
  elements.get('repair-photo-preview').style.display = 'block';
  elements.get('repair-photo-placeholder').style.display = 'none';
  tool.closeModal();
  assert.equal(elements.get('repair-photo-preview').src, '');
  assert.equal(elements.get('repair-photo-preview').style.display, 'none');
  assert.equal(elements.get('repair-photo-placeholder').style.display, '');

  elements.get('slider-offset-y').value = '55';
  elements.get('val-offset-y').textContent = '55px';
  tool.fitFullWidth();
  assert.equal(String(elements.get('slider-offset-y').value), '0');
  assert.equal(elements.get('val-offset-y').textContent, '0px');
});

test('index.html allows user zoom and style.css defines missing core classes and light theme', () => {
  const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(__dirname, '..', 'css', 'style.css'), 'utf8');
  assert.doesNotMatch(html, /user-scalable\s*=\s*no/i, 'viewport must not disable pinch zoom');
  assert.match(css, /\.btn-primary\s*\{/, 'must define .btn-primary');
  assert.match(css, /\.cashier-barcode-box\s*\{/, 'must define .cashier-barcode-box');
  assert.match(css, /\.repair-input\s*\{/, 'must define .repair-input');
  assert.match(css, /\[data-theme="light"\]/, 'must support light theme');
});
