/**
 * 7-11 商品卡皮夾 - 條碼出示與實體照片管理模組 (barcode-view.js - v5 安全離線增強版)
 *
 * 升級重點：
 * 1. 移除危險的假條碼 Fallback：無法編碼時明確提示錯誤，絕不畫假線條誤導結帳。
 * 2. 完整支援多條碼格式 (CODE128 / CODE39 / EAN13 / EAN8 / UPC / QR_CODE) 與標準 >= 10X Quiet Zone 留白。
 * 3. 支援點擊條碼進入「全螢幕純白高亮出示模式」並提醒調高螢幕亮度，切回前景自動恢復 Wake Lock。
 * 4. 全面跳脫動態文字與驗證 photoUrl，使用頁內燈箱預覽照片，杜絕儲存型 XSS。
 */

function presenterIcon(name, size = 18) {
  return (typeof window !== 'undefined' && typeof window.nrIcon === 'function')
    ? window.nrIcon(name, size)
    : '';
}

function escapeHtmlSafe(str) {
  if (typeof window !== 'undefined' && window.app && typeof window.app.escapeHTML === 'function') {
    return window.app.escapeHTML(str);
  }
  return String(str || '').replace(/[&<>'"]/g, tag => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;'
  }[tag] || tag));
}

function getSafePhotoUrl(url) {
  if (typeof sanitizePhotoUrl === 'function') return sanitizePhotoUrl(url);
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  return /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i.test(trimmed) ? trimmed : '';
}

function normalizeBarcodeFormat(fmt) {
  const raw = String(fmt || 'CODE128').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (raw === 'QRCODE' || raw === 'QR') return 'QR';
  if (raw === 'CODE39') return 'CODE39';
  if (raw === 'EAN13') return 'EAN13';
  if (raw === 'EAN8') return 'EAN8';
  if (raw === 'UPCA' || raw === 'UPC') return 'UPC';
  return 'CODE128';
}

class BarcodePresenter {
  constructor() {
    this.currentCard = null;
    this.currentTab = 'barcode'; // 'barcode' | 'photo'
    this.wakeLock = null;
    this.isFullscreenOpen = false;
    this._visibilityBound = false;
    this._bindGlobalListeners();
  }

  _bindGlobalListeners() {
    if (this._visibilityBound || typeof document === 'undefined') return;
    this._visibilityBound = true;
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && (this.currentCard || this.isFullscreenOpen)) {
        this.requestWakeLock();
      }
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      let resizeTimer = null;
      window.addEventListener('resize', () => {
        if (!this.currentCard) return;
        clearTimeout(resizeTimer);
        resizeTimer = setTimeout(() => {
          if (this.isFullscreenOpen) this.openFullscreenBarcode();
          else if (this.currentTab === 'barcode' && document.getElementById('card-detail-modal')?.classList.contains('active')) {
            this.renderPresenterContent();
          }
        }, 120);
      });
    }
  }

  async requestWakeLock() {
    if (typeof navigator !== 'undefined' && 'wakeLock' in navigator) {
      try {
        this.wakeLock = await navigator.wakeLock.request('screen');
      } catch (err) {}
    }
  }

  releaseWakeLock() {
    if (this.wakeLock) {
      this.wakeLock.release().then(() => {
        this.wakeLock = null;
      }).catch(console.warn);
    }
  }

  // 繪製真實向量條碼 (不畫假條碼；無法繪製時回傳 { ok: false, error } 並於旁顯示錯誤說明)
  renderBarcode(svgElementOrSelector, code, format = 'CODE128', height = 65, options = {}) {
    const el = typeof svgElementOrSelector === 'string'
      ? document.querySelector(svgElementOrSelector)
      : svgElementOrSelector;

    const cleanCode = String(code || '').trim();
    if (!el || !cleanCode) {
      return { ok: false, error: '條碼內容為空' };
    }

    const normalizedFmt = normalizeBarcodeFormat(format);
    let barWidth = options.width || 2.1;
    let barHeight = height;
    // 左右白邊至少 28px (且滿足 ISO/IEC 15417 >= 10X Quiet Zone)
    let quietMargin = Math.max(options.margin || 28, 28, Math.ceil(barWidth * 10) + 2);

    // QR Code 改用本地 qrcode-generator 產出標準向量 QR
    if (normalizedFmt === 'QR') {
      try {
        if (typeof qrcode === 'undefined') {
          return this._markBarcodeError(el, '離線 QR 條碼元件未載入');
        }
        const qr = qrcode(0, 'M');
        qr.addData(cleanCode);
        qr.make();
        const count = qr.getModuleCount();
        const quiet = 4;
        const size = count + quiet * 2;
        let paths = '';
        for (let r = 0; r < count; r++) {
          for (let c = 0; c < count; c++) {
            if (qr.isDark(r, c)) {
              paths += `<rect x="${c + quiet}" y="${r + quiet}" width="1" height="1" fill="#000000"/>`;
            }
          }
        }
        el.setAttribute('viewBox', `0 0 ${size} ${size}`);
        el.setAttribute('width', String(Math.max(160, height * 2.4)));
        el.setAttribute('height', String(Math.max(160, height * 2.4)));
        el.innerHTML = `<rect width="${size}" height="${size}" fill="#ffffff"/>${paths}`;
        if (el.style) el.style.display = '';
        return { ok: true, format: 'QR' };
      } catch (e) {
        return this._markBarcodeError(el, '無法產生 QR Code，請改出示照片或手動輸入');
      }
    }

    // 1D 條碼使用本地 JsBarcode
    if (typeof JsBarcode === 'undefined') {
      return this._markBarcodeError(el, '條碼繪製元件尚未載入，請重新整理或改出示實體卡照片');
    }

    // 依容器寬度重新計算原生模組寬與條高（不靠 CSS 拉寬或縮小），確保不小於舊版且左右白邊 >= 28px、不超出白框
    if (options.fitWidth && typeof document !== 'undefined' && typeof document.createElementNS === 'function' && typeof el.getBoundingClientRect === 'function') {
      const box = el.closest && options.boxSelector ? el.closest(options.boxSelector) : el.parentElement;
      const boxWidth = box ? box.clientWidth : 0;
      const targetW = boxWidth > 0 ? Math.min(boxWidth, options.maxWidth || boxWidth) : (options.maxWidth || 0);
      if (targetW > 0) {
        const probe = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
        let probeFmt = normalizedFmt;
        let modules = 0;
        try {
          JsBarcode(probe, cleanCode, { format: probeFmt, width: 1, height: 10, margin: 0, displayValue: false });
          modules = parseFloat(probe.getAttribute('width')) || 0;
        } catch (e) {
          if (probeFmt !== 'CODE128') {
            try {
              probeFmt = 'CODE128';
              JsBarcode(probe, cleanCode, { format: 'CODE128', width: 1, height: 10, margin: 0, displayValue: false });
              modules = parseFloat(probe.getAttribute('width')) || 0;
            } catch (e2) {}
          }
        }
        if (modules > 0) {
          const minMargin = Math.max(options.margin || 28, 28);
          const availWith28 = targetW - minMargin * 2;
          const wWith28 = availWith28 > 0 ? Math.floor((availWith28 / modules) * 100) / 100 : 0;
          let fittedW;
          let computedMargin;
          if (wWith28 >= 1.8) {
            // 一般長度條碼：維持左右白邊至少 28px
            fittedW = Math.min(options.maxBarWidth || 4.2, wWith28);
            const maxSafeMargin = Math.floor((targetW - modules * fittedW) / 2);
            computedMargin = Math.max(minMargin, Math.min(maxSafeMargin, Math.ceil(fittedW * 10) + 2));
          } else {
            // 長碼在窄螢幕放不下 28px 白邊時：白邊可縮至 >= 10 個模組寬，確保不超出白框且不小於舊版
            fittedW = Math.min(options.maxBarWidth || 4.2, Math.max(0.5, Math.floor((targetW / (modules + 22)) * 100) / 100));
            const maxSafeMargin = Math.floor((targetW - modules * fittedW) / 2);
            computedMargin = Math.min(minMargin, Math.max(0, maxSafeMargin));
          }
          const scale = Math.max(1, fittedW / barWidth);
          barWidth = fittedW;
          barHeight = Math.ceil(height * scale);
          quietMargin = computedMargin;
        }
      }
    }

    const baseOpts = {
      format: normalizedFmt,
      lineColor: '#000000',
      width: barWidth,
      height: barHeight,
      displayValue: false,
      margin: quietMargin,
      background: '#ffffff'
    };

    try {
      JsBarcode(el, cleanCode, baseOpts);
      if (el.style) el.style.display = '';
      return { ok: true, format: normalizedFmt };
    } catch (e) {
      // 若指定格式 (如 EAN13/CODE39) 不符合檢查碼或字元集，嘗試改用標準 CODE128；若仍失敗則明說，絕不畫假條碼
      if (normalizedFmt !== 'CODE128') {
        try {
          JsBarcode(el, cleanCode, { ...baseOpts, format: 'CODE128' });
          if (el.style) el.style.display = '';
          return { ok: true, format: 'CODE128' };
        } catch (e2) {}
      }
      return this._markBarcodeError(el, '此條碼含不支援字元（如中文或特殊符號），無法繪製一維條碼，請改出示實體卡照片或報卡號');
    }
  }

  _markBarcodeError(svgEl, reason) {
    if (svgEl) {
      svgEl.innerHTML = '';
      if (svgEl.style) svgEl.style.display = 'none';
      const parent = svgEl.parentElement;
      if (parent && typeof document !== 'undefined' && document.createElement) {
        let errBox = parent.querySelector('.barcode-render-error');
        if (!errBox) {
          errBox = document.createElement('div');
          errBox.className = 'barcode-render-error';
          parent.insertBefore(errBox, svgEl.nextSibling);
        }
        errBox.innerHTML = `${presenterIcon('alert', 16)}<span>${escapeHtmlSafe(reason)}</span>`;
      }
    }
    return { ok: false, error: reason };
  }

  // 開啟卡片詳情
  openModal(cardId) {
    const card = window.cardStorage.getCard(cardId);
    if (!card) return;

    this.currentCard = card;
    this.currentTab = 'barcode';
    this.requestWakeLock();

    const modal = document.getElementById('card-detail-modal');
    if (!modal) return;

    const isItem = card.cardType === 'item';

    const nameEl = document.getElementById('modal-card-name');
    if (nameEl) {
      nameEl.textContent = card.name || (isItem ? '商品兌換券' : `${window.cardStorage.getCardBrand(card).label} 商品卡`);
    }

    const badgeEl = document.getElementById('modal-card-status-badge');
    if (badgeEl) {
      if (isItem) {
        badgeEl.textContent = card.isRedeemed ? '已使用' : '未兌換 (可出示)';
        badgeEl.className = `status-badge ${card.isRedeemed ? 'badge-depleted' : 'badge-active'}`;
      } else {
        badgeEl.textContent = card.balance > 0 ? '使用中' : '已用完';
        badgeEl.className = `status-badge ${card.balance > 0 ? 'badge-active' : 'badge-depleted'}`;
      }
    }

    const balancePanel = document.getElementById('modal-balance-panel');
    const itemActionPanel = document.getElementById('modal-item-action-panel');
    const moneyDeductBox = document.getElementById('modal-deduct-calculator');
    const markDepletedBtn = document.getElementById('btn-mark-depleted');

    if (isItem) {
      if (balancePanel) balancePanel.style.display = 'none';
      if (moneyDeductBox) moneyDeductBox.style.display = 'none';
      if (markDepletedBtn) markDepletedBtn.style.display = 'none';
      if (itemActionPanel) {
        itemActionPanel.style.display = 'block';
        const toggleBtn = document.getElementById('btn-toggle-item-redeem');
        if (toggleBtn) {
          toggleBtn.innerHTML = card.isRedeemed
            ? `${presenterIcon('refresh', 18)}<span>重新標記為「未使用」</span>`
            : `${presenterIcon('check', 18)}<span>標記此商品為「已使用」</span>`;
          toggleBtn.className = `nr-btn btn-redeem-action ${card.isRedeemed ? 'btn-redeemed-undo' : 'nr-btn-primary btn-redeemed-do'}`;
        }
      }
    } else {
      if (balancePanel) balancePanel.style.display = 'block';
      if (moneyDeductBox) moneyDeductBox.style.display = 'block';
      if (markDepletedBtn) markDepletedBtn.style.display = '';
      if (itemActionPanel) itemActionPanel.style.display = 'none';

      const balEl = document.getElementById('modal-card-balance');
      const faceEl = document.getElementById('modal-card-facevalue');
      if (balEl) balEl.textContent = card.balance;
      if (faceEl) faceEl.textContent = card.faceValue;
    }

    const unrecordedEl = document.getElementById('modal-card-unrecorded');
    if (unrecordedEl) {
      const missing = (!isItem && typeof countUnrecordedUses === 'function') ? countUnrecordedUses(card) : 0;
      unrecordedEl.hidden = missing === 0;
      unrecordedEl.textContent = missing > 0 ? `最多剩・有 ${missing} 次沒記（按「改餘額」填正確數字就會歸零）` : '';
    }

    const datesEl = document.getElementById('modal-card-dates');
    if (datesEl) {
      const text = typeof walletDatesText === 'function' ? walletDatesText(card) : '';
      datesEl.textContent = text;
      datesEl.hidden = !text;
    }

    this.renderPresenterContent();
    if (typeof window !== 'undefined' && window.walletView && typeof window.walletView.renderPrompt === 'function') {
      window.walletView.renderPrompt(card.id);
    }
    this.renderUsageList(card);
    this.renderHistoryList(card.history || []);

    const spendInput = document.getElementById('quick-spend-input');
    if (spendInput) spendInput.value = '';

    modal.classList.add('active');
    const sheet = modal.querySelector && modal.querySelector('.sheet-content');
    if (sheet) sheet.scrollTop = 0;
    document.body.style.overflow = 'hidden';
  }

  promptRename() {
    if (!this.currentCard) return;
    const oldName = this.currentCard.name || '';
    const newName = prompt('請輸入新的卡片/商品名稱 (例如：大杯熱拿鐵、100元禮券)：', oldName);
    if (newName !== null && newName.trim() && newName.trim() !== oldName) {
      window.cardStorage.renameCard(this.currentCard.id, newName.trim()).then(updated => {
        if (!updated) return;
        this.currentCard = updated;
        const nameEl = document.getElementById('modal-card-name');
        if (nameEl) nameEl.textContent = updated.name;
        this.renderHistoryList(updated.history || []);
        window.app?.refreshUI();
        window.app?.showToast(`✏️ 名稱已更新為：「${updated.name}」`, 'success');
      });
    }
  }

  async toggleCurrentItemRedeem() {
    if (!this.currentCard) return;
    const updated = await window.cardStorage.toggleRedeem(this.currentCard.id);
    this.currentCard = updated;
    this.openModal(updated.id);
    window.app?.refreshUI();
    window.app?.showToast(updated.isRedeemed ? '✅ 已標記為【已使用】' : '↩️ 已恢復為【未使用】', 'info');
  }

  switchTab(tab) {
    this.currentTab = tab;
    this.renderPresenterContent();
  }

  renderPresenterContent() {
    const container = document.getElementById('modal-barcode-container');
    if (!container || !this.currentCard) return;

    const card = this.currentCard;
    const code1 = card.code1 || card.code || '';
    const code2 = card.code2 || '';
    const safePhoto = getSafePhotoUrl(card.photoUrl);
    const hasPhoto = Boolean(safePhoto);
    const showBrightnessTip = window.cardStorage?.settings?.highBrightnessReminder !== false;

    const tabHtml = `
      <div class="presenter-tab-switch">
        <button type="button" class="presenter-tab-btn ${this.currentTab === 'barcode' ? 'active' : ''}" data-presenter-tab="barcode">
          ${presenterIcon('barcode', 18)}<span>數位條碼</span>
        </button>
        <button type="button" class="presenter-tab-btn ${this.currentTab === 'photo' ? 'active' : ''}" data-presenter-tab="photo">
          ${presenterIcon('photo', 18)}<span>實體卡照片</span>${hasPhoto ? presenterIcon('check', 16) : ''}
        </button>
      </div>
    `;

    if (this.currentTab === 'photo') {
      if (hasPhoto) {
        container.innerHTML = `
          ${tabHtml}
          <div class="card-photo-wrapper">
            <img class="card-real-photo" id="modal-real-photo-img" alt="商品卡照片">
          </div>
          <div class="photo-action-row">
            <label class="nr-btn btn-retake-photo">
              ${presenterIcon('refresh', 18)}<span>重拍／更換照片</span>
              <input type="file" accept="image/*" capture="environment" style="display:none;" id="input-retake-photo">
            </label>
          </div>
        `;
        const imgEl = document.getElementById('modal-real-photo-img');
        if (imgEl) {
          imgEl.src = safePhoto;
          imgEl.addEventListener('click', () => this.previewPhotoFull(safePhoto));
        }
        const retakeInput = document.getElementById('input-retake-photo');
        if (retakeInput) {
          retakeInput.addEventListener('change', (ev) => this.handlePhotoUpload(ev));
        }
      } else {
        container.innerHTML = `
          ${tabHtml}
          <div class="card-photo-empty">
            <div class="card-photo-empty-icon" aria-hidden="true">${presenterIcon('camera', 32)}</div>
            <div class="card-photo-empty-text">尚未拍攝此卡片的實體照片</div>
            <label class="nr-btn nr-btn-primary btn-primary">
              ${presenterIcon('camera', 18)}<span>立即拍照存入</span>
              <input type="file" accept="image/*" capture="environment" style="display:none;" id="input-first-photo">
            </label>
          </div>
        `;
        const firstInput = document.getElementById('input-first-photo');
        if (firstInput) {
          firstInput.addEventListener('change', (ev) => this.handlePhotoUpload(ev));
        }
      }
    } else {
      const escCode1 = escapeHtmlSafe(this.formatCardCode(code1));
      const escCode2 = escapeHtmlSafe(this.formatCardCode(code2));
      const isQR = normalizeBarcodeFormat(card.format) === 'QR';
      const svgClass = isQR ? 'clean-svg clean-svg-qr' : 'clean-svg';
      const brightnessTipHtml = showBrightnessTip
        ? `<span class="barcode-tip-inline">${presenterIcon('sun', 16)}<span>結帳請調高螢幕亮度</span></span>`
        : '<span></span>';

      if (code2) {
        container.innerHTML = `
          ${tabHtml}
          <div class="clean-barcode-card" id="clean-barcode-tap-target" title="點擊放大全螢幕純白出示">
            <div class="clean-barcode-row">
              <svg id="modal-barcode-svg-1" class="${svgClass}"></svg>
              <div class="clean-digits nr-num">${escCode1}</div>
            </div>
            <div class="clean-barcode-sep"></div>
            <div class="clean-barcode-row">
              <svg id="modal-barcode-svg-2" class="clean-svg"></svg>
              <div class="clean-digits">${escCode2}</div>
            </div>
            <div class="clean-barcode-footer">
              ${brightnessTipHtml}
              <button type="button" class="btn-fullscreen-barcode" id="btn-open-fullscreen-barcode">${presenterIcon('expand', 16)}<span>全螢幕出示</span></button>
            </div>
          </div>
        `;
        setTimeout(() => {
          this.renderBarcode('#modal-barcode-svg-1', code1, card.format, 64, { fitWidth: true, maxWidth: 360, boxSelector: '.clean-barcode-card' });
          this.renderBarcode('#modal-barcode-svg-2', code2, 'CODE128', 62, { fitWidth: true, maxWidth: 360, boxSelector: '.clean-barcode-card' });
        }, 20);
      } else {
        container.innerHTML = `
          ${tabHtml}
          <div class="clean-barcode-card" id="clean-barcode-tap-target" title="點擊放大全螢幕純白出示">
            <div class="clean-barcode-row">
              <svg id="modal-barcode-svg-single" class="${svgClass}"></svg>
              <div class="clean-digits nr-num">${escCode1}</div>
            </div>
            <div class="clean-barcode-footer">
              ${brightnessTipHtml}
              <button type="button" class="btn-fullscreen-barcode" id="btn-open-fullscreen-barcode">${presenterIcon('expand', 16)}<span>全螢幕出示</span></button>
            </div>
          </div>
        `;
        setTimeout(() => {
          this.renderBarcode('#modal-barcode-svg-single', code1, card.format, 82, { fitWidth: true, maxWidth: 360, boxSelector: '.clean-barcode-card' });
        }, 20);
      }

      const fsBtn = document.getElementById('btn-open-fullscreen-barcode');
      if (fsBtn) {
        fsBtn.addEventListener('click', (ev) => {
          ev.stopPropagation();
          this.openFullscreenBarcode();
        });
      }
      const tapCard = document.getElementById('clean-barcode-tap-target');
      if (tapCard) {
        tapCard.addEventListener('click', () => this.openFullscreenBarcode());
      }
    }

    container.querySelectorAll('[data-presenter-tab]').forEach(btn => {
      btn.addEventListener('click', () => this.switchTab(btn.dataset.presenterTab));
    });
  }

  // 全螢幕純白高對比出示模式 (店員掃描槍最佳化)
  openFullscreenBarcode() {
    if (!this.currentCard) return;
    const modal = document.getElementById('fullscreen-barcode-modal');
    const body = document.getElementById('fullscreen-barcode-body');
    const titleEl = document.getElementById('fullscreen-barcode-title');
    if (!modal || !body) return;

    const card = this.currentCard;
    const code1 = card.code1 || card.code || '';
    const code2 = card.code2 || '';
    const isQR = normalizeBarcodeFormat(card.format) === 'QR';
    if (titleEl) titleEl.textContent = card.name || '條碼出示';

    body.innerHTML = code2
      ? `
        <div class="fs-barcode-block">
          <svg id="fs-barcode-svg-1" class="${isQR ? 'fs-svg-qr' : 'fs-svg'}"></svg>
          <div class="fs-digits">${escapeHtmlSafe(this.formatCardCode(code1))}</div>
        </div>
        <div class="fs-barcode-sep"></div>
        <div class="fs-barcode-block">
          <svg id="fs-barcode-svg-2" class="fs-svg"></svg>
          <div class="fs-digits">${escapeHtmlSafe(this.formatCardCode(code2))}</div>
        </div>
      `
      : `
        <div class="fs-barcode-block">
          <svg id="fs-barcode-svg-single" class="${isQR ? 'fs-svg-qr' : 'fs-svg'}"></svg>
          <div class="fs-digits">${escapeHtmlSafe(this.formatCardCode(code1))}</div>
        </div>
      `;

    modal.classList.add('active');
    this.isFullscreenOpen = true;
    this.requestWakeLock();

    setTimeout(() => {
      if (code2) {
        this.renderBarcode('#fs-barcode-svg-1', code1, card.format, 94, { width: 2.4, margin: 28, fitWidth: true, maxWidth: 516, boxSelector: '.fs-barcode-body' });
        this.renderBarcode('#fs-barcode-svg-2', code2, 'CODE128', 88, { width: 2.4, margin: 28, fitWidth: true, maxWidth: 516, boxSelector: '.fs-barcode-body' });
      } else {
        this.renderBarcode('#fs-barcode-svg-single', code1, card.format, 108, { width: 2.4, margin: 28, fitWidth: true, maxWidth: 516, boxSelector: '.fs-barcode-body' });
      }
    }, 20);
  }

  closeFullscreenBarcode() {
    const modal = document.getElementById('fullscreen-barcode-modal');
    if (modal) modal.classList.remove('active');
    this.isFullscreenOpen = false;
  }

  async handlePhotoUpload(e) {
    const file = e.target.files[0];
    if (!file || !this.currentCard) return;

    window.app?.showToast('📸 正在壓縮並儲存卡片照片...', 'info');
    try {
      const dataUrl = await this.compressImage(file, 1200, 0.82);
      const updated = await window.cardStorage.updateCard(this.currentCard.id, {
        photoUrl: dataUrl,
        preferredView: 'photo',
        historyNote: '更新實體卡片照片',
        historyType: 'info'
      });

      this.currentCard = updated;
      this.currentTab = 'photo';
      this.renderPresenterContent();
      this.renderHistoryList(updated.history || []);
      window.app?.refreshUI();
      window.app?.showToast('✅ 卡片照片已成功儲存！', 'success');
    } catch (err) {
      window.app?.showToast('❌ 照片儲存失敗：' + err.message, 'error');
    }
  }

  compressImage(file, maxWidth = 1200, quality = 0.82) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('無法讀取照片檔案'));
      reader.onload = (e) => {
        const img = new Image();
        img.onerror = () => reject(new Error('無效的圖片格式'));
        img.onload = () => {
          const canvas = document.createElement('canvas');
          let w = img.width;
          let h = img.height;
          if (w > maxWidth) {
            h = Math.round((h * maxWidth) / w);
            w = maxWidth;
          }
          canvas.width = w;
          canvas.height = h;
          const ctx = canvas.getContext('2d');
          ctx.drawImage(img, 0, 0, w, h);
          resolve(canvas.toDataURL('image/jpeg', quality));
        };
        img.src = e.target.result;
      };
      reader.readAsDataURL(file);
    });
  }

  // 安全頁內燈箱放大照片 (取代不安全的 window.open + document.write)
  previewPhotoFull(url) {
    const safe = getSafePhotoUrl(url);
    if (!safe) return;
    const modal = document.getElementById('photo-lightbox-modal');
    const img = document.getElementById('photo-lightbox-img');
    if (modal && img) {
      img.src = safe;
      modal.classList.add('active');
    }
  }

  closePhotoLightbox() {
    const modal = document.getElementById('photo-lightbox-modal');
    const img = document.getElementById('photo-lightbox-img');
    if (modal) modal.classList.remove('active');
    if (img) img.src = '';
  }

  closeModal() {
    this.closeFullscreenBarcode();
    this.closePhotoLightbox();
    const modal = document.getElementById('card-detail-modal');
    if (modal) {
      modal.classList.remove('active');
    }
    document.body.style.overflow = '';
    this.releaseWakeLock();
    this.currentCard = null;
  }

  formatCardCode(code) {
    if (!code) return '';
    return String(code).replace(/(\d{4})(?=\d)/g, '$1 ');
  }

  renderHistoryList(history) {
    const container = document.getElementById('modal-history-list');
    if (!container) return;

    if (!history || history.length === 0) {
      container.innerHTML = '<div class="empty-history">尚無異動紀錄</div>';
      return;
    }

    container.innerHTML = history.slice(0, 15).map(h => {
      const date = new Date(h.date);
      const timeStr = Number.isNaN(date.getTime())
        ? ''
        : `${date.getMonth() + 1}/${date.getDate()} ${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
      const isDeduct = h.type === 'deduct';
      const safeNote = escapeHtmlSafe(h.note || (isDeduct ? '消費扣款' : '異動紀錄'));
      const amountText = isDeduct ? `-$${h.amount}` : (h.type === 'info' ? '' : `$${h.balanceAfter}`);

      return `
        <div class="history-item">
          <div class="history-left">
            <span class="history-icon ${isDeduct ? 'icon-deduct' : 'icon-edit'}" aria-hidden="true">
              ${isDeduct ? presenterIcon('cart', 16) : presenterIcon('pencil', 16)}
            </span>
            <div>
              <div class="history-note">${safeNote}</div>
              <div class="history-time nr-num">${escapeHtmlSafe(timeStr)}</div>
            </div>
          </div>
          <div class="history-right nr-num">
            ${amountText ? `<div class="history-amount ${isDeduct ? 'amount-minus' : 'amount-neutral'}">${escapeHtmlSafe(amountText)}</div>` : ''}
            <div class="history-balance">餘額 $${escapeHtmlSafe(h.balanceAfter ?? 0)}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  // 使用紀錄：結帳畫面自動記下的「可能用過」與補記結果 (新的在上)
  renderUsageList(card) {
    const section = document.getElementById('modal-usage-section');
    const container = document.getElementById('modal-usage-list');
    if (!container) return;
    const usage = Array.isArray(card && card.usage) ? [...card.usage].reverse() : [];
    if (section) section.style.display = (card && card.cardType === 'item') ? 'none' : '';
    if (usage.length === 0) {
      container.innerHTML = '<div class="empty-history">還沒有使用紀錄（結帳畫面出示條碼約 5 秒會自動記下）</div>';
      return;
    }
    const labels = {
      pending: ['可能用過・還沒記金額', 'icon-edit'],
      paid: ['已記', 'icon-deduct'],
      none: ['沒刷', 'icon-edit'],
      unknown: ['不記得金額', 'icon-edit'],
      skipped: ['略過沒記', 'icon-edit'],
      settled: ['已用核對餘額結清', 'icon-edit']
    };
    container.innerHTML = usage.slice(0, 30).map(ev => {
      const d = new Date(ev.at);
      const timeStr = Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      const [label, icon] = labels[ev.status] || labels.unknown;
      const note = ev.merged ? `${label}（另一台裝置記的）` : label;
      return `
        <div class="history-item">
          <div class="history-left">
            <span class="history-icon ${icon}" aria-hidden="true">${ev.status === 'paid' ? presenterIcon('cart', 16) : presenterIcon('clock', 16)}</span>
            <div>
              <div class="history-note">${escapeHtmlSafe(note)}</div>
              <div class="history-time nr-num">${escapeHtmlSafe(timeStr)}</div>
            </div>
          </div>
          <div class="history-right nr-num">
            ${ev.status === 'paid' ? `<div class="history-amount amount-minus">-$${escapeHtmlSafe(ev.amount ?? 0)}</div>` : ''}
          </div>
        </div>
      `;
    }).join('');
  }

  async executeDeduct(amount, customNote = '') {
    if (!this.currentCard) return;

    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) {
      window.app?.showToast('⚠️ 請輸入有效的消費扣款金額', 'warning');
      return;
    }

    if (this.currentCard.balance <= 0) {
      window.app?.showToast('⚠️ 此卡餘額已為 $0，無法再扣款', 'warning');
      return;
    }

    if (num > this.currentCard.balance) {
      const confirmOver = confirm(`此卡剩餘 $${this.currentCard.balance}，扣款 $${num} 將使餘額歸零，是否繼續？`);
      if (!confirmOver) return;
    }

    try {
      const actualDeduct = Math.min(num, this.currentCard.balance);
      const updated = await window.cardStorage.deductCard(this.currentCard.id, num, customNote);
      this.currentCard = updated;
      this.openModal(updated.id);
      window.app?.refreshUI();
      window.app?.showToast(`✅ 已扣款 $${actualDeduct}，剩餘餘額 $${updated.balance}`, 'success');
    } catch (err) {
      window.app?.showToast('⚠️ ' + err.message, 'warning');
    }
  }

  async executeSetBalance(newBalance) {
    if (!this.currentCard) return;

    const val = Number(newBalance);
    if (!Number.isFinite(val) || val < 0) {
      window.app?.showToast('⚠️ 餘額不能小於 0', 'warning');
      return;
    }

    // 直接改成正確數字：之前沒記的次數一併歸零
    const updated = await window.cardStorage.setVerifiedBalance(this.currentCard.id, val);

    this.currentCard = updated;
    this.openModal(updated.id);
    window.app?.refreshUI();
    window.app?.showToast(`✅ 餘額已更新為 $${val}`, 'success');
  }
}

window.barcodePresenter = new BarcodePresenter();
