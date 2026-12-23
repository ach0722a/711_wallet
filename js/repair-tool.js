/**
 * 7-11 商品卡皮夾 - 條碼修復與透光條紋比對工作台 (repair-tool.js - v2)
 *
 * 修正重點：
 * 1. 移除寫死的個人測試碼，改由實際輸入字串產生易混淆字元 (0/O、1/I/L、5/S、8/B 等) 候選組合。
 * 2. 修正「並排逐條對照」模式無法顯示模擬條碼的 DOM/CSS 錯誤，並同步初始確認碼與 Y 軸滑桿。
 * 3. 關閉彈窗時確實清除前一張卡片的殘留照片。
 * 4. 支援無 BarcodeDetector 的瀏覽器透過 cardScanner 增強引擎重試解碼，並實作真實直方圖均衡化。
 * 5. 套用修復時依單段／雙段卡片更新對應欄位，上傳照片先壓縮再存檔。
 */

const OCR_CONFUSION_MAP = {
  '0': ['O', 'Q', 'D'],
  'O': ['0', 'Q', 'D'],
  '1': ['I', 'L', '7'],
  'I': ['1', 'L', 'J'],
  'L': ['1', 'I'],
  '5': ['S', '6'],
  'S': ['5', '8'],
  '8': ['B', '3'],
  'B': ['8', '3'],
  '2': ['Z'],
  'Z': ['2'],
  '6': ['G', '5'],
  'G': ['6', 'C'],
  '=': ['E', 'F'],
  '-': ['1', 'I']
};

class BarcodeRepairTool {
  constructor() {
    this.currentImageSrc = null;
    this.targetCardId = null;
    this.isProcessing = false;

    this.overlayOpacity = 0.65;
    this.overlayScale = 1.0;
    this.overlayOffsetX = 0;
    this.overlayOffsetY = 0;
    this.viewMode = 'overlay'; // 'overlay' | 'split'
    this.currentCandidateCode = '';
    this.originalGarbled = '';
  }

  openModal(cardId = null, initialGarbledCode = '') {
    this.targetCardId = cardId;
    const modal = document.getElementById('repair-modal');
    if (!modal) return;

    this._resetPhotoDisplay();
    this.resetTransform();
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';

    const inputGarbled = document.getElementById('repair-garbled-input');
    const finalInput = document.getElementById('repair-final-code');

    if (cardId) {
      const card = window.cardStorage.getCard(cardId);
      if (card) {
        if (card.photoUrl) {
          this.loadImage(card.photoUrl);
        }
        const codeToFix = card.code2 || card.code1 || card.code || '';
        if (inputGarbled) inputGarbled.value = codeToFix;
        this.originalGarbled = codeToFix;
        this.currentCandidateCode = codeToFix.toUpperCase();
        if (finalInput) finalInput.value = this.currentCandidateCode;
        this.generateCandidates(codeToFix);
      }
    } else {
      const startStr = String(initialGarbledCode || '').trim();
      if (inputGarbled) inputGarbled.value = startStr;
      this.originalGarbled = startStr;
      this.currentCandidateCode = startStr.replace(/[^A-Za-z0-9]/g, '').toUpperCase();
      if (finalInput) finalInput.value = this.currentCandidateCode;
      this.generateCandidates(startStr);
    }

    this.updateComparatorView();
  }

  _resetPhotoDisplay() {
    this.currentImageSrc = null;
    const imgPreview = document.getElementById('repair-photo-preview');
    const placeholder = document.getElementById('repair-photo-placeholder');
    const statusEl = document.getElementById('repair-status-text');
    if (imgPreview) {
      imgPreview.src = '';
      imgPreview.style.display = 'none';
    }
    if (placeholder) placeholder.style.display = '';
    if (statusEl) statusEl.textContent = '請載入卡片照片，系統將自動增強影像並嘗試解碼';
  }

  closeModal() {
    const modal = document.getElementById('repair-modal');
    if (modal) modal.classList.remove('active');
    document.body.style.overflow = '';
    this._resetPhotoDisplay();
    this.targetCardId = null;
  }

  loadImage(src, rawFile = null) {
    this.currentImageSrc = src;
    const imgPreview = document.getElementById('repair-photo-preview');
    const placeholder = document.getElementById('repair-photo-placeholder');

    if (imgPreview) {
      imgPreview.src = src;
      imgPreview.style.display = 'block';
    }
    if (placeholder) placeholder.style.display = 'none';

    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.onload = () => {
      this.runMultiPassScan(img, rawFile);
      this.updateComparatorView();
    };
    img.src = src;
  }

  async handleFileUpload(e) {
    const file = e.target.files[0];
    if (!file) return;
    e.target.value = '';

    try {
      // 上傳時立即壓縮，避免未壓縮大圖塞爆儲存空間
      const compressed = window.barcodePresenter && typeof window.barcodePresenter.compressImage === 'function'
        ? await window.barcodePresenter.compressImage(file, 1200, 0.84)
        : await new Promise((res, rej) => {
          const r = new FileReader();
          r.onload = (ev) => res(ev.target.result);
          r.onerror = () => rej(new Error('讀取照片失敗'));
          r.readAsDataURL(file);
        });
      this.loadImage(compressed, file);
      window.app?.showToast('🖼️ 已載入照片，正在增強影像並嘗試自動解碼...', 'info');
    } catch (err) {
      window.app?.showToast('❌ ' + err.message, 'error');
    }
  }

  // 多輪增強自動解碼 (優先使用 cardScanner 完整解碼管線，沒有原生 BarcodeDetector 也能在 Safari/Firefox 運作)
  async runMultiPassScan(sourceImg, rawFile = null) {
    if (this.isProcessing) return;
    this.isProcessing = true;

    const statusEl = document.getElementById('repair-status-text');
    if (statusEl) statusEl.textContent = '🔄 正在進行多輪影像增強與條碼重掃...';

    let foundBarcode = null;

    try {
      // 1. 若有原始檔案且 cardScanner.decodeImageFile 可用，先跑完整跨瀏覽器多輪增強管線
      if (rawFile && window.cardScanner && typeof window.cardScanner.decodeImageFile === 'function') {
        const decoded = await window.cardScanner.decodeImageFile(rawFile);
        if (decoded && (decoded.code2 || decoded.code1)) {
          foundBarcode = decoded.code2 || decoded.code1;
        }
      }

      // 2. 若仍未找到且瀏覽器支援原生 BarcodeDetector，補跑濾鏡集
      if (!foundBarcode && typeof window !== 'undefined' && 'BarcodeDetector' in window) {
        const canvas = document.createElement('canvas');
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        const scale = Math.min(1, 1400 / Math.max(sourceImg.width, sourceImg.height));
        canvas.width = Math.max(1, Math.round(sourceImg.width * scale));
        canvas.height = Math.max(1, Math.round(sourceImg.height * scale));

        const filters = [
          { name: '直方圖均衡化', fn: (d) => this.applyEqualize(d) },
          { name: '標準高對比二值化', fn: (d) => this.applyThreshold(d, 128, 2.0) },
          { name: '強效邊緣銳化', fn: (d) => this.applySharpen(d, canvas.width, canvas.height) },
          { name: '低亮暗部提取', fn: (d) => this.applyThreshold(d, 85, 2.4) },
          { name: '高光反光抑制', fn: (d) => this.applyThreshold(d, 175, 2.2) },
          { name: '黑白反相增強', fn: (d) => this.applyInvert(d) }
        ];

        const detector = new window.BarcodeDetector({ formats: ['code_128', 'code_39', 'ean_13', 'qr_code'] });
        for (let i = 0; i < filters.length; i++) {
          const f = filters[i];
          if (statusEl) statusEl.textContent = `🔍 [濾鏡 ${i + 1}/${filters.length}] ${f.name} 分析中...`;
          ctx.drawImage(sourceImg, 0, 0, canvas.width, canvas.height);
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          f.fn(imgData.data);
          ctx.putImageData(imgData, 0, 0);

          const results = await detector.detect(canvas);
          if (results && results.length > 0) {
            for (const r of results) {
              const val = String(r.rawValue || '').trim().toUpperCase();
              if (/^[A-Z0-9]{8}$/.test(val) || /^\d{10,24}$/.test(val)) {
                foundBarcode = val;
                break;
              }
            }
            if (foundBarcode) break;
          }
        }
      }
    } catch (err) {
      console.warn('[Repair] 自動重掃過程例外:', err);
    }

    this.isProcessing = false;

    if (foundBarcode) {
      const safeFound = window.app ? window.app.escapeHTML(foundBarcode) : foundBarcode;
      if (statusEl) {
        statusEl.innerHTML = `<span style="color: var(--c-neon-green); font-weight: 800;">🎉 自動還原解碼成功：<b>${safeFound}</b></span>`;
      }
      window.app?.showToast(`🎉 影像增強成功還原：${foundBarcode}`, 'success');
      this.selectCandidate(foundBarcode);
    } else {
      if (statusEl) {
        statusEl.innerHTML = `<span style="color: var(--c-orange); font-weight: 700;">⚠️ 照片較模糊或反光，請使用下方「透光條紋比對」與「逐字推敲盤」手動核對！</span>`;
      }
    }
  }

  applyThreshold(d, threshold = 128, contrast = 2.0) {
    for (let i = 0; i < d.length; i += 4) {
      let gray = (d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
      gray = ((gray - 128) * contrast) + 128;
      const v = gray > threshold ? 255 : 0;
      d[i] = v; d[i + 1] = v; d[i + 2] = v;
    }
  }

  applySharpen(d, w, h) {
    const weights = [0, -1, 0, -1, 5, -1, 0, -1, 0];
    const copy = new Uint8ClampedArray(d);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        let r = 0, g = 0, b = 0;
        for (let cy = 0; cy < 3; cy++) {
          for (let cx = 0; cx < 3; cx++) {
            const idx = ((y + cy - 1) * w + (x + cx - 1)) * 4;
            const wt = weights[cy * 3 + cx];
            r += copy[idx] * wt;
            g += copy[idx + 1] * wt;
            b += copy[idx + 2] * wt;
          }
        }
        const dstIdx = (y * w + x) * 4;
        d[dstIdx] = Math.min(255, Math.max(0, r));
        d[dstIdx + 1] = Math.min(255, Math.max(0, g));
        d[dstIdx + 2] = Math.min(255, Math.max(0, b));
      }
    }
  }

  // 真實灰階直方圖均衡化 (CDF 映射)
  applyEqualize(d) {
    const hist = new Uint32Array(256);
    const total = d.length / 4;
    const grays = new Uint8Array(total);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const g = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
      grays[p] = g;
      hist[g]++;
    }
    const cdf = new Uint32Array(256);
    let acc = 0, cdfMin = 0;
    for (let i = 0; i < 256; i++) {
      acc += hist[i];
      cdf[i] = acc;
      if (cdfMin === 0 && acc > 0) cdfMin = acc;
    }
    const denom = Math.max(1, total - cdfMin);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      const eq = Math.round(((cdf[grays[p]] - cdfMin) / denom) * 255);
      d[i] = eq; d[i + 1] = eq; d[i + 2] = eq;
    }
  }

  applyInvert(d) {
    for (let i = 0; i < d.length; i += 4) {
      d[i] = 255 - d[i]; d[i + 1] = 255 - d[i + 1]; d[i + 2] = 255 - d[i + 2];
    }
  }

  // 依據實際輸入的疑似亂碼動態生成 OCR 易混淆字元替換候選組合 (不再寫死開發測試碼)
  generateCandidates(garbledStr) {
    const raw = String(garbledStr || '').trim().toUpperCase();
    this.originalGarbled = raw;
    const container = document.getElementById('repair-candidates-grid');

    if (!raw) {
      if (container) {
        container.innerHTML = '<div class="empty-history">請於上方輸入掃描到的疑似亂碼或條碼，系統將自動列出易混淆字元組合</div>';
      }
      this.renderBitTuner(this.currentCandidateCode);
      return;
    }

    const base = raw
      .replace(/=/g, 'E')
      .replace(/\s+/g, '')
      .replace(/[^A-Z0-9]/g, '');

    const candidates = new Set();
    if (base) candidates.add(base);

    // 針對前 4 個易混淆字元位置產生單字元與雙字元變體，最多收錄 8 組
    const chars = base.split('');
    for (let i = 0; i < chars.length && candidates.size < 8; i++) {
      const alts = OCR_CONFUSION_MAP[chars[i]];
      if (!alts) continue;
      for (const alt of alts) {
        if (candidates.size >= 8) break;
        const next = [...chars];
        next[i] = alt;
        candidates.add(next.join(''));
      }
    }

    const list = Array.from(candidates);
    this.renderCandidateList(list);
    this.renderBitTuner(this.currentCandidateCode || list[0] || '');
  }

  renderCandidateList(candidateArray) {
    const container = document.getElementById('repair-candidates-grid');
    if (!container) return;
    const esc = (s) => (window.app ? window.app.escapeHTML(s) : String(s || ''));

    if (!candidateArray || candidateArray.length === 0) {
      container.innerHTML = '<div class="empty-history">尚無候選組合</div>';
      return;
    }

    container.innerHTML = candidateArray.map((cand) => `
      <div class="candidate-card-pill ${cand === this.currentCandidateCode ? 'active' : ''}" data-candidate="${esc(cand)}">
        <span class="cand-text">${esc(cand)}</span>
        <span class="cand-badge">套用比對 ➔</span>
      </div>
    `).join('');

    container.querySelectorAll('.candidate-card-pill[data-candidate]').forEach(el => {
      el.addEventListener('click', () => this.selectCandidate(el.dataset.candidate));
    });

    if (!this.currentCandidateCode || !candidateArray.includes(this.currentCandidateCode)) {
      this.selectCandidate(candidateArray[0]);
    } else {
      const targetInput = document.getElementById('repair-final-code');
      if (targetInput && !targetInput.value) targetInput.value = this.currentCandidateCode;
    }
  }

  renderBitTuner(code) {
    const tunerContainer = document.getElementById('repair-bit-tuner');
    if (!tunerContainer) return;
    const esc = (s) => (window.app ? window.app.escapeHTML(s) : String(s || ''));

    const chars = String(code || '').padEnd(8, ' ').split('').slice(0, 8);
    const garbledChars = String(this.originalGarbled || '').padEnd(8, ' ').split('').slice(0, 8);

    tunerContainer.innerHTML = chars.map((ch, idx) => `
      <div class="bit-slot-card">
        <div class="bit-slot-idx">第 ${idx + 1} 碼</div>
        <div class="bit-slot-garbled">原: ${esc(garbledChars[idx].trim() || '-')}</div>
        <input type="text" class="bit-slot-input" maxlength="1" data-bit-idx="${idx}" value="${esc(ch.trim())}">
      </div>
    `).join('');

    tunerContainer.querySelectorAll('.bit-slot-input').forEach(inp => {
      inp.addEventListener('input', (ev) => this.handleBitChange(Number(inp.dataset.bitIdx), ev.target.value));
    });
  }

  handleBitChange(idx, val) {
    const clean = String(val || '').trim().toUpperCase().slice(0, 1);
    const chars = String(this.currentCandidateCode || '').padEnd(8, ' ').split('').slice(0, 8);
    chars[idx] = clean || ' ';
    this.currentCandidateCode = chars.join('').trim().toUpperCase();

    const targetInput = document.getElementById('repair-final-code');
    if (targetInput) targetInput.value = this.currentCandidateCode;

    this.updateComparatorView();
  }

  selectCandidate(code) {
    this.currentCandidateCode = String(code || '').toUpperCase();

    document.querySelectorAll('.candidate-card-pill').forEach(el => {
      const isMatch = el.querySelector('.cand-text')?.textContent === this.currentCandidateCode;
      el.classList.toggle('active', isMatch);
    });

    const targetInput = document.getElementById('repair-final-code');
    if (targetInput) targetInput.value = this.currentCandidateCode;

    this.renderBitTuner(this.currentCandidateCode);
    this.updateComparatorView();
  }

  setViewMode(mode) {
    this.viewMode = mode === 'split' ? 'split' : 'overlay';
    document.querySelectorAll('.btn-view-mode').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === this.viewMode);
    });
    this.updateComparatorView();
  }

  updateComparatorView() {
    const svgOverlay = document.getElementById('repair-overlay-svg');
    const svgSide = document.getElementById('repair-simulated-svg');
    const container = document.getElementById('repair-comparator-box');
    const splitBox = document.getElementById('repair-split-box') || document.querySelector('.repair-split-box');

    const codeToRender = String(this.currentCandidateCode || '').trim();

    if (svgOverlay) {
      if (codeToRender) {
        window.barcodePresenter.renderBarcode(svgOverlay, codeToRender, 'CODE128', 65);
        svgOverlay.style.opacity = this.overlayOpacity;
        svgOverlay.style.transform = `translate(${this.overlayOffsetX}px, ${this.overlayOffsetY}px) scale(${this.overlayScale})`;
      } else {
        svgOverlay.innerHTML = '';
        svgOverlay.style.display = 'none';
      }
    }

    if (svgSide) {
      if (codeToRender) {
        window.barcodePresenter.renderBarcode(svgSide, codeToRender, 'CODE128', 58);
      } else {
        svgSide.innerHTML = '';
        svgSide.style.display = 'none';
      }
    }

    if (container) {
      container.className = `repair-comparator-container mode-${this.viewMode}`;
    }
    if (splitBox) {
      splitBox.style.display = this.viewMode === 'split' ? 'block' : 'none';
    }
  }

  setOpacity(val) {
    this.overlayOpacity = Number(val) / 100;
    const label = document.getElementById('val-opacity');
    if (label) label.textContent = `${val}%`;
    this.updateComparatorView();
  }

  setScale(val) {
    this.overlayScale = Number(val) / 100;
    const label = document.getElementById('val-scale');
    if (label) label.textContent = `${val}%`;
    this.updateComparatorView();
  }

  setOffsetX(val) {
    this.overlayOffsetX = Number(val);
    const label = document.getElementById('val-offset-x');
    if (label) label.textContent = `${val}px`;
    this.updateComparatorView();
  }

  setOffsetY(val) {
    this.overlayOffsetY = Number(val);
    const label = document.getElementById('val-offset-y');
    if (label) label.textContent = `${val}px`;
    this.updateComparatorView();
  }

  fitFullWidth() {
    this.overlayScale = 2.0;
    this.overlayOffsetX = 0;
    this.overlayOffsetY = 0;

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    setVal('slider-scale', 200);
    setTxt('val-scale', '200%');
    setVal('slider-offset-x', 0);
    setTxt('val-offset-x', '0px');
    setVal('slider-offset-y', 0);
    setTxt('val-offset-y', '0px');

    this.updateComparatorView();
    window.app?.showToast('↔ 已一鍵拉滿條碼寬度！', 'info');
  }

  resetTransform() {
    this.overlayScale = 1.0;
    this.overlayOffsetX = 0;
    this.overlayOffsetY = 0;

    const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v; };
    const setTxt = (id, t) => { const el = document.getElementById(id); if (el) el.textContent = t; };
    setVal('slider-scale', 100);
    setTxt('val-scale', '100%');
    setVal('slider-offset-x', 0);
    setTxt('val-offset-x', '0px');
    setVal('slider-offset-y', 0);
    setTxt('val-offset-y', '0px');

    this.updateComparatorView();
  }

  async applyRepairResult() {
    const finalCode = (document.getElementById('repair-final-code')?.value || '').trim().replace(/\s+/g, '').toUpperCase();
    if (!finalCode) {
      window.app?.showToast('⚠️ 請先輸入或確認修復後的條碼', 'warning');
      return;
    }

    if (this.targetCardId) {
      const card = window.cardStorage.getCard(this.targetCardId);
      const brand = card ? window.cardStorage.getCardBrand(card) : null;
      const isDualTarget = Boolean((card && card.code2) || (brand && brand.mode === 'dual'));

      if (isDualTarget && !/^[A-Z0-9]{8}$/.test(finalCode)) {
        if (!confirm(`「${finalCode}」不是標準 8 碼英數字格式，確定要套用為檢核碼嗎？`)) {
          return;
        }
      }

      if (isDualTarget) {
        await window.cardStorage.updateCard(this.targetCardId, {
          code2: finalCode,
          hasDualBarcode: true,
          historyType: 'info',
          historyNote: `使用對比工具將檢核碼校正為: ${finalCode}`
        });
      } else {
        await window.cardStorage.updateCard(this.targetCardId, {
          code1: finalCode,
          code: finalCode,
          historyType: 'info',
          historyNote: `使用對比工具將主條碼校正為: ${finalCode}`
        });
      }
      window.app?.showToast(`✅ 卡片條碼已成功修復為：${finalCode}`, 'success');
    } else {
      const mainCode = prompt('請輸入此卡片的主卡號條碼：', '');
      if (!mainCode || !mainCode.trim()) return;

      await window.cardStorage.addCard({
        code1: mainCode.trim(),
        code2: finalCode,
        photoUrl: this.currentImageSrc || '',
        note: '經條碼對比修復工具還原入庫'
      });
      window.app?.showToast(`✅ 已建立修復卡片 (檢核碼: ${finalCode})`, 'success');
    }

    window.app?.refreshUI();
    this.closeModal();
  }
}

window.barcodeRepairTool = new BarcodeRepairTool();
