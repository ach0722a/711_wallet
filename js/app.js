/**
 * 7-11 商品卡皮夾 - 主控制器與 UI 互動邏輯 (app.js)
 * 
 * 升級亮點：
 * 1. 支援「雙段條碼模式」與「單段條碼模式」一鍵切換。
 * 2. 掃描中步驟導引（錄完卡號提示掃檢核碼，並支援手動略過第二段）。
 * 3. 卡片清單與手動輸入均支援雙段條碼標註。
 */

const RELOAD_VIEW_KEY = '711_reload_view';

// 新版接管後的重新載入：不忙就馬上載入；忙的話每秒再看一次，切到背景時一定載入 (只載入一次)
function createDeferredReloader({ isBusy, reload, doc = document, intervalMs = 1000 }) {
  let pending = false;
  let done = false;
  let timer = null;
  const attempt = (force) => {
    if (!pending || done) return;
    if (!force && isBusy()) return;
    done = true;
    if (timer) clearInterval(timer);
    reload();
  };
  doc.addEventListener('visibilitychange', () => {
    if (doc.visibilityState === 'hidden') attempt(true);
  });
  return {
    request() {
      if (pending) return;
      pending = true;
      attempt(false);
      if (!done) timer = setInterval(() => attempt(false), intervalMs);
    }
  };
}

class AppController {
  constructor() {
    this.currentFilter = 'all';
    this.currentBrand = 'all';
    this.currentSort = 'newest';
    this.searchQuery = '';
    this.isAppReady = false;
  }

  async init() {
    await window.cardStorage.init();
    this.applyTheme(window.cardStorage.settings.theme || 'dark');
    if (window.matchMedia) {
      window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
        if ((window.cardStorage.settings.theme || 'dark') === 'system') {
          this.applyTheme('system');
        }
      });
    }
    window.cardStorage.onExternalSync = () => {
      this.applyTheme(window.cardStorage.settings.theme || 'dark');
      this.refreshUI();
    };
    window.cardStorage.onStorageWarning = (msg) => this.showToast('⚠️ ' + msg, 'warning');
    this.bindEvents();
    window.settingsPanel.bindEvents();
    if (window.walletView) window.walletView.init();
    this.showWalletView();
    this.refreshUI();
    this.isAppReady = true;
    // 套用更新而重新載入前在「全部卡片」的話，回到原本的畫面
    try {
      if (sessionStorage.getItem(RELOAD_VIEW_KEY) === 'list') {
        sessionStorage.removeItem(RELOAD_VIEW_KEY);
        this.showListView();
      }
    } catch (e) {}

    // 有設定 Firebase 才會連線，不擋住畫面
    window.cloudSync.init();

    if ('serviceWorker' in navigator) {
      const hadController = Boolean(navigator.serviceWorker.controller);
      navigator.serviceWorker.register('./sw.js')
        .then((reg) => {
          console.log('[PWA] Service Worker 註冊成功');
          reg.update();
        })
        .catch(err => console.warn('[PWA] Service Worker 註冊失敗:', err));

      // 僅在原本已有舊版 SW 接管時才重新載入套用更新，避免首次安裝誤報。
      // 新版 SW 已經接管並快取好新檔案 (離線也能開)；只是正在出示條碼時先不載入，免得結帳中條碼閃掉，
      // 等切到背景、或離開條碼畫面且沒開任何視窗時才載入
      const reloader = createDeferredReloader({
        isBusy: () => this.isPresentingForReload(),
        reload: () => {
          const list = document.getElementById('list-view');
          try { if (list && !list.hidden) sessionStorage.setItem(RELOAD_VIEW_KEY, 'list'); } catch (e) {}
          window.location.reload();
        }
      });
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (hadController) reloader.request();
      });
    }
  }

  bindEvents() {
    this.bindMenuEvents();

    // 篩選標籤
    document.querySelectorAll('.filter-tab').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.filter-tab').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        this.currentFilter = btn.dataset.filter;
        this.renderCardList();
      });
    });

    // 通路分流 (標籤是動態渲染的，用事件委派)
    const brandTabs = document.getElementById('brand-tabs');
    if (brandTabs) {
      brandTabs.addEventListener('click', (e) => {
        const btn = e.target.closest('.brand-tab');
        if (!btn) return;
        this.currentBrand = btn.dataset.brand;
        this.renderBrandTabs();
        this.renderCardList();
      });
    }

    // 掃描通路切換
    const scannerBrandSelect = document.getElementById('scanner-brand-select');
    if (scannerBrandSelect) {
      scannerBrandSelect.addEventListener('change', (e) => this.applyScannerBrand(e.target.value));
    }

    // 設定彈窗
    const settingsBtn = document.getElementById('btn-open-settings');
    if (settingsBtn) {
      settingsBtn.addEventListener('click', () => window.settingsPanel.open());
    }

    // 排序
    const sortSelect = document.getElementById('sort-select');
    if (sortSelect) {
      sortSelect.addEventListener('change', (e) => {
        this.currentSort = e.target.value;
        this.renderCardList();
      });
    }

    // 搜尋
    const searchInput = document.getElementById('search-input');
    if (searchInput) {
      searchInput.addEventListener('input', (e) => {
        this.searchQuery = e.target.value.trim().toLowerCase();
        this.renderCardList();
      });
    }

    // 開啟掃描器
    const startScanBtn = document.getElementById('btn-start-scan');
    if (startScanBtn) {
      startScanBtn.addEventListener('click', () => this.openScannerModal());
    }

    // 關閉掃描器
    const closeScanBtn = document.getElementById('btn-close-scanner');
    if (closeScanBtn) {
      closeScanBtn.addEventListener('click', () => this.closeScannerModal());
    }

    // 模式切換：雙段條碼 vs 單段條碼
    document.querySelectorAll('.mode-toggle-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.mode-toggle-btn').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        const mode = btn.dataset.mode;
        window.cardScanner.setScanMode(mode);
        const progress = document.getElementById('scanner-step-progress');
        if (progress) progress.style.display = mode === 'dual' ? '' : 'none';
        this.updateScannerStepHint(mode === 'dual' ? '請對準第 1 段「卡號條碼」' : '對準條碼即可自動存入');
        this.syncScannerBrandUI();
      });
    });

    // 略過第二段條碼按鈕
    const btnSkipStep2 = document.getElementById('btn-skip-step2');
    if (btnSkipStep2) {
      btnSkipStep2.addEventListener('click', () => {
        window.cardScanner.skipSecondBarcode((res) => this.handleScanResult(res));
      });
    }

    // 重設分開掃描緩衝按鈕
    const btnResetScanPair = document.getElementById('btn-reset-scan-pair');
    if (btnResetScanPair) {
      btnResetScanPair.addEventListener('click', () => {
        window.cardScanner.cancelPendingPair((res) => this.handleScanResult(res));
      });
    }

    // 分開掃描明確配對確認／取消按鈕
    const btnConfirmScanPair = document.getElementById('btn-confirm-scan-pair');
    if (btnConfirmScanPair) {
      btnConfirmScanPair.addEventListener('click', () => {
        window.cardScanner.confirmPendingPair((res) => this.handleScanResult(res));
      });
    }
    const btnCancelScanPair = document.getElementById('btn-cancel-scan-pair');
    if (btnCancelScanPair) {
      btnCancelScanPair.addEventListener('click', () => {
        window.cardScanner.cancelPendingPair((res) => this.handleScanResult(res));
      });
    }

    // 相簿批次辨識結果彈窗按鈕
    const albumModal = document.getElementById('album-import-modal');
    if (albumModal) {
      albumModal.addEventListener('click', (e) => {
        if (e.target === albumModal) this.closeAlbumImportModal();
      });
    }
    const btnCloseAlbum = document.getElementById('btn-close-album-import');
    if (btnCloseAlbum) btnCloseAlbum.addEventListener('click', () => this.closeAlbumImportModal());
    const btnCancelAlbum = document.getElementById('btn-cancel-album-import');
    if (btnCancelAlbum) btnCancelAlbum.addEventListener('click', () => this.closeAlbumImportModal());
    const btnCommitAlbum = document.getElementById('btn-commit-album-import');
    if (btnCommitAlbum) btnCommitAlbum.addEventListener('click', () => this.commitAlbumImport());

    // 讀到新卡後問面額：自訂金額與不存這張
    const faceCustomBtn = document.getElementById('btn-face-ask-custom');
    if (faceCustomBtn) {
      faceCustomBtn.addEventListener('click', () => {
        const input = document.getElementById('face-ask-custom');
        const val = input ? Number(String(input.value).trim()) : NaN;
        if (!Number.isFinite(val) || val <= 0) {
          this.showToast('⚠️ 請輸入大於 0 的面額', 'warning');
          return;
        }
        this.resolveFaceAsk(val);
      });
    }
    const faceCancelBtn = document.getElementById('btn-face-ask-cancel');
    if (faceCancelBtn) {
      faceCancelBtn.addEventListener('click', () => {
        this.hideFaceAsk();
        window.cardScanner.provideFaceValue(null);
      });
    }

    // 手電筒補光
    const torchBtn = document.getElementById('btn-torch');
    if (torchBtn) {
      torchBtn.addEventListener('click', async () => {
        const isOn = await window.cardScanner.toggleTorch();
        torchBtn.classList.toggle('active', isOn);
        this.showToast(isOn ? '💡 補光燈已開啟' : '💡 補光燈已關閉', 'info');
      });
    }

    // 上傳圖片辨識 (支援從相簿一次選取多張照片逐張辨識並列出結果清單)
    const photoUploadInput = document.getElementById('input-photo-upload');
    if (photoUploadInput) {
      photoUploadInput.addEventListener('change', async (e) => {
        const files = Array.from(e.target.files || []);
        photoUploadInput.value = '';
        if (files.length === 0) return;
        await this.handleAlbumMultiUpload(files);
      });
    }

    // 手動輸入卡號
    const manualAddBtn = document.getElementById('btn-manual-add');
    if (manualAddBtn) {
      manualAddBtn.addEventListener('click', () => this.openManualAddModal());
    }

    // 條碼修復工作室按鈕
    const repairBtn = document.getElementById('btn-open-repair');
    if (repairBtn) {
      repairBtn.addEventListener('click', () => window.barcodeRepairTool.openModal());
    }

    // 從卡片詳情開啟編輯表單
    const editCurrentBtn = document.getElementById('btn-edit-current-card');
    if (editCurrentBtn) {
      editCurrentBtn.addEventListener('click', () => {
        const current = window.barcodePresenter.currentCard;
        if (current) {
          const cardId = current.id;
          window.barcodePresenter.closeModal();
          this.openCardFormModal(cardId);
        }
      });
    }

    // 卡片新增／編輯表單事件
    this.bindCardFormEvents();

    // 所有彈窗支援點擊遮罩背景與 ESC 鍵關閉
    this.bindModalDismissEvents();

    // 從卡片詳情開啟條碼修復
    const repairCurrentBtn = document.getElementById('btn-repair-current-card');
    if (repairCurrentBtn) {
      repairCurrentBtn.addEventListener('click', () => {
        const current = window.barcodePresenter.currentCard;
        if (current) {
          window.barcodePresenter.closeModal();
          window.barcodeRepairTool.openModal(current.id);
        }
      });
    }

    // 備份彈窗
    const backupBtn = document.getElementById('btn-open-backup');
    if (backupBtn) {
      backupBtn.addEventListener('click', () => this.openBackupModal());
    }

    // 卡片清單事件委派 (避免內嵌 onclick 帶入 card.id 造成 XSS)
    const cardsGrid = document.getElementById('cards-grid');
    if (cardsGrid) {
      cardsGrid.addEventListener('click', (e) => {
        const scanEmptyBtn = e.target.closest('[data-action="empty-scan"]');
        if (scanEmptyBtn) {
          this.openScannerModal();
          return;
        }
        const cardEl = e.target.closest('.card-item[data-card-id]');
        if (cardEl && cardEl.dataset.cardId) {
          window.barcodePresenter.openModal(cardEl.dataset.cardId);
        }
      });
    }

    // 全螢幕條碼與照片燈箱關閉
    const closeFsBtn = document.getElementById('btn-close-fullscreen-barcode');
    if (closeFsBtn) {
      closeFsBtn.addEventListener('click', () => window.barcodePresenter.closeFullscreenBarcode());
    }
    const closeLightboxBtn = document.getElementById('btn-close-photo-lightbox');
    if (closeLightboxBtn) {
      closeLightboxBtn.addEventListener('click', () => window.barcodePresenter.closePhotoLightbox());
    }
    const lightboxModal = document.getElementById('photo-lightbox-modal');
    if (lightboxModal) {
      lightboxModal.addEventListener('click', (e) => {
        if (e.target === lightboxModal) window.barcodePresenter.closePhotoLightbox();
      });
    }

    // 關閉詳情彈窗
    const closeDetailBtn = document.getElementById('btn-close-detail');
    if (closeDetailBtn) {
      closeDetailBtn.addEventListener('click', () => window.barcodePresenter.closeModal());
    }

    // 快捷扣款按鈕
    document.querySelectorAll('.btn-quick-spend').forEach(btn => {
      btn.addEventListener('click', () => {
        const spend = Number(btn.dataset.amount);
        window.barcodePresenter.executeDeduct(spend);
      });
    });

    // 自訂金額扣款
    const btnCustomDeduct = document.getElementById('btn-custom-deduct');
    if (btnCustomDeduct) {
      btnCustomDeduct.addEventListener('click', () => {
        const input = document.getElementById('quick-spend-input');
        const val = input ? Number(input.value) : 0;
        if (val > 0) {
          window.barcodePresenter.executeDeduct(val);
        } else {
          this.showToast('請先輸入扣款金額', 'warning');
        }
      });
    }

    // 直接改餘額
    const btnEditBalanceDirect = document.getElementById('btn-edit-balance-direct');
    if (btnEditBalanceDirect) {
      btnEditBalanceDirect.addEventListener('click', () => {
        const current = window.barcodePresenter.currentCard;
        if (!current) return;
        const newBal = prompt(`修改「${current.name}」的目前餘額：`, current.balance);
        if (newBal === null) return;
        const trimmed = newBal.trim();
        const parsed = Number(trimmed);
        if (trimmed === '' || !Number.isFinite(parsed) || parsed < 0) {
          this.showToast('⚠️ 請輸入大於或等於 0 的有效數字', 'warning');
          return;
        }
        window.barcodePresenter.executeSetBalance(parsed);
      });
    }

    // 標記已用完
    const btnMarkDepleted = document.getElementById('btn-mark-depleted');
    if (btnMarkDepleted) {
      btnMarkDepleted.addEventListener('click', () => {
        if (confirm('確定要將此卡片標記為已用完 (餘額設為 0) 嗎？')) {
          window.barcodePresenter.executeSetBalance(0);
        }
      });
    }

    // 刪除此卡
    const btnDeleteCurrentCard = document.getElementById('btn-delete-current-card');
    if (btnDeleteCurrentCard) {
      btnDeleteCurrentCard.addEventListener('click', async () => {
        const current = window.barcodePresenter.currentCard;
        if (!current) return;
        if (confirm(`確定要刪除「${current.name}」嗎？此動作無法復原。`)) {
          await window.cardStorage.deleteCard(current.id);
          window.barcodePresenter.closeModal();
          this.refreshUI();
          this.showToast('🗑️ 卡片已刪除', 'info');
        }
      });
    }

    this.bindBackupEvents();
  }

  // 選單 (原本首頁的列表、搜尋、統計、修復、備份、設定都收進來)
  bindMenuEvents() {
    const openBtn = document.getElementById('btn-open-menu');
    if (openBtn) openBtn.addEventListener('click', () => this.openMenu());
    const closeBtn = document.getElementById('btn-close-menu');
    if (closeBtn) closeBtn.addEventListener('click', () => this.closeMenu());
    const menu = document.getElementById('app-menu');
    if (menu) {
      menu.addEventListener('click', (e) => {
        if (e.target === menu || e.target.closest('.app-menu-item')) this.closeMenu();
      });
    }
    const listBtn = document.getElementById('btn-menu-list');
    if (listBtn) listBtn.addEventListener('click', () => this.showListView());
    const scanBtn = document.getElementById('btn-menu-scan');
    if (scanBtn) scanBtn.addEventListener('click', () => this.openScannerModal());
    const manualBtn = document.getElementById('btn-menu-manual');
    if (manualBtn) manualBtn.addEventListener('click', () => this.openManualAddModal());
    const backBtn = document.getElementById('btn-back-to-wallet');
    if (backBtn) backBtn.addEventListener('click', () => this.showWalletView());
  }

  // 現在重新載入會不會打斷使用者：結帳畫面正在出示條碼，或開著任何視窗 (全螢幕、詳情、掃描、選單…)
  isPresentingForReload() {
    const wallet = document.getElementById('wallet-view');
    const showingBarcode = Boolean(wallet && !wallet.hidden && window.walletView && window.walletView.currentId);
    const dialogOpen = Boolean(document.querySelector('.modal-overlay.active, .bottom-sheet-modal.active, .fullscreen-barcode-modal.active'));
    return showingBarcode || dialogOpen;
  }

  openMenu() {
    const menu = document.getElementById('app-menu');
    if (menu) menu.classList.add('active');
  }

  closeMenu() {
    const menu = document.getElementById('app-menu');
    if (menu) menu.classList.remove('active');
  }

  showListView() {
    const wallet = document.getElementById('wallet-view');
    const list = document.getElementById('list-view');
    if (wallet) wallet.hidden = true;
    if (list) list.hidden = false;
    document.body.classList.add('view-list');
    document.body.classList.remove('view-wallet');
    this.refreshUI();
    window.scrollTo(0, 0);
  }

  showWalletView() {
    const wallet = document.getElementById('wallet-view');
    const list = document.getElementById('list-view');
    if (list) list.hidden = true;
    if (wallet) wallet.hidden = false;
    document.body.classList.add('view-wallet');
    document.body.classList.remove('view-list');
    if (this.isAppReady && window.walletView) window.walletView.render();
    window.scrollTo(0, 0);
  }

  bindBackupEvents() {
    const btnExportJSON = document.getElementById('btn-export-json');
    if (btnExportJSON) {
      btnExportJSON.addEventListener('click', () => {
        const dataStr = window.cardStorage.exportJSON();
        const dateStr = typeof formatLocalDate === 'function' ? formatLocalDate(new Date()) : new Date().toISOString().slice(0, 10);
        this.downloadFile(dataStr, `711_商品卡備份_${dateStr}.json`, 'application/json');
        this.showToast('💾 已下載 JSON 完整備份檔', 'success');
      });
    }

    const btnExportCSV = document.getElementById('btn-export-csv');
    if (btnExportCSV) {
      btnExportCSV.addEventListener('click', () => {
        const csvStr = window.cardStorage.exportCSV();
        const dateStr = typeof formatLocalDate === 'function' ? formatLocalDate(new Date()) : new Date().toISOString().slice(0, 10);
        this.downloadFile(csvStr, `711_商品卡清單_${dateStr}.csv`, 'text/csv;charset=utf-8;');
        this.showToast('📊 已下載 CSV 表格（不含照片與異動紀錄）', 'success');
      });
    }

    const fileImportInput = document.getElementById('input-import-file');
    if (fileImportInput) {
      fileImportInput.addEventListener('change', async (e) => {
        const file = e.target.files[0];
        if (!file) return;
        const reader = new FileReader();
        reader.onload = async (event) => {
          try {
            const content = event.target.result;
            if (file.name.toLowerCase().endsWith('.json')) {
              const res = await window.cardStorage.importJSON(content, 'merge');
              const skipNote = res.skippedCount > 0 ? `，略過 ${res.skippedCount} 張重複` : '';
              const brandNote = res.importedBrandsCount > 0 ? `，合併 ${res.importedBrandsCount} 個通路` : '';
              this.showToast(`✅ 新增 ${res.addedCount} 張卡片${skipNote}${brandNote}`, 'success');
            } else {
              const res = await window.cardStorage.importTextOrCSV(content);
              const skipNote = res.skipped.length > 0 ? `，略過 ${res.skipped.length} 張重複` : '';
              this.showToast(`✅ 從 CSV/文字匯入 ${res.added.length} 張卡片${skipNote}`, 'success');
            }
            this.refreshUI();
            this.closeBackupModal();
          } catch (err) {
            this.showToast('❌ 匯入失敗：' + err.message, 'error');
          }
        };
        reader.readAsText(file);
        fileImportInput.value = '';
      });
    }

    const btnCleanDepleted = document.getElementById('btn-clean-depleted');
    if (btnCleanDepleted) {
      btnCleanDepleted.addEventListener('click', () => {
        this.handleCleanDepletedClick();
      });
    }

    const cleanModal = document.getElementById('clean-depleted-modal');
    if (cleanModal) {
      cleanModal.addEventListener('click', (e) => {
        if (e.target === cleanModal) {
          this.closeCleanDepletedModal();
        }
      });
    }

    const btnCloseCleanDepleted = document.getElementById('btn-close-clean-depleted');
    if (btnCloseCleanDepleted) {
      btnCloseCleanDepleted.addEventListener('click', () => {
        this.closeCleanDepletedModal();
      });
    }

    const btnCancelCleanDepleted = document.getElementById('btn-cancel-clean-depleted');
    if (btnCancelCleanDepleted) {
      btnCancelCleanDepleted.addEventListener('click', () => {
        this.closeCleanDepletedModal();
      });
    }

    const btnConfirmCleanDepleted = document.getElementById('btn-confirm-clean-depleted');
    if (btnConfirmCleanDepleted) {
      btnConfirmCleanDepleted.addEventListener('click', async () => {
        await this.confirmCleanDepleted();
      });
    }
  }

  formatCleanDepletedMessage(summary) {
    return `會刪除 ${summary.totalCount} 張：金額卡 ${summary.moneyCount} 張、已兌換商品券 ${summary.redeemedItemCount} 張；未兌換的不會刪`;
  }

  async handleCleanDepletedClick() {
    const summary = window.cardStorage.getDepletedCardsSummary();
    if (summary.totalCount === 0) {
      this.showToast('目前沒有可清理的已用完卡片', 'info');
      return;
    }

    const message = this.formatCleanDepletedMessage(summary);
    const modal = document.getElementById('clean-depleted-modal');
    const messageEl = document.getElementById('clean-depleted-message');

    if (modal && messageEl) {
      messageEl.textContent = message;
      modal.classList.add('active');
      return;
    }

    if (confirm(message)) {
      await this.executeCleanDepleted();
    }
  }

  closeCleanDepletedModal() {
    const modal = document.getElementById('clean-depleted-modal');
    if (modal) modal.classList.remove('active');
  }

  async confirmCleanDepleted() {
    this.closeCleanDepletedModal();
    await this.executeCleanDepleted();
  }

  async executeCleanDepleted() {
    const count = await window.cardStorage.deleteDepletedCards();
    this.refreshUI();
    if (count === 0) {
      this.showToast('目前沒有可清理的已用完卡片', 'info');
      return;
    }
    this.showToast(`🧹 已清理 ${count} 張已用完卡片`, 'info');
  }

  refreshUI() {
    this.renderStats();
    this.renderBrandTabs();
    this.renderCardList();
    if (window.walletView) window.walletView.render();
  }

  // 首頁通路分流標籤 (只有一個品牌時隱藏)
  renderBrandTabs() {
    const container = document.getElementById('brand-tabs');
    if (!container) return;
    const brands = window.cardStorage.getBrands();
    if (this.currentBrand !== 'all' && !brands.some(b => b.id === this.currentBrand)) {
      this.currentBrand = 'all';
    }
    container.style.display = brands.length > 1 ? '' : 'none';
    const tabs = [{ id: 'all', label: '全部通路' }, ...brands];
    container.innerHTML = tabs.map(b => `
      <button class="brand-tab ${this.currentBrand === b.id ? 'active' : ''}" data-brand="${this.escapeHTML(b.id)}">${this.escapeHTML(b.label)}</button>
    `).join('');
  }

  // 掃描畫面的通路下拉選單
  renderScannerBrandSelect() {
    const select = document.getElementById('scanner-brand-select');
    if (!select) return;
    const brands = window.cardStorage.getBrands();
    select.innerHTML = brands.map(b => `<option value="${this.escapeHTML(b.id)}">${this.escapeHTML(b.label)}</option>`).join('');
    select.value = window.cardScanner.getBrand().id;
  }

  // 切換掃描通路：套用品牌的單段/雙段模式並同步切換按鈕
  applyScannerBrand(brandId) {
    const brand = window.cardScanner.setBrand(brandId);
    document.querySelectorAll('.mode-toggle-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === brand.mode);
    });
    const progress = document.getElementById('scanner-step-progress');
    if (progress) progress.style.display = brand.mode === 'dual' ? '' : 'none';
    this.updateScannerStepHint(brand.mode === 'dual' ? '請對準第 1 段「卡號條碼」' : `對準 ${brand.label} 條碼即可自動存入`);
    this.syncScannerBrandUI();
  }

  renderStats() {
    const stats = window.cardStorage.getStats();

    const totalBalanceEl = document.getElementById('stat-total-balance');
    const totalCountEl = document.getElementById('stat-total-count');
    const activeCountEl = document.getElementById('stat-active-count');
    const todaySpentEl = document.getElementById('stat-today-spent');
    const itemPendingEl = document.getElementById('stat-item-pending');

    if (totalBalanceEl) totalBalanceEl.textContent = `$${stats.totalBalance.toLocaleString()}`;
    if (totalCountEl) totalCountEl.textContent = stats.totalCount;
    if (activeCountEl) activeCountEl.textContent = stats.activeCount;
    if (todaySpentEl) todaySpentEl.textContent = `$${stats.todaySpent.toLocaleString()}`;
    if (itemPendingEl) itemPendingEl.textContent = `${stats.itemsPending} 件`;
  }

  renderCardList() {
    const container = document.getElementById('cards-grid');
    if (!container) return;

    let cards = window.cardStorage.getCards();

    // 通路分流
    if (this.currentBrand !== 'all') {
      cards = cards.filter(c => window.cardStorage.getCardBrand(c).id === this.currentBrand);
    }

    // 篩選邏輯
    if (this.currentFilter === 'active') {
      cards = cards.filter(c => c.status === 'active');
    } else if (this.currentFilter === 'depleted') {
      cards = cards.filter(c => c.status === 'depleted');
    } else if (this.currentFilter === 'money') {
      cards = cards.filter(c => c.cardType !== 'item');
    } else if (this.currentFilter === 'item') {
      cards = cards.filter(c => c.cardType === 'item');
    }

    if (this.searchQuery) {
      cards = cards.filter(c => 
        (c.code && c.code.toLowerCase().includes(this.searchQuery)) ||
        (c.code1 && c.code1.toLowerCase().includes(this.searchQuery)) ||
        (c.code2 && c.code2.toLowerCase().includes(this.searchQuery)) ||
        (c.name && c.name.toLowerCase().includes(this.searchQuery)) ||
        (c.itemName && c.itemName.toLowerCase().includes(this.searchQuery)) ||
        (c.note && c.note.toLowerCase().includes(this.searchQuery))
      );
    }

    cards.sort((a, b) => {
      if (this.currentSort === 'newest') return new Date(b.updatedAt) - new Date(a.updatedAt);
      if (this.currentSort === 'balance-desc') return b.balance - a.balance;
      if (this.currentSort === 'balance-asc') return a.balance - b.balance;
      if (this.currentSort === 'facevalue') return b.faceValue - a.faceValue;
      return 0;
    });

    if (cards.length === 0) {
      const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
      container.innerHTML = `
        <div class="empty-state">
          <div class="empty-icon" aria-hidden="true">${iconFn('card', 40)}</div>
          <div class="empty-title">目前沒有符合的卡片或商品券</div>
          <div class="empty-desc">${this.searchQuery ? '請嘗試更換搜尋關鍵字' : '點擊下方按鈕開始批次掃描或手動新增！'}</div>
          <button type="button" class="nr-btn nr-btn-primary" data-action="empty-scan">${iconFn('scan', 20)}<span>立即掃描</span></button>
        </div>
      `;
      return;
    }

    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    container.innerHTML = cards.map(card => {
      const isItem = card.cardType === 'item';
      const isDepleted = card.status === 'depleted';
      const primaryCode = card.code1 || card.code || '';
      const tail4 = primaryCode.length > 4 ? `…${primaryCode.slice(-4)}` : primaryCode;
      const safeId = this.escapeHTML(card.id);
      const percent = card.faceValue > 0 ? Math.min(100, Math.round((card.balance / card.faceValue) * 100)) : 0;
      const isDual = Boolean(card.code2);
      const brand = window.cardStorage.getCardBrand(card);
      const isDefault711 = brand.id === (window.DEFAULT_BRAND || '711');
      const chipStyle = isDefault711 ? '' : ` style="border-color: ${this.escapeHTML(brand.color)};"`;
      const unrecorded = (!isItem && typeof countUnrecordedUses === 'function') ? countUnrecordedUses(card) : 0;
      const lastUsed = typeof getCardLastUsedAt === 'function' ? getCardLastUsedAt(card) : '';
      const addedAt = typeof getCardAddedAt === 'function' ? getCardAddedAt(card) : '';
      const formatDay = typeof walletFormatDay === 'function' ? walletFormatDay : () => '';
      let datePart = '';
      if (isItem) {
        if (addedAt) datePart = `加入 ${formatDay(addedAt, { withYear: true })}`;
      } else if (lastUsed) {
        datePart = `上次使用 ${formatDay(lastUsed)}`;
      } else {
        datePart = '還沒用過';
      }
      const faceText = `面額 $${Number(card.faceValue || 0).toLocaleString()}${unrecorded > 0 ? `・${unrecorded} 次沒記` : ''}`;

      return `
        <div class="card-item card-compact ${isDepleted ? 'card-depleted' : ''}" data-card-id="${safeId}" role="button" tabindex="0">
          <div class="card-compact-body">
            <div class="card-compact-left">
              <div class="card-title-group">
                <span class="nr-chip"${chipStyle}>${this.escapeHTML(brand.label)}</span>
                <span class="card-name-text">${this.escapeHTML(card.name)}</span>
              </div>
              <div class="card-compact-meta nr-num">
                <span class="code-tail">${this.escapeHTML(tail4)}</span>
                ${isDual ? '<span class="nr-tag">雙段</span>' : ''}
                ${(card.photoUrl || card.hasPhoto) ? `<span class="nr-tag nr-tag-icon" aria-label="有照片">${iconFn('photo', 14)}</span>` : ''}
                ${datePart ? `<span class="card-date-inline">・${this.escapeHTML(datePart)}</span>` : ''}
              </div>
              ${card.note ? `<div class="card-note-snippet">${this.escapeHTML(card.note)}</div>` : ''}
            </div>
            <div class="card-compact-right">
              ${isItem ? `
                <div class="card-item-badge ${isDepleted ? 'is-redeemed' : 'is-pending'}">
                  ${card.isRedeemed ? '已兌換' : '待兌換'}
                </div>
              ` : `
                <div class="balance-value nr-num ${isDepleted ? 'text-depleted' : (unrecorded > 0 ? 'text-inexact' : 'text-active')}">${unrecorded > 0 ? '<small class="balance-max-tag">最多</small>' : ''}$${Number(card.balance || 0).toLocaleString()}</div>
                <div class="facevalue-mini nr-num">${this.escapeHTML(faceText)}</div>
                <div class="balance-bar-container">
                  <div class="balance-bar-fill" style="width: ${percent}%;"></div>
                </div>
              `}
            </div>
          </div>
        </div>
      `;
    }).join('');
  }

  async openScannerModal() {
    const modal = document.getElementById('scanner-modal');
    if (!modal) return;

    modal.classList.add('active');
    document.body.style.overflow = 'hidden';

    const liveCountEl = document.getElementById('scanner-live-count');
    if (liveCountEl) liveCountEl.textContent = '0';

    this.renderScannerBrandSelect();
    // 首頁正在看某個通路時，掃描就預設那個通路
    this.applyScannerBrand(this.currentBrand !== 'all' ? this.currentBrand : window.cardScanner.getBrand().id);
    this.renderScannerBrandSelect();

    const trayEl = document.getElementById('scanner-recent-tray');
    if (trayEl) trayEl.innerHTML = '<div class="tray-placeholder">對準條碼即可自動連續掃入...</div>';
    this.hideFaceAsk();
    window.cardScanner.clearBatchFaceValue();
    this.syncScannerBrandUI();

    try {
      this.showToast('📷 正在啟動相機鏡頭...', 'info');
      await window.cardScanner.start(
        'scanner-reader',
        (result) => this.handleScanResult(result),
        () => {}
      );
    } catch (e) {
      this.showToast('❌ 無法開啟相機：' + (e.message || '請確認已授予相機權限'), 'error');
    }
  }

  updateScannerStepHint(text, state = {}) {
    const hintEl = document.getElementById('scanner-step-hint');
    const pill1 = document.getElementById('step-pill-1');
    const pill2 = document.getElementById('step-pill-2');
    const reticle = document.getElementById('scanner-reticle');
    const reticleLabel = document.getElementById('reticle-label');

    if (hintEl) hintEl.textContent = text;

    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    if (pill1) {
      const labelEl = pill1.querySelector('span:last-child');
      if (state.code1) {
        pill1.className = 'step-badge-pill step-active';
        if (labelEl) labelEl.innerHTML = `${iconFn('check', 14)}<span>卡號 (...${this.escapeHTML(state.code1.slice(-4))})</span>`;
      } else {
        pill1.className = 'step-badge-pill';
        if (labelEl) labelEl.textContent = '純數字卡號';
      }
    }

    if (pill2) {
      const labelEl = pill2.querySelector('span:last-child');
      if (state.code2) {
        pill2.className = 'step-badge-pill step-active-orange';
        if (labelEl) labelEl.innerHTML = `${iconFn('check', 14)}<span>檢核碼 (${this.escapeHTML(state.code2)})</span>`;
      } else {
        pill2.className = 'step-badge-pill';
        if (labelEl) labelEl.textContent = '檢核碼';
      }
    }

    const skipBtn = document.getElementById('btn-skip-step2');
    const resetBtn = document.getElementById('btn-reset-scan-pair');
    const pairBox = document.getElementById('scanner-pair-confirm');
    if (skipBtn) skipBtn.style.display = (state.code1 && !state.code2 && !state.confirmPair) ? '' : 'none';
    if (resetBtn) resetBtn.style.display = ((state.code1 || state.code2) && !state.confirmPair) ? '' : 'none';
    if (pairBox) {
      if (state.confirmPair && state.code1 && state.code2) {
        const c1El = document.getElementById('pair-confirm-code1');
        const c2El = document.getElementById('pair-confirm-code2');
        if (c1El) c1El.textContent = state.code1;
        if (c2El) c2El.textContent = state.code2;
        pairBox.style.display = '';
      } else {
        pairBox.style.display = 'none';
      }
    }

    if (reticleLabel) {
      if (state.confirmPair) {
        reticleLabel.textContent = '請於上方確認配對結果';
      } else if (state.code1 && !state.code2) {
        reticleLabel.textContent = '已讀卡號，請掃檢核碼或點略過';
      } else if (!state.code1 && state.code2) {
        reticleLabel.textContent = '已讀檢核碼，請掃同一張卡號';
      } else {
        reticleLabel.textContent = '同框對準卡片背面兩段條碼';
      }
    }
  }

  handleScanResult(res) {
    const liveCountEl = document.getElementById('scanner-live-count');
    const trayEl = document.getElementById('scanner-recent-tray');
    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';

    if (res.status === 'same_frame_verifying') {
      this.updateScannerStepHint(res.message, { code1: res.code1, code2: res.code2 });
    } else if (res.status === 'step1_done') {
      this.updateScannerStepHint(res.message, { code1: res.code1, code2: res.code2 });
      this.showToast(res.message, 'info');
    } else if (res.status === 'step2_detected') {
      this.updateScannerStepHint(res.message, { code1: res.code1, code2: res.code2 });
      this.showToast(res.message, 'info');
    } else if (res.status === 'pair_confirm') {
      this.updateScannerStepHint(res.message, { code1: res.code1, code2: res.code2, confirmPair: true });
    } else if (res.status === 'pair_expired' || res.status === 'pair_cancelled') {
      this.updateScannerStepHint(res.message, {});
      this.showToast(res.message, 'warning');
    } else if (res.status === 'success') {
      if (liveCountEl) liveCountEl.textContent = res.batchCount;
      this.updateScannerStepHint('對準下一張卡片，同框連讀兩次自動入庫', {});

      if (trayEl) {
        const placeholder = trayEl.querySelector('.tray-placeholder');
        if (placeholder) placeholder.remove();

        const pill = document.createElement('div');
        pill.className = 'scanned-mini-card animate-slide-in';
        const displayCode = String(res.card.code1 || res.card.code || '');
        const isItem = res.card.cardType === 'item';
        pill.innerHTML = `
          <span class="scanned-code">...${this.escapeHTML(displayCode.slice(-6))}</span>
          ${res.card.code2 ? '<span class="nr-tag">雙段</span>' : ''}
          ${res.card.photoUrl ? `<span class="nr-tag nr-tag-icon" aria-label="有照片">${iconFn('photo', 14)}</span>` : ''}
          <span class="scanned-val">${isItem ? '商品券' : `+$${res.card.faceValue}`}</span>
        `;
        trayEl.prepend(pill);
      }

      this.showToast(res.message, 'success');
      this.refreshUI();
    } else if (res.status === 'duplicate') {
      this.hideFaceAsk();
      this.updateScannerStepHint('卡片已存在，請換下一張', {});
      this.showToast(res.message, 'warning');
    } else if (res.status === 'brand_switched') {
      this.syncScannerBrandUI();
      this.showToast(res.message, 'info');
    } else if (res.status === 'need_face_value') {
      this.showFaceAsk(res);
    } else if (res.status === 'face_cancelled') {
      this.hideFaceAsk();
      this.updateScannerStepHint('已取消，這張沒有存', {});
    }
  }

  // 常見面額：自己卡片用過的面額優先，再補常見值
  getFaceValueOptions() {
    const counts = new Map();
    for (const c of window.cardStorage.getCards()) {
      if (c.cardType === 'item') continue;
      const v = Number(c.faceValue);
      if (Number.isFinite(v) && v > 0) counts.set(v, (counts.get(v) || 0) + 1);
    }
    const used = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([v]) => v).slice(0, 3);
    const out = [...used];
    for (const d of [100, 200, 500, 1000, 2000]) {
      if (out.length >= 5) break;
      if (!out.includes(d)) out.push(d);
    }
    return out.sort((a, b) => a - b);
  }

  renderFaceChips(container, onPick) {
    if (!container) return;
    const values = this.getFaceValueOptions();
    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    container.innerHTML = values.map(v => `<button type="button" class="usage-chip usage-chip-amount nr-num" data-face="${v}">$${Number(v).toLocaleString('en-US')}</button>`).join('')
      + `<button type="button" class="usage-chip usage-chip-ghost" data-face="item">${iconFn('gift', 16)}<span>商品券</span></button>`;
    container.onclick = (e) => {
      const btn = e.target.closest('[data-face]');
      if (!btn) return;
      container.querySelectorAll('[data-face]').forEach(b => b.classList.toggle('active', b === btn));
      onPick(btn.dataset.face === 'item' ? 'item' : Number(btn.dataset.face));
    };
  }

  showFaceAsk(res) {
    const box = document.getElementById('scanner-face-ask');
    if (!box) return;
    const codeEl = document.getElementById('face-ask-code');
    if (codeEl) codeEl.textContent = res.code1 ? `（…${String(res.code1).slice(-4)}${res.code2 ? ' ＋ 檢核碼' : ''}）` : '';
    const custom = document.getElementById('face-ask-custom');
    if (custom) custom.value = '';
    const remember = document.getElementById('face-ask-remember');
    if (remember) remember.checked = false;
    this.renderFaceChips(document.getElementById('face-ask-chips'), (val) => this.resolveFaceAsk(val));
    box.hidden = false;
    this.updateScannerStepHint('讀到新卡了，選一下面額就存好', {});
  }

  hideFaceAsk() {
    const box = document.getElementById('scanner-face-ask');
    if (box) box.hidden = true;
  }

  resolveFaceAsk(value) {
    const remember = document.getElementById('face-ask-remember');
    let itemName = '';
    if (value === 'item') {
      const name = prompt('商品兌換項目名稱 (例如：大杯美式咖啡)：', '商品兌換券');
      if (name === null) return;
      itemName = name.trim() || '商品兌換券';
    }
    this.hideFaceAsk();
    window.cardScanner.provideFaceValue(value, { remember: Boolean(remember && remember.checked), itemName });
  }

  syncScannerBrandUI() {
    const brand = window.cardScanner.getBrand();
    const select = document.getElementById('scanner-brand-select');
    if (select) select.value = brand.id;
    document.querySelectorAll('.mode-toggle-btn').forEach(b => {
      b.classList.toggle('active', b.dataset.mode === window.cardScanner.scanMode);
    });
    const progress = document.getElementById('scanner-step-progress');
    if (progress) progress.style.display = window.cardScanner.scanMode === 'dual' ? '' : 'none';
    const summary = document.getElementById('scanner-brand-summary');
    if (summary) summary.textContent = `${brand.label} ${window.cardScanner.scanMode === 'dual' ? '雙段' : '單段'}`;
  }

  async handleAlbumMultiUpload(files) {
    const modal = document.getElementById('album-import-modal');
    const summaryEl = document.getElementById('album-import-summary');
    const listEl = document.getElementById('album-import-list');
    const commitBtn = document.getElementById('btn-commit-album-import');
    if (!modal || !summaryEl || !listEl) return;

    this._albumImportResults = [];
    this._albumFace = null;
    this.renderFaceChips(document.getElementById('album-face-chips'), (val) => {
      if (val === 'item') {
        const name = prompt('商品兌換項目名稱 (例如：大杯美式咖啡)：', '商品兌換券');
        if (name === null) return;
        window.cardScanner.setPresetItem(name.trim() || '商品兌換券');
      } else {
        window.cardScanner.setFaceValue(val);
      }
      this._albumFace = val;
      this._updateAlbumCommitButton();
    });
    modal.classList.add('active');
    listEl.innerHTML = '<div class="empty-history">正在逐張增強影像並辨識條碼...</div>';
    if (commitBtn) {
      commitBtn.disabled = true;
      commitBtn.textContent = '辨識中...';
    }

    const results = await window.cardScanner.scanImageFiles(files, ({ index, total, fileName }) => {
      summaryEl.textContent = `正在辨識第 ${index} / ${total} 張：${fileName}`;
    });

    this._albumImportResults = results;
    this.renderAlbumImportResults();
  }

  renderAlbumImportResults() {
    const results = this._albumImportResults || [];
    const summaryEl = document.getElementById('album-import-summary');
    const listEl = document.getElementById('album-import-list');
    const commitBtn = document.getElementById('btn-commit-album-import');
    if (!summaryEl || !listEl) return;

    const okCount = results.filter(r => r.status === 'ok' || r.status === 'partial').length;
    const dupCount = results.filter(r => r.status === 'duplicate').length;
    const failCount = results.filter(r => r.status === 'failed').length;
    summaryEl.textContent = `共 ${results.length} 張：可匯入 ${okCount} 張、重複 ${dupCount} 張、失敗 ${failCount} 張`;

    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    listEl.innerHTML = results.map((item, idx) => {
      const canSelect = item.status === 'ok' || item.status === 'partial';
      const badgeMap = {
        ok: `<span class="album-badge album-badge-ok">${iconFn('check', 14)}<span>成功</span></span>`,
        partial: `<span class="album-badge album-badge-warn">${iconFn('alert', 14)}<span>單段</span></span>`,
        duplicate: `<span class="album-badge album-badge-dup">${iconFn('refresh', 14)}<span>重複</span></span>`,
        failed: `<span class="album-badge album-badge-fail">${iconFn('close', 14)}<span>失敗</span></span>`
      };
      const codeDesc = item.code1
        ? `${this.escapeHTML(item.code1)}${item.code2 ? ' ＋ ' + this.escapeHTML(item.code2) : ''}`
        : '';
      return `
        <div class="album-result-row album-row-${this.escapeHTML(item.status)}">
          <label class="album-row-main">
            <input type="checkbox" class="album-item-check" data-album-idx="${idx}" ${item.selected ? 'checked' : ''} ${canSelect ? '' : 'disabled'}>
            <div class="album-row-info">
              <div class="album-row-top">
                ${badgeMap[item.status] || ''}
                <span class="album-file-name">${this.escapeHTML(item.fileName)}</span>
              </div>
              ${codeDesc ? `<div class="album-code-text">${codeDesc}</div>` : ''}
              ${item.reason ? `<div class="album-reason-text">${this.escapeHTML(item.reason)}</div>` : ''}
            </div>
          </label>
        </div>
      `;
    }).join('');

    listEl.querySelectorAll('.album-item-check').forEach(chk => {
      chk.addEventListener('change', () => {
        const i = Number(chk.dataset.albumIdx);
        if (this._albumImportResults[i]) {
          this._albumImportResults[i].selected = chk.checked;
        }
        this._updateAlbumCommitButton();
      });
    });

    this._updateAlbumCommitButton();
  }

  _updateAlbumCommitButton() {
    const commitBtn = document.getElementById('btn-commit-album-import');
    if (!commitBtn) return;
    const selectedCount = (this._albumImportResults || []).filter(r => r.selected).length;
    const needFace = !this._albumFace;
    commitBtn.disabled = selectedCount === 0 || needFace;
    commitBtn.textContent = needFace && selectedCount > 0 ? '先選面額' : `存入已勾選 (${selectedCount})`;
  }

  async commitAlbumImport() {
    const selected = (this._albumImportResults || []).filter(r => r.selected);
    if (selected.length === 0) return;

    const { saved, skipped } = await window.cardScanner.commitAlbumImportResults(selected);
    this.refreshUI();
    const failedLeft = (this._albumImportResults || []).filter(r => r.status === 'failed');

    const skipMsg = skipped.length > 0 ? `（略過 ${skipped.length} 張重複）` : '';
    this.showToast(`✅ 已從相簿存入 ${saved.length} 張卡片${skipMsg}`, 'success');

    if (failedLeft.length > 0) {
      // 保留失敗項目讓使用者檢視原因與後續處理
      this._albumImportResults = failedLeft;
      this.renderAlbumImportResults();
    } else {
      this.closeAlbumImportModal();
    }
  }

  closeAlbumImportModal() {
    const modal = document.getElementById('album-import-modal');
    if (modal) modal.classList.remove('active');
  }

  async closeScannerModal() {
    const modal = document.getElementById('scanner-modal');
    if (modal) modal.classList.remove('active');
    const pairBox = document.getElementById('scanner-pair-confirm');
    if (pairBox) pairBox.style.display = 'none';
    this.hideFaceAsk();
    window.cardScanner.provideFaceValue(null);
    document.body.style.overflow = '';
    await window.cardScanner.stop();
    this.refreshUI();
  }

  applyTheme(theme = 'dark') {
    let resolved = theme;
    if (theme === 'system' && window.matchMedia) {
      resolved = window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
    }
    document.documentElement.setAttribute('data-theme', resolved === 'light' ? 'light' : 'dark');
  }

  bindModalDismissEvents() {
    const backdropPairs = [
      ['card-detail-modal', () => window.barcodePresenter.closeModal()],
      ['repair-modal', () => window.barcodeRepairTool.closeModal()],
      ['backup-modal', () => this.closeBackupModal()],
      ['settings-modal', () => window.settingsPanel.close()],
      ['card-form-modal', () => this.closeCardFormModal()]
    ];
    for (const [id, closeFn] of backdropPairs) {
      const el = document.getElementById(id);
      if (el) {
        el.addEventListener('click', (e) => {
          if (e.target === el) closeFn();
        });
      }
    }

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const isOpen = (id) => document.getElementById(id)?.classList.contains('active');
      if (isOpen('app-menu')) return this.closeMenu();
      if (isOpen('photo-lightbox-modal')) return window.barcodePresenter.closePhotoLightbox();
      if (isOpen('fullscreen-barcode-modal')) return window.barcodePresenter.closeFullscreenBarcode();
      if (isOpen('clean-depleted-modal')) return this.closeCleanDepletedModal();
      if (isOpen('album-import-modal')) return this.closeAlbumImportModal();
      if (isOpen('card-form-modal')) return this.closeCardFormModal();
      if (isOpen('card-detail-modal')) return window.barcodePresenter.closeModal();
      if (isOpen('repair-modal')) return window.barcodeRepairTool.closeModal();
      if (isOpen('settings-modal')) return window.settingsPanel.close();
      if (isOpen('backup-modal')) return this.closeBackupModal();
      if (isOpen('scanner-modal')) return this.closeScannerModal();
    });
  }

  bindCardFormEvents() {
    const form = document.getElementById('card-form');
    const closeBtn = document.getElementById('btn-close-card-form');
    const cancelBtn = document.getElementById('btn-cancel-card-form');
    const brandSelect = document.getElementById('card-form-brand');

    if (closeBtn) closeBtn.addEventListener('click', () => this.closeCardFormModal());
    if (cancelBtn) cancelBtn.addEventListener('click', () => this.closeCardFormModal());
    if (brandSelect) {
      brandSelect.addEventListener('change', () => {
        this._cardFormBrandTouched = true;
        this.syncCardFormFields();
      });
    }
    // 依輸入的條碼自動判斷通路 (使用者手動選過就不再改)
    const code1Input = document.getElementById('card-form-code1');
    if (code1Input) {
      code1Input.addEventListener('input', () => this.autoDetectCardFormBrand());
    }

    document.querySelectorAll('#card-form-type-group .chip-btn').forEach(btn => {
      btn.addEventListener('click', () => {
        document.getElementById('card-form-type').value = btn.dataset.cardType;
        this.syncCardFormFields();
      });
    });

    if (form) {
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        await this.submitCardForm();
      });
    }
  }

  openManualAddModal() {
    this.openCardFormModal(null);
  }

  openCardFormModal(cardId = null) {
    const modal = document.getElementById('card-form-modal');
    if (!modal) return;
    const storage = window.cardStorage;
    const brands = storage.getBrands();
    const brandSelect = document.getElementById('card-form-brand');
    if (brandSelect) {
      brandSelect.innerHTML = brands.map(b => `<option value="${this.escapeHTML(b.id)}">${this.escapeHTML(b.label)}</option>`).join('');
    }

    const card = cardId ? storage.getCard(cardId) : null;
    const formIconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    const titleEl = document.getElementById('card-form-title');
    if (titleEl) {
      titleEl.innerHTML = card
        ? `${formIconFn('pencil', 20)}<span>編輯卡片資料</span>`
        : `${formIconFn('plus', 20)}<span>手動新增卡片</span>`;
    }
    document.getElementById('card-form-id').value = card ? card.id : '';
    document.getElementById('card-form-brand').value = card
      ? storage.getCardBrand(card).id
      : (this.currentBrand !== 'all' ? this.currentBrand : brands[0].id);
    document.getElementById('card-form-type').value = card ? (card.cardType || 'money') : 'money';
    document.getElementById('card-form-code1').value = card ? (card.code1 || card.code || '') : '';
    document.getElementById('card-form-code2').value = card ? (card.code2 || '') : '';
    document.getElementById('card-form-facevalue').value = card ? (card.faceValue || 0) : 100;
    document.getElementById('card-form-balance').value = card ? (card.balance || 0) : 100;
    document.getElementById('card-form-name').value = card ? (card.name || '') : '';
    document.getElementById('card-form-note').value = card ? (card.note || '') : '';

    const balField = document.getElementById('card-form-balance-field');
    if (balField) balField.style.display = card ? '' : 'none';
    if (!card) document.getElementById('card-form-facevalue').value = '';
    this._cardFormBrandTouched = Boolean(card);
    const brandField = document.getElementById('card-form-brand-field');
    if (brandField) brandField.style.display = brands.length > 1 ? '' : 'none';
    const brandHint = document.getElementById('card-form-brand-hint');
    if (brandHint) brandHint.textContent = '';

    this.syncCardFormFields();
    modal.classList.add('active');
    document.body.style.overflow = 'hidden';
  }

  autoDetectCardFormBrand() {
    if (this._cardFormBrandTouched) return;
    const storage = window.cardStorage;
    const raw = document.getElementById('card-form-code1').value;
    const brandId = typeof detectBrandForCode === 'function' ? detectBrandForCode(storage, raw) : null;
    const select = document.getElementById('card-form-brand');
    const hint = document.getElementById('card-form-brand-hint');
    if (brandId && select && select.value !== brandId) {
      select.value = brandId;
      this.syncCardFormFields();
    }
    if (hint) hint.textContent = brandId ? '（依條碼自動判斷）' : '';
  }

  syncCardFormFields() {
    const brandId = document.getElementById('card-form-brand')?.value;
    const brand = window.cardStorage.getBrand(brandId);
    const cardType = document.getElementById('card-form-type')?.value || 'money';
    const isDual = brand.mode === 'dual';
    const isItem = cardType === 'item';

    document.querySelectorAll('#card-form-type-group .chip-btn').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.cardType === cardType);
    });
    const code1Label = document.getElementById('card-form-code1-label');
    if (code1Label) code1Label.textContent = isDual ? `第一段 (${brand.label} 主卡號條碼)` : `${brand.label} 條碼內容`;
    const code2Field = document.getElementById('card-form-code2-field');
    if (code2Field) code2Field.style.display = isDual ? '' : 'none';
    const moneyFields = document.getElementById('card-form-money-fields');
    if (moneyFields) moneyFields.style.display = isItem ? 'none' : '';
  }

  closeCardFormModal() {
    const modal = document.getElementById('card-form-modal');
    if (modal) modal.classList.remove('active');
    document.body.style.overflow = '';
  }

  async submitCardForm() {
    const storage = window.cardStorage;
    const cardId = document.getElementById('card-form-id').value.trim();
    const brandId = document.getElementById('card-form-brand').value;
    const brand = storage.getBrand(brandId);
    const cardType = document.getElementById('card-form-type').value === 'item' ? 'item' : 'money';

    const rawCode1 = document.getElementById('card-form-code1').value;
    const code1 = storage.normalizeCode(brand, rawCode1);
    if (!code1) {
      this.showToast('⚠️ 請輸入條碼內容', 'warning');
      return;
    }
    if (!storage.matchesCode1(brand, code1)) {
      this.showToast(`條碼不符合 ${brand.label} 的第一段規則，可至設定調整`, 'error');
      return;
    }

    const rawCode2 = document.getElementById('card-form-code2').value;
    const code2 = brand.mode === 'dual' && rawCode2 ? storage.normalizeCode(brand, rawCode2) : '';
    if (code2 && !storage.matchesCode2(brand, code2)) {
      this.showToast(`檢核碼不符合 ${brand.label} 的第二段規則，可至設定調整`, 'error');
      return;
    }

    const rawFace = document.getElementById('card-form-facevalue').value.trim();
    const rawBal = document.getElementById('card-form-balance').value.trim();
    const faceVal = cardType === 'item' ? 0 : Number(rawFace);
    const balVal = cardType === 'item' ? 0 : (cardId ? Number(rawBal) : faceVal);

    if (cardType === 'money' && (rawFace === '' || !Number.isFinite(faceVal) || faceVal < 0)) {
      this.showToast('⚠️ 原面額必須為大於或等於 0 的數字', 'warning');
      return;
    }
    if (cardType === 'money' && cardId && (rawBal === '' || !Number.isFinite(balVal) || balVal < 0)) {
      this.showToast('⚠️ 餘額必須為大於或等於 0 的數字', 'warning');
      return;
    }

    const rawName = document.getElementById('card-form-name').value.trim();
    const note = document.getElementById('card-form-note').value.trim();
    const finalName = rawName || (cardType === 'item' ? '商品兌換券' : `商品卡 $${faceVal}`);

    try {
      if (cardId) {
        await storage.updateCard(cardId, {
          brand: brand.id,
          cardType,
          code1,
          code2,
          name: finalName,
          itemName: cardType === 'item' ? finalName : '',
          faceValue: faceVal,
          balance: balVal,
          note,
          historyType: 'edit',
          historyNote: '編輯卡片資料'
        });
        this.showToast(`✅ 已更新：${finalName}`, 'success');
      } else {
        const existing = storage.getCardByCode(code1);
        if (existing) {
          this.showToast(`⚠️ 此條碼已存在（${existing.name}）`, 'warning');
          return;
        }
        const newCard = await storage.addCard({
          brand: brand.id,
          code1,
          code2,
          cardType,
          itemName: cardType === 'item' ? finalName : '',
          name: finalName,
          faceValue: faceVal,
          balance: faceVal,
          note: note || (cardType === 'item' ? '手動新增商品兌換券' : '手動輸入新增')
        });
        this.showToast(`✅ 已新增：${newCard.name}`, 'success');
      }
      this.closeCardFormModal();
      this.refreshUI();
    } catch (err) {
      this.showToast('❌ 儲存失敗：' + err.message, 'error');
    }
  }

  openBackupModal() {
    const modal = document.getElementById('backup-modal');
    if (modal) {
      modal.classList.add('active');
      document.body.style.overflow = 'hidden';
    }
  }

  closeBackupModal() {
    const modal = document.getElementById('backup-modal');
    if (modal) modal.classList.remove('active');
    document.body.style.overflow = '';
  }

  downloadFile(content, fileName, mimeType) {
    const blob = new Blob([content], { type: mimeType });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  }

  _formatToastContent(message, type) {
    // 視覺上移除開頭裝飾性 emoji 改以 2px 線條 SVG 顯示 (不動字串中間的使用者卡名與備註，亦保留原呼叫介面相容測試)
    const clean = String(message || '').replace(/^(?:[\u2190-\u21FF\u2300-\u23FF\u2600-\u27BF]|[\uD83C-\uDBFF][\uDC00-\uDFFF])\uFE0F?\s*/, '');
    const iconFn = typeof window.nrIcon === 'function' ? window.nrIcon : () => '';
    const iconMap = { success: 'check', warning: 'alert', error: 'alert', info: 'info' };
    return { clean, iconHtml: iconFn(iconMap[type] || 'info', 18) };
  }

  showToast(message, type = 'info') {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      document.body.appendChild(container);
    }

    const { clean, iconHtml } = this._formatToastContent(message, type);
    const toast = document.createElement('div');
    toast.className = `toast-pill toast-${type} animate-toast`;
    if (iconHtml) {
      const icWrap = document.createElement('span');
      icWrap.className = 'toast-icon';
      icWrap.innerHTML = iconHtml;
      toast.appendChild(icWrap);
    }
    const text = document.createElement('span');
    text.textContent = clean;
    toast.appendChild(text);

    container.appendChild(toast);
    setTimeout(() => {
      toast.classList.add('toast-fadeout');
      setTimeout(() => toast.remove(), 300);
    }, 2800);
  }

  // 帶一個動作按鈕的提示 (例如「復原」)，比一般提示多留幾秒
  showActionToast(message, actionLabel, onAction, durationMs = 6000) {
    let container = document.getElementById('toast-container');
    if (!container) {
      container = document.createElement('div');
      container.id = 'toast-container';
      document.body.appendChild(container);
    }
    const { clean, iconHtml } = this._formatToastContent(message, 'success');
    const toast = document.createElement('div');
    toast.className = 'toast-pill toast-success toast-with-action animate-toast';
    if (iconHtml) {
      const icWrap = document.createElement('span');
      icWrap.className = 'toast-icon';
      icWrap.innerHTML = iconHtml;
      toast.appendChild(icWrap);
    }
    const text = document.createElement('span');
    text.textContent = clean;
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'toast-action-btn';
    btn.textContent = actionLabel;
    let done = false;
    const dismiss = () => {
      toast.classList.add('toast-fadeout');
      setTimeout(() => toast.remove(), 300);
    };
    btn.addEventListener('click', async () => {
      if (done) return;
      done = true;
      dismiss();
      try { await onAction(); } catch (err) { this.showToast('❌ ' + err.message, 'error'); }
    });
    toast.append(text, btn);
    container.appendChild(toast);
    setTimeout(() => { if (!done) dismiss(); }, durationMs);
    return toast;
  }

  escapeHTML(str) {
    return String(str || '').replace(/[&<>'"]/g, 
      tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
    );
  }
}

window.app = new AppController();
document.addEventListener('DOMContentLoaded', () => {
  window.app.init();
});
