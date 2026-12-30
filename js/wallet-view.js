/**
 * 7-11 商品卡皮夾 - 結帳畫面 (wallet-view.js)
 *
 * 1. 打開就是大條碼：預設顯示正在用的那張 (開封過且未用完；沒有就選最早加入的)，雙段一起顯示，左右滑換卡。
 * 2. 自動記使用：條碼在結帳畫面連續停留約 5 秒才算「可能用過」，同一張 10 分鐘內只記一次，當場不跳任何視窗、不扣款。
 * 3. 事後補記：下次打開時在條碼上方出現一條不擋條碼的小提示，按一下就扣好並可復原。
 * 4. 餘額老實標示：有沒記的次數就顯示「最多剩」，點餘額可直接改成正確數字。
 */

const WALLET_DWELL_MS = 5000;
// 這次打開已經回答或略過補記提示 (多半是在家專心補記，不是在結帳)：要連續出示 20 秒才算；按全螢幕或換到別張卡就回到 5 秒
const WALLET_DWELL_AFTER_ANSWER_MS = 20000;
const WALLET_TICK_MS = 1000;
// 離開 App 超過這個時間再回來，算「下次打開」(短暫拉下通知列不算，避免結帳中提示條插進來推動條碼)
const WALLET_NEW_SESSION_AFTER_MS = 60 * 1000;
const WALLET_PROMPT_SWITCH_GUARD_MS = 600;

// 2px 線條 SVG 圖示組 (離線內建，全 App 共用同一套路徑)
const NR_ICONS = {
  menu: '<path d="M4 6h16M4 12h16M4 18h16"/>',
  close: '<path d="M6 6l12 12M18 6L6 18"/>',
  left: '<path d="M15 18l-6-6 6-6"/>',
  right: '<path d="M9 18l6-6-6-6"/>',
  expand: '<path d="M8 3H3v5M16 3h5v5M8 21H3v-5M16 21h5v-5"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v6M12 7.5v.5"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  scan: '<path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  pencil: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/>',
  back: '<path d="M15 18l-6-6 6-6"/>',
  sort: '<path d="M7 4v16M3 16l4 4 4-4M17 20V4M13 8l4-4 4 4"/>',
  gift: '<rect x="3" y="8" width="18" height="13" rx="1"/><path d="M12 8v13M3 12h18M12 8c-2-4-6-4-6-1.5S9 8 12 8zM12 8c2-4 6-4 6-1.5S15 8 12 8z"/>',
  card: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18"/>',
  photo: '<rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="9" cy="10" r="1.5"/><path d="M21 15l-5-5-7 7"/>',
  check: '<path d="M5 13l4 4L19 7"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  wrench: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"/>',
  save: '<path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><path d="M17 21v-8H7v8M7 3v5h8"/>',
  settings: '<circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09a1.65 1.65 0 0 0 1.51-1 1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33h.01a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51h.01a1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82v.01a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>',
  torch: '<path d="M9 18h6M10 22h4M12 2a7 7 0 0 0-4 12.7V17h8v-2.3A7 7 0 0 0 12 2z"/>',
  camera: '<path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z"/><circle cx="12" cy="13" r="4"/>',
  barcode: '<path d="M3 5v14M7 5v14M11 5v14M15 5v14M19 5v14M21 5v14"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>',
  moon: '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>',
  smartphone: '<rect x="5" y="2" width="14" height="20" rx="2"/><path d="M12 18h.01"/>',
  cart: '<circle cx="9" cy="20" r="1"/><circle cx="20" cy="20" r="1"/><path d="M1 1h4l2.68 13.39a2 2 0 0 0 2 1.61h9.72a2 2 0 0 0 2-1.61L23 6H6"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
  upload: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M17 8l-5-5-5 5M12 3v12"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 4v16"/>',
  trash: '<path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>',
  tag: '<path d="M20.59 13.41l-7.17 7.17a2 2 0 0 1-2.83 0L2 12V2h10l8.59 8.59a2 2 0 0 1 0 2.82z"/><circle cx="7" cy="7" r="1"/>',
  cloud: '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
  refresh: '<path d="M23 4v6h-6M1 20v-6h6"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/>',
  alert: '<path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><path d="M12 9v4M12 17h.01"/>',
  layers: '<polygon points="12 2 2 7 12 12 22 7 12 2"/><polyline points="2 17 12 22 22 17"/><polyline points="2 12 12 17 22 12"/>',
  columns: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M12 4v16"/>',
  sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
  key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M21 2l-9.6 9.6M15.5 7.5l3 3"/>',
  palette: '<circle cx="12" cy="12" r="9"/><circle cx="9" cy="10" r="1"/><circle cx="15" cy="10" r="1"/><circle cx="12" cy="15" r="1"/>',
  target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="4"/>'
};

function nrIcon(name, size = 20) {
  const path = NR_ICONS[name] || '';
  return `<svg class="nr-ic" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${path}</svg>`;
}
if (typeof window !== 'undefined') window.nrIcon = nrIcon;

function walletEsc(str) {
  if (typeof window !== 'undefined' && window.app && typeof window.app.escapeHTML === 'function') {
    return window.app.escapeHTML(str);
  }
  return String(str ?? '').replace(/[&<>'"]/g, t => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[t]));
}

function walletFormatMoney(num) {
  const n = Math.round((Number(num) || 0) * 100) / 100;
  return '$' + n.toLocaleString('en-US');
}

// 12/24 08:12
function walletFormatMinute(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// 今年只顯示月/日，其他年份加上年份
function walletFormatDay(iso, { withYear = false } = {}) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return (withYear || !sameYear) ? `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()}` : `${d.getMonth() + 1}/${d.getDate()}`;
}

// 加入日期與上次使用日期 (沒有就不顯示，不編造)
function walletDatesText(card) {
  const parts = [];
  const added = typeof getCardAddedAt === 'function' ? getCardAddedAt(card) : '';
  const used = typeof getCardLastUsedAt === 'function' ? getCardLastUsedAt(card) : '';
  if (added) parts.push(`加入 ${walletFormatDay(added, { withYear: true })}`);
  if (used) parts.push(`上次使用 ${walletFormatDay(used)}`);
  else if (card && card.cardType !== 'item') parts.push('還沒用過');
  return parts.join('・');
}

class WalletView {
  constructor() {
    this.order = [];
    this.currentId = null;
    this.renderedKey = '';
    this.sessionStartedAt = new Date().toISOString();
    this.hiddenAt = 0;
    this.customOpen = false;
    this.answering = false;
    this.promptReadyAt = 0;
    this.dwellNeedMs = WALLET_DWELL_MS;
    this.dwell = { cardId: null, startedAt: '', elapsed: 0, recorded: false };
    this.tickTimer = null;
    this.touchStart = null;
  }

  init() {
    const stage = document.getElementById('wallet-stage');
    const prev = document.getElementById('btn-wallet-prev');
    const next = document.getElementById('btn-wallet-next');
    if (prev) prev.addEventListener('click', () => this.step(-1));
    if (next) next.addEventListener('click', () => this.step(1));

    if (stage) {
      stage.addEventListener('touchstart', (e) => {
        const t = e.touches && e.touches[0];
        if (t) this.touchStart = { x: t.clientX, y: t.clientY };
      }, { passive: true });
      stage.addEventListener('touchend', (e) => {
        const t = e.changedTouches && e.changedTouches[0];
        if (!t || !this.touchStart) return;
        const dx = t.clientX - this.touchStart.x;
        const dy = t.clientY - this.touchStart.y;
        this.touchStart = null;
        if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.3) {
          this._suppressClick = true;
          setTimeout(() => { this._suppressClick = false; }, 350);
          this.step(dx < 0 ? 1 : -1);
        }
      }, { passive: true });
      stage.addEventListener('click', (e) => {
        if (this._suppressClick) return;
        const actionEl = e.target.closest('[data-wallet-action]');
        if (!actionEl) return;
        const action = actionEl.dataset.walletAction;
        if (action === 'edit-balance') this.promptBalance();
        else if (action === 'fullscreen') this.openFullscreen();
        else if (action === 'detail') this.openDetail();
      });
    }

    const prompt = document.getElementById('usage-prompt');
    if (prompt) {
      prompt.addEventListener('click', (e) => this.handlePromptClick(e));
      prompt.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' && e.target && e.target.id === 'usage-custom-input') {
          e.preventDefault();
          this.submitCustomAmount();
        }
      });
    }

    const empty = document.getElementById('wallet-empty');
    if (empty) {
      empty.addEventListener('click', (e) => {
        const btn = e.target.closest('[data-action]');
        if (!btn || !window.app) return;
        if (btn.dataset.action === 'wallet-scan') window.app.openScannerModal();
        else if (btn.dataset.action === 'wallet-manual') window.app.openManualAddModal();
        else if (btn.dataset.action === 'wallet-list') window.app.showListView();
      });
    }

    document.addEventListener('keydown', (e) => {
      if (!this.isPresenting()) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.key === 'ArrowLeft') this.step(-1);
      else if (e.key === 'ArrowRight') this.step(1);
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this.hiddenAt = Date.now();
        this.resetDwell();
        return;
      }
      // 切到背景時瀏覽器會自動放掉螢幕常亮，回來還在出示條碼就要重新要一次，不然結帳中螢幕會變暗或關掉
      if (this.isVisible() && this.currentId && window.barcodePresenter) {
        window.barcodePresenter.requestWakeLock();
      }
      if (this.hiddenAt && Date.now() - this.hiddenAt >= WALLET_NEW_SESSION_AFTER_MS) {
        // 下次打開：之前記下的「可能用過」現在可以問了
        this.sessionStartedAt = new Date().toISOString();
        this.hiddenAt = 0;
        this.dwellNeedMs = WALLET_DWELL_MS;
        this.render();
      }
    });

    if (!this.tickTimer) {
      this.tickTimer = setInterval(() => this.tick(), WALLET_TICK_MS);
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      let resizeTimer = null;
      window.addEventListener('resize', () => {
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (this.isVisible() && this.currentId) {
            this.renderedKey = '';
            this.renderCard();
          }
        }, 120);
      });
    }
  }

  isVisible() {
    const view = document.getElementById('wallet-view');
    return Boolean(view && !view.hidden);
  }

  // 條碼正在結帳畫面上：結帳畫面可見、App 在前景、沒有其他彈窗蓋住
  isPresenting() {
    if (!this.isVisible()) return false;
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return false;
    return !document.querySelector('.modal-overlay.active, .bottom-sheet-modal.active');
  }

  getCurrentCard() {
    return this.currentId ? window.cardStorage.getCard(this.currentId) : null;
  }

  // ===== 繪製 =====

  render() {
    const storage = window.cardStorage;
    const all = storage.getCards();
    this.order = typeof orderWalletCards === 'function' ? orderWalletCards(all) : all;

    if (!this.order.some(c => c.id === this.currentId)) {
      this.currentId = this.order.length ? this.order[0].id : null;
      this.renderedKey = '';
    }

    const empty = document.getElementById('wallet-empty');
    const stage = document.getElementById('wallet-stage');
    const nav = document.getElementById('wallet-nav');

    if (this.order.length === 0) {
      if (stage) stage.innerHTML = '';
      if (nav) nav.hidden = true;
      if (empty) {
        empty.hidden = false;
        const hasAny = all.length > 0;
        const title = document.getElementById('wallet-empty-title');
        const desc = document.getElementById('wallet-empty-desc');
        const listBtn = document.getElementById('btn-wallet-empty-list');
        if (title) title.textContent = hasAny ? '卡片都用完了，再加一張' : '還沒有卡片，先加第一張';
        if (desc) desc.textContent = hasAny ? '用完的卡還在「全部卡片」裡，可以查紀錄或刪除' : '對準卡片背面的條碼，自動讀卡號與檢核碼';
        if (listBtn) listBtn.hidden = !hasAny;
      }
      this.renderedKey = '';
      this.renderPrompt();
      return;
    }

    if (empty) empty.hidden = true;
    this.renderCard();
    this.renderNav();
    this.renderPrompt();
  }

  renderCard() {
    const stage = document.getElementById('wallet-stage');
    const card = this.getCurrentCard();
    if (!stage || !card) return;

    const code1 = card.code1 || card.code || '';
    const code2 = card.code2 || '';
    const key = [card.id, code1, code2, card.format || ''].join('|');

    // 同一張卡只更新文字，不重畫條碼 (結帳中重畫會讓店員掃到一半中斷)
    if (key === this.renderedKey && stage.querySelector('.wallet-card')) {
      this.updateMeta();
      return;
    }
    this.renderedKey = key;

    const brand = window.cardStorage.getCardBrand(card);
    const isItem = card.cardType === 'item';
    const isDefault711 = brand.id === (window.DEFAULT_BRAND || '711');
    const chipStyle = isDefault711 ? '' : ` style="border-color: ${walletEsc(brand.color)};"`;
    const presenter = window.barcodePresenter;
    const fmtCode = (c) => presenter ? presenter.formatCardCode(c) : c;
    const isQR = typeof normalizeBarcodeFormat === 'function' && normalizeBarcodeFormat(card.format) === 'QR';
    const svgClass = isQR ? 'clean-svg clean-svg-qr wallet-svg' : 'clean-svg wallet-svg';

    stage.innerHTML = `
      <article class="wallet-card" data-card-id="${walletEsc(card.id)}">
        <div class="wallet-card-head">
          <span class="nr-chip"${chipStyle}>${walletEsc(brand.label)}</span>
          <span class="wallet-card-name">${walletEsc(card.name || '')}</span>
        </div>
        <div class="wallet-balance-slot">
          ${isItem
            ? `<div class="wallet-item-status ${card.isRedeemed ? 'is-redeemed' : ''}">${nrIcon('gift', 22)}<span>${card.isRedeemed ? '已兌換' : '待兌換'}</span></div>`
            : `<div class="wallet-balance-block">
                <button type="button" class="wallet-balance nr-num" data-wallet-action="edit-balance" title="點一下改成正確餘額"></button>
                <div class="wallet-balance-note" data-wallet-balance-note hidden></div>
              </div>`}
        </div>
        <div class="wallet-dates nr-num" data-wallet-dates></div>
        <div class="wallet-barcode-box clean-barcode-card" data-wallet-action="fullscreen" title="點一下全螢幕出示">
          <div class="clean-barcode-row">
            <svg id="wallet-svg-1" class="${svgClass}"></svg>
            <div class="clean-digits nr-num">${walletEsc(fmtCode(code1))}</div>
          </div>
          ${code2 ? `
          <div class="clean-barcode-sep wallet-sep"></div>
          <div class="clean-barcode-row">
            <svg id="wallet-svg-2" class="clean-svg wallet-svg"></svg>
            <div class="clean-digits">${walletEsc(fmtCode(code2))}</div>
          </div>` : ''}
        </div>
        <div class="wallet-card-actions">
          <button type="button" class="nr-btn" data-wallet-action="fullscreen">${nrIcon('expand', 20)}<span>全螢幕</span></button>
          <button type="button" class="nr-btn" data-wallet-action="detail">${nrIcon('info', 20)}<span>詳情・紀錄</span></button>
        </div>
      </article>
    `;

    if (presenter) {
      if (code2) {
        presenter.renderBarcode('#wallet-svg-1', code1, card.format, 70, { fitWidth: true, maxWidth: 472, boxSelector: '.wallet-barcode-box' });
        presenter.renderBarcode('#wallet-svg-2', code2, 'CODE128', 64, { fitWidth: true, maxWidth: 472, boxSelector: '.wallet-barcode-box' });
      } else {
        presenter.renderBarcode('#wallet-svg-1', code1, card.format, 82, { fitWidth: true, maxWidth: 472, boxSelector: '.wallet-barcode-box' });
      }
      if (this.isVisible()) presenter.requestWakeLock();
    }
    this.updateMeta();
    this.resetDwell();
  }

  // 只更新餘額與日期文字
  updateMeta() {
    const card = this.getCurrentCard();
    const stage = document.getElementById('wallet-stage');
    if (!card || !stage) return;
    const balBtn = stage.querySelector('.wallet-balance');
    const balNote = stage.querySelector('[data-wallet-balance-note]');
    if (balBtn) {
      const info = getBalanceInfo(card);
      const mainText = info.exact
        ? `剩 ${walletFormatMoney(info.balance)}`
        : `最多剩 ${walletFormatMoney(info.balance)}`;
      balBtn.innerHTML = `<span>${walletEsc(mainText)}</span>${nrIcon('pencil', 18)}`;
      balBtn.classList.toggle('is-inexact', !info.exact);
      balBtn.setAttribute('aria-label', `${getBalanceLabel(card)}，點一下改成正確餘額`);
      if (balNote) {
        balNote.textContent = info.exact ? '' : `有 ${info.unrecorded} 次沒記，點餘額可改正確`;
        balNote.hidden = info.exact;
      }
    }
    const datesEl = stage.querySelector('[data-wallet-dates]');
    if (datesEl) {
      const text = walletDatesText(card);
      datesEl.textContent = text;
      datesEl.hidden = !text;
    }
  }

  renderNav() {
    const nav = document.getElementById('wallet-nav');
    const dots = document.getElementById('wallet-dots');
    if (!nav || !dots) return;
    const total = this.order.length;
    nav.hidden = total <= 1;
    const idx = Math.max(0, this.order.findIndex(c => c.id === this.currentId));
    if (total <= 7) {
      dots.innerHTML = this.order.map((c, i) => `<span class="wallet-dot ${i === idx ? 'active' : ''}"></span>`).join('')
        + `<span class="wallet-pos nr-num">${idx + 1} / ${total}</span>`
        + `<span class="sr-only">第 ${idx + 1} 張，共 ${total} 張</span>`;
    } else {
      dots.innerHTML = `<span class="wallet-pos nr-num">${idx + 1} / ${total}</span>`;
    }
  }

  step(delta) {
    if (this.order.length <= 1) return;
    const idx = this.order.findIndex(c => c.id === this.currentId);
    const nextIdx = (Math.max(0, idx) + delta + this.order.length) % this.order.length;
    this.currentId = this.order[nextIdx].id;
    this.dwellNeedMs = WALLET_DWELL_MS;
    this.renderCard();
    this.renderNav();
  }

  // ===== 自動記使用 =====

  resetDwell() {
    this.dwell = { cardId: null, startedAt: '', elapsed: 0, recorded: false };
  }

  tick() {
    const card = this.getCurrentCard();
    if (!card || card.cardType === 'item' || !this.isPresenting() || !this.renderedKey) {
      if (!this.isFullscreenFromWallet()) this.resetDwell();
      return;
    }
    if (this.dwell.cardId !== card.id) {
      this.dwell = { cardId: card.id, startedAt: new Date().toISOString(), elapsed: 0, recorded: false };
      return;
    }
    if (this.dwell.recorded) return;
    this.dwell.elapsed += WALLET_TICK_MS;
    if (this.dwell.elapsed >= this.dwellNeedMs) {
      this.dwell.recorded = true;
      // 只記時間、不扣款、不跳窗；畫面文字也先不動，避免結帳中條碼位置跳動 (下次換卡或打開時才更新)
      window.cardStorage.recordPossibleUse(card.id, this.dwell.startedAt).catch(err => {
        console.warn('[Wallet] 記錄使用失敗:', err);
      });
    }
  }

  isFullscreenFromWallet() {
    const fs = document.getElementById('fullscreen-barcode-modal');
    return Boolean(this._fullscreenFromWallet && fs && fs.classList.contains('active'));
  }

  // ===== 事後補記 (已移至詳情・紀錄中顯示，不在結帳畫面主動跳出) =====

  getPending(preferredCardId = null) {
    const list = window.cardStorage.getPendingUses(this.sessionStartedAt);
    return preferredCardId ? list.filter(p => p.cardId === preferredCardId) : list;
  }

  renderPrompt(preferredCardId = null) {
    const box = document.getElementById('usage-prompt');
    if (!box) return;
    const activeDetailId = preferredCardId || (window.barcodePresenter && window.barcodePresenter.currentCard ? window.barcodePresenter.currentCard.id : null);
    const pending = this.getPending(activeDetailId);
    box.dataset.scopeCardId = activeDetailId || '';
    if (pending.length === 0) {
      box.hidden = true;
      box.innerHTML = '';
      box.dataset.usageId = '';
      this.customOpen = false;
      return;
    }
    const { cardId, event } = pending[0];
    const card = window.cardStorage.getCard(cardId);
    if (!card) {
      box.hidden = true;
      return;
    }
    const amounts = window.cardStorage.getQuickAmounts();
    const showName = !activeDetailId && (this.order.length > 1 || cardId !== this.currentId);
    const more = pending.length - 1;

    // 剛回答完換成下一筆時，短暫不接受點擊：連點兩下的第二下才不會落在新的一筆上、把它也扣掉
    if (box.dataset.usageId && box.dataset.usageId !== event.id) {
      this.promptReadyAt = Date.now() + WALLET_PROMPT_SWITCH_GUARD_MS;
    }
    box.hidden = false;
    box.dataset.cardId = cardId;
    box.dataset.usageId = event.id;
    box.innerHTML = `
      <div class="usage-prompt-title">
        <span><strong>${walletEsc(walletFormatMinute(event.at))}</strong> 這次花多少？</span>
        ${showName ? `<span class="usage-prompt-card">${walletEsc(card.name || '')}</span>` : ''}
      </div>
      ${this.customOpen ? `
        <div class="usage-prompt-row">
          <input type="number" min="1" step="1" inputmode="numeric" class="usage-custom-input" id="usage-custom-input" placeholder="輸入金額" aria-label="這次花的金額">
          <button type="button" class="usage-chip usage-chip-primary" data-usage="custom-ok">扣款</button>
          <button type="button" class="usage-chip usage-chip-ghost" data-usage="custom-cancel">取消</button>
        </div>
      ` : `
        <div class="usage-prompt-row">
          ${amounts.map(a => `<button type="button" class="usage-chip usage-chip-amount" data-usage="amount" data-amount="${walletEsc(a)}">${walletEsc(walletFormatMoney(a))}</button>`).join('')}
        </div>
        <div class="usage-prompt-row">
          <button type="button" class="usage-chip usage-chip-ghost" data-usage="custom">自己輸入</button>
          <button type="button" class="usage-chip usage-chip-ghost" data-usage="none">沒刷</button>
          <button type="button" class="usage-chip usage-chip-ghost" data-usage="unknown">不記得</button>
          ${more > 0 ? `<button type="button" class="usage-skip-all" data-usage="skip-all">還有 ${more} 筆・全部略過</button>` : ''}
        </div>
      `}
    `;
    if (this.customOpen) {
      const input = document.getElementById('usage-custom-input');
      if (input) setTimeout(() => input.focus(), 30);
    }
  }

  handlePromptClick(e) {
    const btn = e.target.closest('[data-usage]');
    if (!btn || this.answering || Date.now() < this.promptReadyAt) return;
    const box = document.getElementById('usage-prompt');
    const cardId = box.dataset.cardId;
    const usageId = box.dataset.usageId;
    const kind = btn.dataset.usage;

    if (kind === 'amount') this.answer(cardId, usageId, { type: 'paid', amount: Number(btn.dataset.amount) });
    else if (kind === 'custom') { this.customOpen = true; this.renderPrompt(); }
    else if (kind === 'custom-cancel') { this.customOpen = false; this.renderPrompt(); }
    else if (kind === 'custom-ok') this.submitCustomAmount();
    else if (kind === 'none') this.answer(cardId, usageId, { type: 'none' });
    else if (kind === 'unknown') this.answer(cardId, usageId, { type: 'unknown' });
    else if (kind === 'skip-all') this.skipAll();
  }

  submitCustomAmount() {
    const box = document.getElementById('usage-prompt');
    const input = document.getElementById('usage-custom-input');
    const val = input ? Number(String(input.value).trim()) : NaN;
    if (!Number.isFinite(val) || val <= 0) {
      window.app?.showToast('⚠️ 請輸入大於 0 的金額', 'warning');
      return;
    }
    this.answer(box.dataset.cardId, box.dataset.usageId, { type: 'paid', amount: val });
  }

  async answer(cardId, usageId, answer) {
    this.answering = true;
    try {
      const res = await window.cardStorage.answerUsage(cardId, usageId, answer);
      this.customOpen = false;
      this.afterPromptHandled();
      const card = res.card;
      let msg;
      if (answer.type === 'paid') {
        msg = res.deducted < answer.amount
          ? `已扣 ${walletFormatMoney(res.deducted)}（餘額不夠 ${walletFormatMoney(answer.amount)}，已歸零）`
          : `已扣 ${walletFormatMoney(res.deducted)}，${getBalanceLabel(card)}`;
      } else if (answer.type === 'none') {
        msg = '已記為沒刷，不扣款';
      } else {
        msg = `已記為不記得，${getBalanceLabel(card)}`;
      }
      window.app?.refreshUI();
      if (window.barcodePresenter && window.barcodePresenter.currentCard) {
        window.barcodePresenter.openModal(window.barcodePresenter.currentCard.id);
      }
      window.app?.showActionToast('✅ ' + msg, '復原', async () => {
        await window.cardStorage.undoUsageAnswer(cardId, usageId, res.previousStatus);
        window.app?.refreshUI();
        if (window.barcodePresenter && window.barcodePresenter.currentCard) {
          window.barcodePresenter.openModal(window.barcodePresenter.currentCard.id);
        }
        window.app?.showToast('↩️ 已復原', 'info');
      });
    } catch (err) {
      window.app?.showToast('⚠️ ' + err.message, 'warning');
    } finally {
      this.answering = false;
    }
  }

  async skipAll() {
    const box = document.getElementById('usage-prompt');
    const activeDetailId = (window.barcodePresenter && window.barcodePresenter.currentCard && window.barcodePresenter.currentCard.id)
      || (box && box.dataset && box.dataset.scopeCardId)
      || null;
    const count = await window.cardStorage.skipAllPendingUses(this.sessionStartedAt, activeDetailId);
    this.customOpen = false;
    this.afterPromptHandled();
    window.app?.refreshUI();
    if (activeDetailId && window.barcodePresenter && window.barcodePresenter.currentCard) {
      window.barcodePresenter.openModal(activeDetailId);
    }
    if (count > 0) window.app?.showToast(`已略過 ${count} 筆，餘額會標示「最多剩」，可隨時點餘額改正確`, 'info');
  }

  // 回答 / 略過之後重新計時，而且這次打開要連續出示 20 秒才記 (避免在家補記時又多記一筆)
  afterPromptHandled() {
    this.dwellNeedMs = WALLET_DWELL_AFTER_ANSWER_MS;
    this.resetDwell();
  }

  // ===== 卡片動作 =====

  async promptBalance() {
    const card = this.getCurrentCard();
    if (!card || card.cardType === 'item') return;
    const input = prompt(`「${card.name}」現在實際剩多少？\n（改完後沒記的次數會歸零）`, card.balance);
    if (input === null) return;
    const trimmed = input.trim();
    const val = Number(trimmed);
    if (trimmed === '' || !Number.isFinite(val) || val < 0) {
      window.app?.showToast('⚠️ 請輸入大於或等於 0 的數字', 'warning');
      return;
    }
    try {
      const updated = await window.cardStorage.setVerifiedBalance(card.id, val);
      window.app?.refreshUI();
      window.app?.showToast(`✅ 已改為 ${getBalanceLabel(updated)}`, 'success');
    } catch (err) {
      window.app?.showToast('⚠️ ' + err.message, 'warning');
    }
  }

  openFullscreen() {
    const card = this.getCurrentCard();
    const presenter = window.barcodePresenter;
    if (!card || !presenter) return;
    presenter.currentCard = card;
    this._fullscreenFromWallet = true;
    // 按全螢幕就是要給店員刷：照原本 5 秒算
    this.dwellNeedMs = WALLET_DWELL_MS;
    presenter.openFullscreenBarcode();
  }

  openDetail() {
    const card = this.getCurrentCard();
    if (card && window.barcodePresenter) window.barcodePresenter.openModal(card.id);
  }
}

window.walletView = new WalletView();
