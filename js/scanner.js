/**
 * 7-11 商品卡皮夾 - 單引擎高解析掃描器與相簿批次辨識模組 (scanner.js - v7)
 *
 * 升級重點：
 * 1. 單引擎原則：支援原生 BarcodeDetector 時僅啟用原生引擎，不支援時才降級使用 html5-qrcode，絕不雙開耗電。
 * 2. 相機畫質最佳化：請求高解析度 (1920x1080) 與連續自動對焦 (focusMode: continuous)，支援手電筒，條碼過小時自動縮放 (zoom)。
 * 3. 雙段安全防誤配：
 *    - 同畫面同時讀到兩段時，須「連續 2 次結果完全一致」才自動入庫。
 *    - 分開掃描兩段仍可用，但不再靜默存檔，而是明確顯示配對由使用者確認；逾時會同時清空兩段緩衝，絕不將前卡檢核碼配給下一張。
 * 4. 相簿多圖批次匯入：獨立沙盒多輪影像增強 (亮區裁切、亮度拉伸、銳化去模糊、多角度旋轉、雙段分帶切片)，逐張列出成功／重複／失敗原因。
 */

const BARCODE_DETECTOR_FORMATS = ['code_128', 'code_39', 'ean_13', 'ean_8', 'qr_code', 'upc_a'];

function normalizeDetectedFormat(rawFormat) {
  const s = String(rawFormat || 'CODE128').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.includes('QR')) return 'QR_CODE';
  if (s.includes('CODE39')) return 'CODE39';
  if (s.includes('EAN13')) return 'EAN13';
  if (s.includes('EAN8')) return 'EAN8';
  if (s.includes('UPC')) return 'UPC';
  return 'CODE128';
}

class CardScanner {
  constructor() {
    this.html5QrCode = null;
    this.fileHtml5QrCode = null;
    this.nativeBarcodeDetector = null;
    this.activeEngine = null; // 'native' | 'html5qrcode' | null
    this.mediaStream = null;
    this.videoTrack = null;
    this.videoEl = null;
    this.isScanning = false;
    this.detectTimerId = null;
    this._sessionToken = 0;

    this.recentScans = new Map();
    this.currentBatchCards = [];
    this.selectedFaceValue = 100;
    this.presetType = 'money'; // 'money' | 'item'
    this.presetItemName = '商品兌換券';
    this.scanMode = 'dual'; // 'dual' | 'single'
    this.brandId = '711';
    this.cameras = [];
    this.isTorchOn = false;
    this.currentZoom = 1;
    this.lastZoomAdjustAt = 0;

    // 同框雙段連續確認狀態 (須連續 2 次完全一致才自動存入)
    this.sameFrameLastPair = '';
    this.sameFrameStreak = 0;
    this.sameFrameLastAt = 0;

    // 分開掃描緩衝與明確配對確認狀態
    this.collectedCode1 = null;
    this.collectedCode2 = null;
    this.collectedFormat = 'CODE128';
    this.awaitingPairConfirm = false;
    this.collectTimer = null;
    this.pairTimeoutMs = 8000;
    this.isCardProcessing = false;
    this._onScanCallback = null;

    // 條碼裡沒有面額：讀到新卡後才問；使用者勾「接下來都一樣」才沿用
    this.batchFace = null; // { value: number | 'item', itemName }
    this._faceResolver = null;
  }

  clearBatchFaceValue() {
    this.batchFace = null;
  }

  // 介面回答面額 (null = 不存這張)
  provideFaceValue(value, { remember = false, itemName = '' } = {}) {
    const resolver = this._faceResolver;
    this._faceResolver = null;
    if (value !== null && value !== undefined && remember) {
      this.batchFace = { value, itemName };
    }
    if (resolver) resolver(value === undefined ? null : value === null ? null : { value, itemName });
  }

  waitForFaceValue(info, onScanSuccess) {
    if (this.batchFace) return Promise.resolve({ ...this.batchFace });
    return new Promise((resolve) => {
      this._faceResolver = resolve;
      if (onScanSuccess) {
        onScanSuccess({ status: 'need_face_value', ...info, batchCount: this.currentBatchCards.length });
      } else {
        resolve(null);
      }
    });
  }

  // 讀到的條碼不符合目前通路、但剛好符合另一個有設定規則的通路 ➔ 自動切換 (含單雙段)
  maybeAutoSwitchBrand(rawValues, onScanSuccess) {
    if (typeof detectBrandForCode !== 'function') return false;
    const storage = window.cardStorage;
    const current = this.getBrand();
    const values = (rawValues || []).filter(Boolean);
    const fitsCurrent = values.some(v => {
      const code = storage.normalizeCode(current, v);
      return storage.matchesCode1(current, code) || (this.scanMode === 'dual' && storage.matchesCode2(current, code));
    });
    if (fitsCurrent || values.length === 0) return false;
    for (const v of values) {
      const brandId = detectBrandForCode(storage, v);
      if (brandId && brandId !== current.id) {
        const brand = this.setBrand(brandId);
        if (onScanSuccess) {
          onScanSuccess({
            status: 'brand_switched',
            brandId,
            batchCount: this.currentBatchCards.length,
            message: `🔀 自動切換為「${brand.label}」${brand.mode === 'dual' ? '雙段' : '單段'}`
          });
        }
        return true;
      }
    }
    return false;
  }

  initAudio() {
    if (typeof window === 'undefined') return;
    if (!this.audioCtx) {
      const AudioContext = window.AudioContext || window.webkitAudioContext;
      if (AudioContext) {
        this.audioCtx = new AudioContext();
      }
    }
    if (this.audioCtx && this.audioCtx.state === 'suspended') {
      this.audioCtx.resume().catch(() => {});
    }
  }

  playBeep(type = 'success') {
    if (window.cardStorage?.settings?.soundEnabled === false) return;
    try {
      this.initAudio();
      if (!this.audioCtx) return;

      const now = this.audioCtx.currentTime;
      const osc = this.audioCtx.createOscillator();
      const gain = this.audioCtx.createGain();
      osc.connect(gain);
      gain.connect(this.audioCtx.destination);

      if (type === 'step1') {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(1600, now);
        gain.gain.setValueAtTime(0.25, now);
        gain.gain.exponentialRampToValueAtTime(0.01, now + 0.1);
        osc.start(now);
        osc.stop(now + 0.1);
      } else if (type === 'duplicate') {
        osc.type = 'sawtooth';
        osc.frequency.setValueAtTime(700, now);
        gain.gain.setValueAtTime(0.2, now);
        gain.gain.exponentialRampToValueAtTime(0.01, now + 0.18);
        osc.start(now);
        osc.stop(now + 0.18);
      } else {
        osc.type = 'sine';
        osc.frequency.setValueAtTime(2000, now);
        osc.frequency.setValueAtTime(2600, now + 0.06);
        gain.gain.setValueAtTime(0.35, now);
        gain.gain.exponentialRampToValueAtTime(0.01, now + 0.18);
        osc.start(now);
        osc.stop(now + 0.18);
      }
    } catch (e) {}
  }

  triggerVibrate(type = 'success') {
    if (window.cardStorage?.settings?.vibrationEnabled === false) return;
    if (typeof navigator !== 'undefined' && 'vibrate' in navigator) {
      try {
        if (type === 'step1') navigator.vibrate(30);
        else if (type === 'duplicate') navigator.vibrate([80, 40, 80]);
        else navigator.vibrate([60, 40, 90]);
      } catch (e) {}
    }
  }

  setFaceValue(value) {
    this.presetType = 'money';
    const num = Number(value);
    this.selectedFaceValue = Number.isFinite(num) && num > 0 ? num : 100;
  }

  setPresetItem(itemName = '商品兌換券') {
    this.presetType = 'item';
    this.presetItemName = itemName;
    this.selectedFaceValue = 0;
  }

  setBrand(brandId) {
    const brand = window.cardStorage.getBrand(brandId);
    this.brandId = brand.id;
    this.setScanMode(brand.mode);
    return brand;
  }

  getBrand() {
    return window.cardStorage.getBrand(this.brandId);
  }

  setScanMode(mode) {
    this.scanMode = mode === 'single' ? 'single' : 'dual';
    this.resetBuffer();
  }

  resetBuffer() {
    this.collectedCode1 = null;
    this.collectedCode2 = null;
    this.collectedFormat = 'CODE128';
    this.awaitingPairConfirm = false;
    this.sameFrameLastPair = '';
    this.sameFrameStreak = 0;
    this.sameFrameLastAt = 0;
    this.isCardProcessing = false;
    if (this.collectTimer) {
      clearTimeout(this.collectTimer);
      this.collectTimer = null;
    }
  }

  isMainCardNumber(code) {
    const brand = this.getBrand();
    return window.cardStorage.matchesCode1(brand, window.cardStorage.normalizeCode(brand, code));
  }

  isVerificationCode(code) {
    const brand = this.getBrand();
    return window.cardStorage.matchesCode2(brand, window.cardStorage.normalizeCode(brand, code));
  }

  // 檢查瀏覽器是否原生支援 BarcodeDetector (含 code_128)
  async getNativeDetector() {
    if (this.nativeBarcodeDetector) return this.nativeBarcodeDetector;
    if (typeof window === 'undefined' || !('BarcodeDetector' in window)) return null;
    try {
      if (typeof window.BarcodeDetector.getSupportedFormats === 'function') {
        const supported = await window.BarcodeDetector.getSupportedFormats();
        const usable = BARCODE_DETECTOR_FORMATS.filter(f => supported.includes(f));
        if (!usable.includes('code_128')) return null;
        this.nativeBarcodeDetector = new window.BarcodeDetector({ formats: usable });
      } else {
        this.nativeBarcodeDetector = new window.BarcodeDetector({ formats: BARCODE_DETECTOR_FORMATS });
      }
      return this.nativeBarcodeDetector;
    } catch (e) {
      return null;
    }
  }

  // 啟動相機掃描 (單引擎：優先原生 BarcodeDetector，沒有才啟用 html5-qrcode)
  async start(readerElementId, onScanSuccess, onScanError) {
    this.initAudio();
    this.currentBatchCards = [];
    this.recentScans.clear();
    this.resetBuffer();
    this._onScanCallback = onScanSuccess;

    if (this.isScanning) {
      await this.stop();
    }

    const myToken = ++this._sessionToken;
    const detector = await this.getNativeDetector();
    if (myToken !== this._sessionToken) return false;

    if (detector && navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        await this._startNativeCamera(readerElementId, detector, onScanSuccess, myToken);
        return true;
      } catch (err) {
        console.warn('[Scanner] 原生相機啟動失敗，改用 html5-qrcode 備援:', err);
        this._cleanupNativeCamera();
        if (myToken !== this._sessionToken) return false;
      }
    }

    await this._startHtml5QrcodeCamera(readerElementId, onScanSuccess, onScanError, myToken);
    return true;
  }

  // 原生高解析度相機 + 連續對焦 + 自動縮放 + 節流 BarcodeDetector 單引擎
  async _startNativeCamera(readerElementId, detector, onScanSuccess, myToken) {
    const readerEl = document.getElementById(readerElementId);
    if (!readerEl) throw new Error('找不到相機容器');

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920, min: 640 },
          height: { ideal: 1080, min: 480 }
        },
        audio: false
      });
    } catch (e) {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
    }

    if (myToken !== this._sessionToken) {
      stream.getTracks().forEach(t => t.stop());
      return;
    }

    this.mediaStream = stream;
    this.videoTrack = stream.getVideoTracks()[0] || null;
    await this._applyCameraCapabilities(this.videoTrack);

    readerEl.innerHTML = '';
    const video = document.createElement('video');
    video.setAttribute('autoplay', '');
    video.setAttribute('playsinline', '');
    video.setAttribute('muted', '');
    video.muted = true;
    video.className = 'scanner-native-video';
    video.srcObject = stream;
    readerEl.appendChild(video);
    await video.play();

    if (myToken !== this._sessionToken) {
      this._cleanupNativeCamera();
      return;
    }

    this.videoEl = video;
    this.activeEngine = 'native';
    this.isScanning = true;

    const pollIntervalMs = 120;
    const poll = async () => {
      if (!this.isScanning || myToken !== this._sessionToken) return;
      if (video.readyState >= 2 && !this.isCardProcessing && !this.awaitingPairConfirm) {
        try {
          const detected = await detector.detect(video);
          if (detected && detected.length > 0) {
            this._maybeAutoZoom(detected, video);
            await this.handleSameFrameDetections(detected, onScanSuccess);
          }
        } catch (err) {}
      }
      if (this.isScanning && myToken === this._sessionToken) {
        this.detectTimerId = setTimeout(poll, pollIntervalMs);
      }
    };
    this.detectTimerId = setTimeout(poll, pollIntervalMs);
  }

  // html5-qrcode 備援單引擎 (僅在瀏覽器無 BarcodeDetector 時啟用)
  async _startHtml5QrcodeCamera(readerElementId, onScanSuccess, onScanError, myToken) {
    if (typeof Html5Qrcode === 'undefined') {
      throw new Error('條碼掃描元件尚未載入完成');
    }

    this.html5QrCode = new Html5Qrcode(readerElementId, {
      formatsToSupport: [
        Html5QrcodeSupportedFormats.CODE_128,
        Html5QrcodeSupportedFormats.CODE_39,
        Html5QrcodeSupportedFormats.EAN_13,
        Html5QrcodeSupportedFormats.EAN_8,
        Html5QrcodeSupportedFormats.QR_CODE,
        Html5QrcodeSupportedFormats.UPC_A
      ],
      experimentalFeatures: { useBarCodeDetectorIfSupported: false }
    });

    try {
      this.cameras = await Html5Qrcode.getCameras();
    } catch (e) {}
    if (myToken !== this._sessionToken) return;

    const qrboxFunction = (viewfinderWidth, viewfinderHeight) => {
      const width = Math.min(viewfinderWidth - 16, Math.max(Math.floor(viewfinderWidth * 0.88), 220));
      const height = Math.min(viewfinderHeight - 16, Math.max(Math.min(180, Math.floor(viewfinderHeight * 0.5)), 120));
      return { width, height };
    };

    const config = {
      fps: 15,
      qrbox: qrboxFunction,
      aspectRatio: 1.333333,
      videoConstraints: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1920, min: 640 },
        height: { ideal: 1080, min: 480 }
      }
    };

    const handleSuccess = async (decodedText, decodedResult) => {
      await this.handleIncomingBarcode(decodedText, decodedResult, onScanSuccess);
    };

    try {
      await this.html5QrCode.start({ facingMode: 'environment' }, config, handleSuccess, onScanError);
    } catch (err) {
      if (this.cameras && this.cameras.length > 0) {
        const fallbackId = this.cameras[this.cameras.length - 1].id;
        await this.html5QrCode.start(fallbackId, config, handleSuccess, onScanError);
      } else {
        throw err;
      }
    }

    if (myToken !== this._sessionToken) {
      try { await this.html5QrCode.stop(); } catch (e) {}
      return;
    }

    this.activeEngine = 'html5qrcode';
    this.isScanning = true;
    const video = document.querySelector('#scanner-reader video');
    const track = video && video.srcObject ? video.srcObject.getVideoTracks()[0] : null;
    if (track) {
      this.videoTrack = track;
      await this._applyCameraCapabilities(track);
    }
  }

  // 啟用連續自動對焦並讀取縮放能力
  async _applyCameraCapabilities(track) {
    if (!track || typeof track.getCapabilities !== 'function') return;
    try {
      const caps = track.getCapabilities();
      const advanced = [];
      if (Array.isArray(caps.focusMode) && caps.focusMode.includes('continuous')) {
        advanced.push({ focusMode: 'continuous' });
      }
      if (caps.zoom && typeof caps.zoom.min === 'number') {
        this.currentZoom = caps.zoom.min;
      }
      if (advanced.length > 0) {
        await track.applyConstraints({ advanced });
      }
    } catch (e) {}
  }

  // 偵測到條碼在畫面中佔比過小時自動放大 (支援 zoom 鏡頭才動作)
  _maybeAutoZoom(detections, video) {
    if (!this.videoTrack || typeof this.videoTrack.getCapabilities !== 'function' || !video || !video.videoWidth) return;
    const now = Date.now();
    if (now - this.lastZoomAdjustAt < 900) return;

    const widths = detections
      .map(d => (d && d.boundingBox ? d.boundingBox.width : 0))
      .filter(w => w > 0);
    if (widths.length === 0) return;

    const maxBarWidth = Math.max(...widths);
    const ratio = maxBarWidth / video.videoWidth;
    if (ratio >= 0.36) return;

    try {
      const caps = this.videoTrack.getCapabilities();
      if (!caps || !caps.zoom) return;
      const maxZ = Math.min(caps.zoom.max || 1, 3.5);
      const nextZ = Math.min(maxZ, Number((this.currentZoom * 1.35).toFixed(2)));
      if (nextZ > this.currentZoom + 0.05) {
        this.lastZoomAdjustAt = now;
        this.currentZoom = nextZ;
        this.videoTrack.applyConstraints({ advanced: [{ zoom: nextZ }] }).catch(() => {});
      }
    } catch (e) {}
  }

  // 處理原生 BarcodeDetector 同畫面回傳的所有條碼
  async handleSameFrameDetections(detectedBarcodes, onScanSuccess) {
    if (this.isCardProcessing || this.awaitingPairConfirm) return;
    if (!Array.isArray(detectedBarcodes) || detectedBarcodes.length === 0) return;

    this.maybeAutoSwitchBrand(detectedBarcodes.map(b => b && b.rawValue), onScanSuccess);
    const brand = this.getBrand();

    if (this.scanMode === 'single') {
      for (const b of detectedBarcodes) {
        const val = window.cardStorage.normalizeCode(brand, b.rawValue);
        if (this.isMainCardNumber(val)) {
          const fmt = normalizeDetectedFormat(b.format);
          await this.finalizeCard(val, '', onScanSuccess, fmt);
          return;
        }
      }
      return;
    }

    // 雙段模式：檢查同一畫面是否同時出現合法 code1 + code2
    let candidateCode1 = null;
    let candidateCode2 = null;
    let candidateFmt = 'CODE128';

    for (const b of detectedBarcodes) {
      const val = window.cardStorage.normalizeCode(brand, b.rawValue);
      if (!val) continue;
      if (!candidateCode1 && this.isMainCardNumber(val)) {
        candidateCode1 = val;
        candidateFmt = normalizeDetectedFormat(b.format);
      } else if (!candidateCode2 && this.isVerificationCode(val)) {
        candidateCode2 = val;
      }
    }

    if (candidateCode1 && candidateCode2) {
      // 同畫面雙段：必須「連續兩次結果完全相同」才自動存入
      const pairKey = `${candidateCode1}|${candidateCode2}`;
      const now = Date.now();
      if (this.sameFrameLastPair === pairKey && (now - this.sameFrameLastAt) < 2500) {
        this.sameFrameStreak += 1;
      } else {
        this.sameFrameLastPair = pairKey;
        this.sameFrameStreak = 1;
      }
      this.sameFrameLastAt = now;

      if (this.sameFrameStreak >= 2) {
        await this.finalizeCard(candidateCode1, candidateCode2, onScanSuccess, candidateFmt);
      } else if (onScanSuccess) {
        onScanSuccess({
          status: 'same_frame_verifying',
          code1: candidateCode1,
          code2: candidateCode2,
          batchCount: this.currentBatchCards.length,
          message: `🔍 同框捕捉到兩段條碼 (...${candidateCode1.slice(-4)} + ${candidateCode2})，再次核對中...`
        });
      }
      return;
    }

    // 若同畫面僅看到其中一段 ➔ 進入分開掃描緩衝 (配對後須由使用者明確確認)
    this.sameFrameLastPair = '';
    this.sameFrameStreak = 0;
    const single = candidateCode1 || candidateCode2;
    if (single) {
      await this.handleIncomingBarcode(single, { result: { format: { formatName: candidateFmt } } }, onScanSuccess);
    }
  }

  // 處理單一條碼訊號 (單段直接存；雙段分開掃則記錄緩衝並在配對齊全時要求使用者確認)
  async handleIncomingBarcode(rawCode, decodedResult, onScanSuccess) {
    if (this.isCardProcessing || this.awaitingPairConfirm) return;

    if (!this.collectedCode1 && !this.collectedCode2) {
      this.maybeAutoSwitchBrand([rawCode], onScanSuccess);
    }
    const brand = this.getBrand();
    const code = window.cardStorage.normalizeCode(brand, rawCode);
    if (!code) return;

    const detectedFmt = normalizeDetectedFormat(
      decodedResult && decodedResult.result && decodedResult.result.format
        ? decodedResult.result.format.formatName
        : 'CODE128'
    );

    if (this.scanMode === 'single') {
      if (!this.isMainCardNumber(code)) return;
      await this.finalizeCard(code, '', onScanSuccess, detectedFmt);
      return;
    }

    const isMainCard = this.isMainCardNumber(code);
    const isVerifyCode = this.isVerificationCode(code);

    if (isMainCard) {
      if (this.collectedCode1 !== code) {
        this.collectedCode1 = code;
        this.collectedFormat = detectedFmt;
        this.playBeep('step1');
        this.triggerVibrate('step1');
      }
    } else if (isVerifyCode) {
      if (this.collectedCode2 !== code) {
        this.collectedCode2 = code;
        this.playBeep('step1');
        this.triggerVibrate('step1');
      }
    } else {
      return;
    }

    // 重設逾時計時器：逾時後「同時清空 code1 與 code2」，絕不把前張卡檢核碼殘留給下一張！
    if (this.collectTimer) clearTimeout(this.collectTimer);
    this.collectTimer = setTimeout(() => {
      if (!this.isCardProcessing && !this.awaitingPairConfirm) {
        const hadAny = Boolean(this.collectedCode1 || this.collectedCode2);
        this.collectedCode1 = null;
        this.collectedCode2 = null;
        this.collectTimer = null;
        if (hadAny && onScanSuccess) {
          onScanSuccess({
            status: 'pair_expired',
            code1: null,
            code2: null,
            batchCount: this.currentBatchCards.length,
            message: '⏱️ 等待另一段條碼逾時，已清空緩衝請重新對準同一張卡'
          });
        }
      }
    }, this.pairTimeoutMs);

    // 兩段分開湊齊 ➔ 不靜默存檔，明確顯示配對並交由使用者確認
    if (this.collectedCode1 && this.collectedCode2) {
      if (this.collectTimer) {
        clearTimeout(this.collectTimer);
        this.collectTimer = null;
      }
      this.awaitingPairConfirm = true;
      if (onScanSuccess) {
        onScanSuccess({
          status: 'pair_confirm',
          code1: this.collectedCode1,
          code2: this.collectedCode2,
          format: this.collectedFormat,
          batchCount: this.currentBatchCards.length,
          message: `請確認分開掃到的配對：卡號 ...${this.collectedCode1.slice(-6)} ＋ 檢核碼 ${this.collectedCode2}`
        });
      }
      return;
    }

    // 目前只掃到一段
    if (onScanSuccess) {
      if (this.collectedCode1) {
        onScanSuccess({
          status: 'step1_done',
          code1: this.collectedCode1,
          code2: null,
          batchCount: this.currentBatchCards.length,
          message: `📍 已掃到卡號 (...${this.collectedCode1.slice(-6)})，請繼續掃檢核碼或點「略過第二段」`
        });
      } else if (this.collectedCode2) {
        onScanSuccess({
          status: 'step2_detected',
          code1: null,
          code2: this.collectedCode2,
          batchCount: this.currentBatchCards.length,
          message: `📍 已掃到檢核碼 (${this.collectedCode2})，請繼續掃同一張卡的主卡號`
        });
      }
    }
  }

  // 使用者明確確認分開掃描的配對
  async confirmPendingPair(onScanSuccess) {
    const cb = onScanSuccess || this._onScanCallback;
    if (!this.collectedCode1 || !this.collectedCode2) return;
    const c1 = this.collectedCode1;
    const c2 = this.collectedCode2;
    const fmt = this.collectedFormat;
    this.awaitingPairConfirm = false;
    await this.finalizeCard(c1, c2, cb, fmt);
  }

  // 使用者取消目前分開掃描緩衝
  cancelPendingPair(onScanSuccess) {
    const cb = onScanSuccess || this._onScanCallback;
    this.resetBuffer();
    if (cb) {
      cb({
        status: 'pair_cancelled',
        code1: null,
        code2: null,
        batchCount: this.currentBatchCards.length,
        message: '已清除配對緩衝，請對準卡片重新掃描'
      });
    }
  }

  // 略過第二段，以單段卡號直接存檔
  async skipSecondBarcode(onScanSuccess) {
    const cb = onScanSuccess || this._onScanCallback;
    if (this.collectedCode1) {
      const c1 = this.collectedCode1;
      const fmt = this.collectedFormat;
      this.awaitingPairConfirm = false;
      await this.finalizeCard(c1, '', cb, fmt);
    }
  }

  // 統一結算入庫單張卡片
  async finalizeCard(code1, code2, onScanSuccess, format = 'CODE128') {
    if (this.isCardProcessing) return;

    const primaryCode = code1 || code2;
    if (!primaryCode) return;

    const now = Date.now();
    const cooldownMs = (window.cardStorage?.settings?.duplicateCooldownSeconds || 2) * 1000;
    if (this.recentScans.has(primaryCode)) {
      const lastScanned = this.recentScans.get(primaryCode);
      if (now - lastScanned < cooldownMs) return;
    }
    this.recentScans.set(primaryCode, now);

    const existing = window.cardStorage.getCardByCode(primaryCode);
    if (existing) {
      this.playBeep('duplicate');
      this.triggerVibrate('duplicate');
      if (onScanSuccess) {
        const statusDesc = existing.cardType === 'item'
          ? (existing.isRedeemed ? '已使用' : '未兌換')
          : `餘額 $${existing.balance}`;
        onScanSuccess({
          status: 'duplicate',
          code: primaryCode,
          card: existing,
          batchCount: this.currentBatchCards.length,
          message: `⚠️ 卡片已存在（${statusDesc}）`
        });
      }
      this.resetBuffer();
      return;
    }

    this.isCardProcessing = true;
    if (this.collectTimer) {
      clearTimeout(this.collectTimer);
      this.collectTimer = null;
    }

    const snapshotPhoto = this.captureVideoSnapshot();
    this.playBeep('success');
    this.triggerVibrate('success');

    // 讀不到面額 ➔ 這時才問 (之前選「接下來都一樣」就直接用)
    const face = await this.waitForFaceValue({ code1: code1 || primaryCode, code2: code2 || '' }, onScanSuccess);
    if (!face) {
      // 不存這張：多給 3 秒冷卻，避免同一張卡還在鏡頭前立刻又問
      this.recentScans.set(primaryCode, Date.now() + 3000);
      this.resetBuffer();
      if (onScanSuccess) {
        onScanSuccess({ status: 'face_cancelled', code: primaryCode, batchCount: this.currentBatchCards.length });
      }
      return;
    }
    if (face.value === 'item') {
      this.setPresetItem(face.itemName || '商品兌換券');
    } else {
      this.setFaceValue(face.value);
    }

    try {
      const isItem = this.presetType === 'item';
      const newCard = await window.cardStorage.addCard({
        code: primaryCode,
        brand: this.brandId,
        code1: code1 || primaryCode,
        code2: code2 || '',
        format: normalizeDetectedFormat(format),
        photoUrl: snapshotPhoto,
        preferredView: 'barcode',
        cardType: this.presetType,
        itemName: isItem ? (this.presetItemName || '商品兌換券') : '',
        name: isItem ? (this.presetItemName || '商品兌換券') : undefined,
        faceValue: isItem ? 0 : this.selectedFaceValue,
        balance: isItem ? 0 : this.selectedFaceValue,
        note: isItem
          ? '連掃商品兌換券'
          : (code2 ? '雙段掃描入庫' : '單段掃描入庫')
      });

      this.currentBatchCards.push(newCard);

      if (onScanSuccess) {
        const parts = ['卡號'];
        if (newCard.code2) parts.push('檢核碼');
        if (newCard.photoUrl) parts.push('照片');
        onScanSuccess({
          status: 'success',
          card: newCard,
          code1: newCard.code1,
          code2: newCard.code2,
          batchCount: this.currentBatchCards.length,
          message: `🎉 已完成第 ${this.currentBatchCards.length} 張卡片（已存 ${parts.join('＋')}）`
        });
      }
    } catch (err) {
      console.error('[Scanner] 存入卡片失敗:', err);
    }

    setTimeout(() => {
      this.resetBuffer();
    }, 900);
  }

  captureVideoSnapshot() {
    try {
      const video = this.videoEl || document.querySelector('#scanner-reader video');
      if (!video || !video.videoWidth || !video.videoHeight) return '';

      const canvas = document.createElement('canvas');
      const scale = Math.min(1, 900 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const ctx = canvas.getContext('2d');
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      return canvas.toDataURL('image/jpeg', 0.8);
    } catch (e) {
      return '';
    }
  }

  _cleanupNativeCamera() {
    if (this.detectTimerId) {
      clearTimeout(this.detectTimerId);
      this.detectTimerId = null;
    }
    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach(t => { try { t.stop(); } catch (e) {} });
      this.mediaStream = null;
    }
    this.videoTrack = null;
    if (this.videoEl) {
      try { this.videoEl.srcObject = null; } catch (e) {}
      this.videoEl.remove();
      this.videoEl = null;
    }
  }

  async stop() {
    this._sessionToken++;
    this.isScanning = false;
    this.isTorchOn = false;
    this._cleanupNativeCamera();

    if (this.html5QrCode) {
      try {
        if (this.activeEngine === 'html5qrcode') {
          await this.html5QrCode.stop();
        }
      } catch (e) {}
      try { this.html5QrCode.clear(); } catch (e) {}
      this.html5QrCode = null;
    }
    this.activeEngine = null;
    this.resetBuffer();
  }

  async toggleTorch() {
    const track = this.videoTrack || (() => {
      const v = document.querySelector('#scanner-reader video');
      return v && v.srcObject ? v.srcObject.getVideoTracks()[0] : null;
    })();
    if (!track || !this.isScanning) return false;
    try {
      const caps = typeof track.getCapabilities === 'function' ? track.getCapabilities() : null;
      if (caps && !caps.torch) return false;
      this.isTorchOn = !this.isTorchOn;
      await track.applyConstraints({ advanced: [{ torch: this.isTorchOn }] });
      return this.isTorchOn;
    } catch (e) {
      this.isTorchOn = false;
      return false;
    }
  }

  // =========================================================================
  // 相簿多圖批次辨識 (獨立沙盒，不與運作中相機衝突，含多輪影像增強與旋轉/分帶切片)
  // =========================================================================

  _getFileScanner() {
    if (!this.fileHtml5QrCode && typeof Html5Qrcode !== 'undefined') {
      this.fileHtml5QrCode = new Html5Qrcode('scanner-hidden-sandbox', {
        formatsToSupport: [
          Html5QrcodeSupportedFormats.CODE_128,
          Html5QrcodeSupportedFormats.CODE_39,
          Html5QrcodeSupportedFormats.EAN_13,
          Html5QrcodeSupportedFormats.EAN_8,
          Html5QrcodeSupportedFormats.QR_CODE,
          Html5QrcodeSupportedFormats.UPC_A
        ],
        experimentalFeatures: { useBarCodeDetectorIfSupported: false }
      });
    }
    return this.fileHtml5QrCode;
  }

  async _loadImageFileToCanvas(file, maxDim = 1600) {
    const dataUrl = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('無法讀取圖片檔案'));
      reader.onload = (e) => resolve(e.target.result);
      reader.readAsDataURL(file);
    });
    const img = await new Promise((resolve, reject) => {
      const el = new Image();
      el.onerror = () => reject(new Error('圖片格式不支援或檔案損毀'));
      el.onload = () => resolve(el);
      el.src = dataUrl;
    });

    const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
    const w = Math.max(1, Math.round(img.width * scale));
    const h = Math.max(1, Math.round(img.height * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, w, h);

    // 同時建立壓縮存檔用縮圖 (寬度上限 900px)
    const photoScale = Math.min(1, 900 / img.width);
    const pCanvas = document.createElement('canvas');
    pCanvas.width = Math.max(1, Math.round(img.width * photoScale));
    pCanvas.height = Math.max(1, Math.round(img.height * photoScale));
    pCanvas.getContext('2d').drawImage(img, 0, 0, pCanvas.width, pCanvas.height);
    const photoUrl = pCanvas.toDataURL('image/jpeg', 0.8);

    return { canvas, photoUrl };
  }

  // 在單一 canvas 上執行解碼 (優先原生 BarcodeDetector，無則用獨立 Html5Qrcode scanFileV2(false))
  async _detectOnCanvas(canvas) {
    const detector = await this.getNativeDetector();
    if (detector) {
      try {
        const res = await detector.detect(canvas);
        if (res && res.length > 0) {
          return res.map(r => ({
            rawValue: String(r.rawValue || ''),
            format: normalizeDetectedFormat(r.format)
          }));
        }
      } catch (e) {}
    }

    const fileScanner = this._getFileScanner();
    if (!fileScanner) return [];

    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) return [];
    const pngFile = new File([blob], 'frame.png', { type: 'image/png' });
    try {
      const res = await fileScanner.scanFileV2(pngFile, false);
      if (res && res.decodedText) {
        return [{
          rawValue: String(res.decodedText),
          format: normalizeDetectedFormat(res.result && res.result.format ? res.result.format.formatName : 'CODE128')
        }];
      }
    } catch (e) {}
    return [];
  }

  // 以水平梯度密度偵測條碼所在區域 (不論深色桌面或淺灰背景都能精準框出小條碼並放大)
  _cropBarcodeByGradient(srcCanvas) {
    const w = srcCanvas.width;
    const h = srcCanvas.height;
    const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
    const d = ctx.getImageData(0, 0, w, h).data;

    // 轉成降採樣網格計算每個區塊的水平梯度強度 (條碼區有密集垂直條紋 -> 高水平梯度)
    const gridW = Math.min(120, Math.max(24, Math.floor(w / 10)));
    const gridH = Math.min(80, Math.max(16, Math.floor(h / 10)));
    const cellW = w / gridW;
    const cellH = h / gridH;
    const energy = new Float32Array(gridW * gridH);
    let maxE = 0;

    for (let gy = 0; gy < gridH; gy++) {
      const y = Math.min(h - 1, Math.floor((gy + 0.5) * cellH));
      const rowOff = y * w;
      for (let gx = 0; gx < gridW; gx++) {
        const xStart = Math.floor(gx * cellW);
        const xEnd = Math.min(w - 2, Math.floor((gx + 1) * cellW));
        let sum = 0;
        for (let x = xStart; x < xEnd; x++) {
          const i1 = (rowOff + x) * 4;
          const i2 = (rowOff + x + 1) * 4;
          const g1 = d[i1] * 0.299 + d[i1 + 1] * 0.587 + d[i1 + 2] * 0.114;
          const g2 = d[i2] * 0.299 + d[i2 + 1] * 0.587 + d[i2 + 2] * 0.114;
          sum += Math.abs(g2 - g1);
        }
        const avg = sum / Math.max(1, xEnd - xStart);
        energy[gy * gridW + gx] = avg;
        if (avg > maxE) maxE = avg;
      }
    }

    if (maxE < 4) return null;
    const thresh = maxE * 0.28;
    let minGx = gridW, maxGx = 0, minGy = gridH, maxGy = 0, hits = 0;
    for (let gy = 0; gy < gridH; gy++) {
      for (let gx = 0; gx < gridW; gx++) {
        if (energy[gy * gridW + gx] >= thresh) {
          if (gx < minGx) minGx = gx;
          if (gx > maxGx) maxGx = gx;
          if (gy < minGy) minGy = gy;
          if (gy > maxGy) maxGy = gy;
          hits++;
        }
      }
    }

    if (hits < 4) return null;
    const padX = Math.max(20, Math.round((maxGx - minGx + 1) * cellW * 0.14));
    const padY = Math.max(20, Math.round((maxGy - minGy + 1) * cellH * 0.2));
    const x0 = Math.max(0, Math.floor(minGx * cellW) - padX);
    const y0 = Math.max(0, Math.floor(minGy * cellH) - padY);
    const x1 = Math.min(w, Math.ceil((maxGx + 1) * cellW) + padX);
    const y1 = Math.min(h, Math.ceil((maxGy + 1) * cellH) + padY);
    const cw = x1 - x0;
    const ch = y1 - y0;
    if (cw < 30 || ch < 16) return null;

    // 僅回傳無額外白邊的裁切圖 (避免白邊干擾後續亮度拉伸分位數)
    const out = document.createElement('canvas');
    out.width = cw;
    out.height = ch;
    out.getContext('2d', { willReadFrequently: true }).drawImage(srcCanvas, x0, y0, cw, ch, 0, 0, cw, ch);
    return out;
  }

  // 對比亮度自動拉伸 + 選擇性 1D 銳化與二值化，最後才補上標準純白 Quiet Zone 留白
  _enhanceCanvas(srcCanvas, { scale = 1, sharpen = false, binarize = false, pad = 28, centerHist = false } = {}) {
    const rw = Math.max(1, Math.round(srcCanvas.width * scale));
    const rh = Math.max(1, Math.round(srcCanvas.height * scale));
    const work = document.createElement('canvas');
    work.width = rw;
    work.height = rh;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(srcCanvas, 0, 0, rw, rh);

    const imgData = ctx.getImageData(0, 0, rw, rh);
    const d = imgData.data;

    // 計算灰階直方圖：若指定 centerHist，僅以畫面中央 60% 區域計算 2%~98% 分位數，避免外圍過亮/過暗背景干擾低亮度卡片拉伸
    const hist = new Uint32Array(256);
    const totalPx = rw * rh;
    const gray = new Uint8Array(totalPx);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      gray[p] = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
    }
    const hx0 = centerHist ? Math.floor(rw * 0.2) : 0;
    const hx1 = centerHist ? Math.ceil(rw * 0.8) : rw;
    const hy0 = centerHist ? Math.floor(rh * 0.18) : 0;
    const hy1 = centerHist ? Math.ceil(rh * 0.82) : rh;
    let histCount = 0;
    for (let y = hy0; y < hy1; y++) {
      const row = y * rw;
      for (let x = hx0; x < hx1; x++) {
        hist[gray[row + x]]++;
        histCount++;
      }
    }
    let lo = 0, hi = 255, acc = 0;
    const loCut = histCount * 0.02;
    const hiCut = histCount * 0.98;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= loCut) { lo = v; break; }
    }
    acc = 0;
    for (let v = 255; v >= 0; v--) {
      acc += hist[v];
      if (acc >= histCount - hiCut) { hi = v; break; }
    }
    const span = Math.max(1, hi - lo);
    for (let p = 0; p < totalPx; p++) {
      gray[p] = Math.max(0, Math.min(255, Math.round(((gray[p] - lo) * 255) / span)));
    }

    // 1D 條碼專用銳化 (先沿垂直 3 列平均去雜訊，再以水平 [-1.5, 4, -1.5] 還原模糊條紋邊緣)
    let finalGray = gray;
    if (sharpen) {
      const outG = new Uint8Array(totalPx);
      for (let y = 0; y < rh; y++) {
        const yUp = Math.max(0, y - 1) * rw;
        const row = y * rw;
        const yDn = Math.min(rh - 1, y + 1) * rw;
        outG[row] = gray[row];
        outG[row + rw - 1] = gray[row + rw - 1];
        for (let x = 1; x < rw - 1; x++) {
          const c = (gray[yUp + x] + gray[row + x] * 2 + gray[yDn + x]) * 0.25;
          const l = (gray[yUp + x - 1] + gray[row + x - 1] * 2 + gray[yDn + x - 1]) * 0.25;
          const r = (gray[yUp + x + 1] + gray[row + x + 1] * 2 + gray[yDn + x + 1]) * 0.25;
          const v = c * 4.0 - l * 1.5 - r * 1.5;
          outG[row + x] = Math.max(0, Math.min(255, Math.round(v)));
        }
      }
      finalGray = outG;
    }

    if (binarize) {
      // Otsu 自動門檻二值化
      const h2 = new Uint32Array(256);
      for (let p = 0; p < totalPx; p++) h2[finalGray[p]]++;
      let sum = 0;
      for (let i = 0; i < 256; i++) sum += i * h2[i];
      let sumB = 0, wB = 0, maxVar = -1, thresh = 128;
      for (let t = 0; t < 256; t++) {
        wB += h2[t];
        if (wB === 0) continue;
        const wF = totalPx - wB;
        if (wF === 0) break;
        sumB += t * h2[t];
        const mB = sumB / wB;
        const mF = (sum - sumB) / wF;
        const vBetween = wB * wF * (mB - mF) * (mB - mF);
        if (vBetween > maxVar) { maxVar = vBetween; thresh = t; }
      }
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const v = finalGray[p] > thresh ? 255 : 0;
        d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
      }
    } else {
      for (let i = 0, p = 0; i < d.length; i += 4, p++) {
        const v = finalGray[p];
        d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
      }
    }

    ctx.putImageData(imgData, 0, 0);

    if (pad <= 0) return work;
    const padded = document.createElement('canvas');
    padded.width = rw + pad * 2;
    padded.height = rh + pad * 2;
    const pctx = padded.getContext('2d', { willReadFrequently: true });
    pctx.fillStyle = '#ffffff';
    pctx.fillRect(0, 0, padded.width, padded.height);
    pctx.drawImage(work, pad, pad);
    return padded;
  }

  // 局部水平滑動視窗自適應二值化 (不受周圍過亮白邊或陰影影響，專治低亮度/反光/局部暗區與模糊)
  _adaptiveLocalBinarize(srcCanvas, { scale = 1, radius = 16, sharpen = true, pad = 28 } = {}) {
    const rw = Math.max(1, Math.round(srcCanvas.width * scale));
    const rh = Math.max(1, Math.round(srcCanvas.height * scale));
    const work = document.createElement('canvas');
    work.width = rw;
    work.height = rh;
    const ctx = work.getContext('2d', { willReadFrequently: true });
    ctx.imageSmoothingEnabled = true;
    ctx.drawImage(srcCanvas, 0, 0, rw, rh);

    const imgData = ctx.getImageData(0, 0, rw, rh);
    const d = imgData.data;
    const totalPx = rw * rh;
    let gray = new Float32Array(totalPx);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) {
      gray[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    }

    if (sharpen) {
      const sharp = new Float32Array(totalPx);
      for (let y = 0; y < rh; y++) {
        const row = y * rw;
        sharp[row] = gray[row];
        sharp[row + rw - 1] = gray[row + rw - 1];
        for (let x = 1; x < rw - 1; x++) {
          sharp[row + x] = Math.max(0, Math.min(255, gray[row + x] * 3.0 - gray[row + x - 1] - gray[row + x + 1]));
        }
      }
      gray = sharp;
    }

    // 每列以水平前綴和做局部平均，並以區域 min/max 對比濾除平滑背景
    const prefix = new Float64Array(rw + 1);
    for (let y = 0; y < rh; y++) {
      const row = y * rw;
      prefix[0] = 0;
      for (let x = 0; x < rw; x++) prefix[x + 1] = prefix[x] + gray[row + x];
      for (let x = 0; x < rw; x++) {
        const x0 = Math.max(0, x - radius);
        const x1 = Math.min(rw - 1, x + radius);
        const mean = (prefix[x1 + 1] - prefix[x0]) / (x1 - x0 + 1);
        const v = gray[row + x] < mean - 2.5 ? 0 : 255;
        const idx = (row + x) * 4;
        d[idx] = v; d[idx + 1] = v; d[idx + 2] = v; d[idx + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);

    const padded = document.createElement('canvas');
    padded.width = rw + pad * 2;
    padded.height = rh + pad * 2;
    const pctx = padded.getContext('2d', { willReadFrequently: true });
    pctx.fillStyle = '#ffffff';
    pctx.fillRect(0, 0, padded.width, padded.height);
    pctx.drawImage(work, pad, pad);
    return padded;
  }

  _rotateCanvas(srcCanvas, angleDeg) {
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.abs(Math.cos(rad));
    const sin = Math.abs(Math.sin(rad));
    const w = Math.ceil(srcCanvas.width * cos + srcCanvas.height * sin);
    const h = Math.ceil(srcCanvas.width * sin + srcCanvas.height * cos);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);
    ctx.translate(w / 2, h / 2);
    ctx.rotate(rad);
    ctx.drawImage(srcCanvas, -srcCanvas.width / 2, -srcCanvas.height / 2);
    return canvas;
  }

  _sliceHorizontalBand(srcCanvas, yStartRatio, yEndRatio) {
    const w = srcCanvas.width;
    const y0 = Math.floor(srcCanvas.height * yStartRatio);
    const y1 = Math.ceil(srcCanvas.height * yEndRatio);
    const sh = Math.max(10, y1 - y0);
    const pad = 28;
    const out = document.createElement('canvas');
    out.width = w + pad * 2;
    out.height = sh + pad * 2;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, out.width, out.height);
    ctx.drawImage(srcCanvas, 0, y0, w, sh, pad, pad, w, sh);
    return out;
  }

  // 對單張相簿照片執行多輪漸進辨識 (同時支援單段、同框雙段、縮小、模糊、傾斜與低亮度)
  async decodeImageFile(file) {
    const brand = this.getBrand();
    const isDual = this.scanMode === 'dual';
    const { canvas: baseCanvas, photoUrl } = await this._loadImageFileToCanvas(file);

    let code1 = '';
    let code2 = '';
    let format = 'CODE128';
    const rawAny = [];

    const absorb = (detections) => {
      for (const det of detections) {
        const norm = window.cardStorage.normalizeCode(brand, det.rawValue);
        if (!norm) continue;
        rawAny.push(norm);
        if (!code1 && this.isMainCardNumber(norm)) {
          code1 = norm;
          format = det.format || 'CODE128';
        } else if (isDual && !code2 && this.isVerificationCode(norm)) {
          code2 = norm;
        }
      }
    };

    const isDone = () => (isDual ? Boolean(code1 && code2) : Boolean(code1));

    const tryCanvasAndBands = async (workCanvas, sliceDual = isDual) => {
      absorb(await this._detectOnCanvas(workCanvas));
      if (isDone()) return;
      if (sliceDual) {
        for (const [a, b] of [[0, 0.56], [0.44, 1.0], [0, 0.46], [0.54, 1.0]]) {
          if (isDone()) return;
          const band = this._sliceHorizontalBand(workCanvas, a, b);
          absorb(await this._detectOnCanvas(band));
        }
      }
    };

    // Pass 1: 原圖快速路徑
    await tryCanvasAndBands(baseCanvas, false);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    // Pass 2: 水平梯度自動裁切條碼區 + 中央加權對比拉伸 (解決暗桌面背景、小條碼與局部低亮度)
    const roiCanvas = this._cropBarcodeByGradient(baseCanvas) || baseCanvas;
    const targetScale = roiCanvas.width < 720 ? Math.min(2.8, 860 / roiCanvas.width) : 1;
    const enhanced = this._enhanceCanvas(roiCanvas, { scale: targetScale, sharpen: false, binarize: false, centerHist: true });
    await tryCanvasAndBands(enhanced, isDual);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    // Pass 3: 1D 條碼銳化 + Otsu 二值化 (原尺度與放大尺度各試一次，解決輕度與中度模糊)
    const sharpOrig = this._enhanceCanvas(roiCanvas, { scale: 1, sharpen: true, binarize: true, centerHist: true });
    await tryCanvasAndBands(sharpOrig, isDual);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    const sharpGray = this._enhanceCanvas(roiCanvas, { scale: targetScale, sharpen: true, binarize: false, centerHist: true });
    await tryCanvasAndBands(sharpGray, isDual);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    const sharpBin = this._enhanceCanvas(roiCanvas, { scale: targetScale, sharpen: true, binarize: true, centerHist: true });
    await tryCanvasAndBands(sharpBin, isDual);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    // Pass 4: 局部自適應二值化 (針對不均勻打光或極小條碼 2x 放大)
    const upScale = Math.min(2.6, 1600 / Math.max(roiCanvas.width, roiCanvas.height));
    const localBin = this._adaptiveLocalBinarize(roiCanvas, { scale: Math.max(targetScale, upScale), radius: 22, sharpen: true });
    await tryCanvasAndBands(localBin, isDual);
    if (isDone()) return { code1, code2, format, photoUrl, error: '' };

    // Pass 5: 多角度旋轉校正 (解決傾斜拍攝 -18° ~ +18°)
    const enhancedRaw = this._enhanceCanvas(roiCanvas, { scale: targetScale, sharpen: false, binarize: false, pad: 0, centerHist: true });
    for (const deg of [18, -18, 12, -12, 6, -6]) {
      if (isDone()) break;
      const rot = this._rotateCanvas(enhancedRaw, deg);
      await tryCanvasAndBands(rot, isDual);
    }

    if (code1 || code2) {
      return { code1, code2, format, photoUrl, error: '' };
    }

    const reason = rawAny.length > 0
      ? `偵測到條碼 (${rawAny[0].slice(0, 16)})，但不符合「${brand.label}」格式規則`
      : '圖片中未辨識到有效條碼（可能過模糊、反光或裁切不完整）';
    return { code1: '', code2: '', format: 'CODE128', photoUrl, error: reason };
  }

  // 相簿批次辨識多張照片：逐張回傳結構化結果 (ok / partial / duplicate / failed)
  async scanImageFiles(files, onProgress = null) {
    const list = Array.from(files || []);
    const results = [];
    const seenInBatch = new Set();
    const isDual = this.scanMode === 'dual';

    for (let i = 0; i < list.length; i++) {
      const file = list[i];
      if (onProgress) onProgress({ index: i + 1, total: list.length, fileName: file.name });

      try {
        const decoded = await this.decodeImageFile(file);
        const primary = decoded.code1 || '';

        if (!primary) {
          results.push({
            fileName: file.name,
            status: 'failed',
            selected: false,
            code1: '',
            code2: decoded.code2 || '',
            format: decoded.format || 'CODE128',
            photoUrl: decoded.photoUrl || '',
            reason: decoded.error || (decoded.code2 ? `僅讀到檢核碼 (${decoded.code2})，缺少主卡號` : '未辨識到條碼')
          });
          continue;
        }

        const existing = window.cardStorage.getCardByCode(primary);
        if (existing) {
          const desc = existing.cardType === 'item'
            ? (existing.isRedeemed ? '已使用' : '未兌換')
            : `餘額 $${existing.balance}`;
          results.push({
            fileName: file.name,
            status: 'duplicate',
            selected: false,
            code1: primary,
            code2: decoded.code2 || '',
            format: decoded.format || 'CODE128',
            photoUrl: decoded.photoUrl || '',
            existingCard: existing,
            reason: `卡片已存在（${existing.name}，${desc}）`
          });
          continue;
        }

        if (seenInBatch.has(primary)) {
          results.push({
            fileName: file.name,
            status: 'duplicate',
            selected: false,
            code1: primary,
            code2: decoded.code2 || '',
            format: decoded.format || 'CODE128',
            photoUrl: decoded.photoUrl || '',
            reason: '與本次選取的另一張照片條碼重複'
          });
          continue;
        }
        seenInBatch.add(primary);

        const isPartial = isDual && !decoded.code2;
        results.push({
          fileName: file.name,
          status: isPartial ? 'partial' : 'ok',
          selected: true,
          code1: primary,
          code2: decoded.code2 || '',
          format: decoded.format || 'CODE128',
          photoUrl: decoded.photoUrl || '',
          reason: isPartial ? '僅讀到第一段主卡號（無第二段檢核碼，可先存入再修復或補填）' : ''
        });
      } catch (err) {
        results.push({
          fileName: file.name,
          status: 'failed',
          selected: false,
          code1: '',
          code2: '',
          format: 'CODE128',
          photoUrl: '',
          reason: err.message || '圖片處理失敗'
        });
      }
    }

    return results;
  }

  // 一次存入使用者勾選的相簿辨識結果
  async commitAlbumImportResults(selectedItems) {
    const saved = [];
    const skipped = [];
    const isItem = this.presetType === 'item';

    for (const item of (selectedItems || [])) {
      if (!item || !item.code1) continue;
      if (window.cardStorage.getCardByCode(item.code1)) {
        skipped.push(item);
        continue;
      }
      const card = await window.cardStorage.addCard({
        code: item.code1,
        brand: this.brandId,
        code1: item.code1,
        code2: item.code2 || '',
        format: item.format || 'CODE128',
        photoUrl: item.photoUrl || '',
        preferredView: 'barcode',
        cardType: this.presetType,
        itemName: isItem ? (this.presetItemName || '商品兌換券') : '',
        name: isItem ? (this.presetItemName || '商品兌換券') : undefined,
        faceValue: isItem ? 0 : this.selectedFaceValue,
        balance: isItem ? 0 : this.selectedFaceValue,
        note: `相簿匯入 (${item.fileName || '圖片'})`
      });
      saved.push(card);
    }

    return { saved, skipped };
  }

  // 保留單檔呼叫相容性
  async scanImageFile(file, onScanSuccess) {
    if (!file) return;
    const [res] = await this.scanImageFiles([file]);
    if (!res || res.status === 'failed') {
      throw new Error((res && res.reason) || '圖片中未辨識到有效的條碼');
    }
    if (res.status === 'duplicate') {
      if (onScanSuccess) {
        onScanSuccess({ status: 'duplicate', code: res.code1, card: res.existingCard, message: '⚠️ ' + res.reason });
      }
      return res.code1;
    }
    await this.finalizeCard(res.code1, res.code2, onScanSuccess, res.format);
    return res.code1;
  }
}

window.cardScanner = new CardScanner();
