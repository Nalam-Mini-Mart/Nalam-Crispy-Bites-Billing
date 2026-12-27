import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getFirestore,
  collection,
  doc,
  query,
  where,
  orderBy,
  limit,
  getDocs,
  onSnapshot,
  setDoc,
  serverTimestamp,
  Timestamp
} from "https://www.gstatic.com/firebasejs/13.5.1/firebase-firestore.js";

import {
  firebaseConfig,
  ORDERS_COLLECTION,
  SETTINGS_COLLECTION,
  SETTINGS_DOC_ID,
  UPI_CONFIG_COLLECTION,
  UPI_CONFIG_DOC_ID,
  UPI_PROOFS_COLLECTION,
  DEFAULT_UPI_CONFIG,
  isValidUpiId,
  DEFAULT_SETTINGS
} from "./firebase-config.js?v=5";

import {
  escapeHtml,
  formatMoney,
  formatOrderNumber,
  resolveOrderChannel,
  sanitizePlatformOrderId,
  toDateSafe,
  formatReceiptDate,
  formatReceiptTime,
  formatIstTimestampDisplay,
  formatDateInputValue,
  formatTimeInputValue,
  combineDateAndTimeInputs,
  getDefaultShowUpiQr,
  determineNextProofPrintType,
  computeBillSummary,
  computeOrderPrintFingerprint,
  renderThermalReceiptHtml,
  buildTestReceiptOrder
} from "./receipt.js?v=5";

/* ==========================================================================
   Local Storage Keys (browser-local Printed markers & per-device Auto-Print)
   ========================================================================== */
const PRINTED_STORAGE_KEY = "nalam_billing_printed_v1";
const AUTOPRINT_STORAGE_KEY = "nalam_billing_autoprint_v1";

/* ==========================================================================
   Device Detection (Smart per-device Auto-Print default)
   ========================================================================== */
function isMobileOrTabletDevice() {
  if (typeof navigator === "undefined") return false;
  if (navigator.userAgentData && navigator.userAgentData.mobile === true) return true;
  const ua = navigator.userAgent || "";
  if (/android|iphone|ipad|ipod|mobile|tablet|silk|kindle|playbook|opera mini|iemobile/i.test(ua)) {
    return true;
  }
  const touchPoints = navigator.maxTouchPoints || 0;
  // iPadOS Desktop Mode reports Macintosh + touchPoints > 1
  if (navigator.platform === "MacIntel" && touchPoints > 1) return true;
  // Android phones in Desktop Mode strip "Mobile"/"Android" but retain coarse touch + small screen
  const coarsePointer =
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(pointer: coarse)").matches;
  const minScreenDim =
    typeof window !== "undefined" && window.screen
      ? Math.min(window.screen.width || 9999, window.screen.height || 9999)
      : 9999;
  if (coarsePointer && touchPoints > 0 && minScreenDim <= 900) return true;
  return false;
}

function loadAutoPrintPreference(isMobileDevice) {
  if (isMobileDevice) return false;
  try {
    const saved = localStorage.getItem(AUTOPRINT_STORAGE_KEY);
    if (saved === "false") return false;
    if (saved === "true") return true;
  } catch {
    // Ignore storage access restrictions
  }
  return true; // Default ON on desktop/laptop
}

function saveAutoPrintPreference(enabled) {
  try {
    localStorage.setItem(AUTOPRINT_STORAGE_KEY, enabled ? "true" : "false");
  } catch {
    // Ignore storage access restrictions
  }
}

/* ==========================================================================
   Application State
   ========================================================================== */
let db = null;
let settings = { ...DEFAULT_SETTINGS };
let upiConfig = { ...DEFAULT_UPI_CONFIG };
// In-memory cache of last printed proof per orderId (reduces redundant reads; verified vs Firestore when online)
const lastProofCache = new Map();

let todayDateKey = getLocalDateKey(new Date());
let activeViewDateKey = todayDateKey; // Today, Yesterday, or any custom YYYY-MM-DD

// Always-on Today live monitor (keeps Auto-Print active even while viewing past dates)
const todayOrdersMap = new Map();
const todayKnownIds = new Set();
let todayInitialLoaded = false;
let unsubscribeToday = null;
let midnightTimerId = null;

// Separate read-only history viewer listener (never feeds Auto-Print)
const historyOrdersMap = new Map();
let unsubscribeHistory = null;

// Per-device Auto-Print anti-flood engine
const isMobileDevice = isMobileOrTabletDevice();
let autoPrintEnabled = loadAutoPrintPreference(isMobileDevice);
let autoPrintArmedAtMs = autoPrintEnabled ? Date.now() : 0;
// Generous 10-min skew/age window prevents phone-vs-laptop clock drift from silently dropping
// new live orders, while still blocking stale offline backlogs (>10 min old) from flooding paper.
const CLOCK_SKEW_TOLERANCE_MS = 10 * 60 * 1000;
const MAX_AUTO_PRINT_AGE_MS = 10 * 60 * 1000;
const printQueue = [];
const autoPrintSkippedPlatformIds = new Set();
let isPrinting = false;
let releaseLockTimerId = null;
let activePrintCleanup = null;
let toastTimerId = null;

// In-memory diagnostics log (shown inside Settings)
const MAX_DIAG_ENTRIES = 25;
const diagLogs = [];

// Currently open Customize Bill order
let customizingOrderId = null;
let customizingOriginalDate = null;

// Browser-local printed receipt tracker: { [orderId]: { printedAt, fingerprint } }
let printedMap = loadPrintedMap();

/* ==========================================================================
   DOM References
   ========================================================================== */
const el = {
  brandMark: document.getElementById("brandMark"),
  headerShopName: document.getElementById("headerShopName"),
  connDot: document.getElementById("connDot"),
  connLabel: document.getElementById("connLabel"),

  autoPrintPill: document.getElementById("autoPrintPill"),
  autoPrintToggle: document.getElementById("autoPrintToggle"),
  autoPrintLabel: document.getElementById("autoPrintLabel"),
  btnOpenSettings: document.getElementById("btnOpenSettings"),

  btnDateToday: document.getElementById("btnDateToday"),
  btnDateYesterday: document.getElementById("btnDateYesterday"),
  customDateInput: document.getElementById("customDateInput"),
  orderSearchInput: document.getElementById("orderSearchInput"),
  btnClearSearch: document.getElementById("btnClearSearch"),

  statViewingDate: document.getElementById("statViewingDate"),
  statTotal: document.getElementById("statTotal"),
  statLive: document.getElementById("statLive"),
  statCompleted: document.getElementById("statCompleted"),
  statEditedWrap: document.getElementById("statEditedWrap"),
  statEdited: document.getElementById("statEdited"),
  statQueueWrap: document.getElementById("statQueueWrap"),
  statQueue: document.getElementById("statQueue"),
  todayWatchHint: document.getElementById("todayWatchHint"),

  firebaseErrorBanner: document.getElementById("firebaseErrorBanner"),
  autoPrintAwayBanner: document.getElementById("autoPrintAwayBanner"),
  ordersGrid: document.getElementById("ordersGrid"),
  emptyState: document.getElementById("emptyState"),
  emptyTitle: document.getElementById("emptyTitle"),
  emptyDesc: document.getElementById("emptyDesc"),

  // Customize modal
  customizeModal: document.getElementById("customizeModal"),
  customizeTitle: document.getElementById("customizeTitle"),
  btnCloseCustomize: document.getElementById("btnCloseCustomize"),
  btnCancelCustomize: document.getElementById("btnCancelCustomize"),
  btnPrintCustomized: document.getElementById("btnPrintCustomized"),
  btnResetOriginalTime: document.getElementById("btnResetOriginalTime"),
  custDateInput: document.getElementById("custDateInput"),
  custTimeInput: document.getElementById("custTimeInput"),
  custSubItemsToggle: document.getElementById("custSubItemsToggle"),
  custUpiQrToggle: document.getElementById("custUpiQrToggle"),
  custUpiQrDesc: document.getElementById("custUpiQrDesc"),
  customizePreview: document.getElementById("customizePreview"),

  // Settings modal
  settingsModal: document.getElementById("settingsModal"),
  settingsForm: document.getElementById("settingsForm"),
  btnCloseSettings: document.getElementById("btnCloseSettings"),
  btnCancelSettings: document.getElementById("btnCancelSettings"),
  btnTestPrint: document.getElementById("btnTestPrint"),
  btnSaveSettings: document.getElementById("btnSaveSettings"),
  setShopName: document.getElementById("setShopName"),
  setShopAddress: document.getElementById("setShopAddress"),
  setFooterText: document.getElementById("setFooterText"),
  setShowSubItems: document.getElementById("setShowSubItems"),
  btnClearDiagLog: document.getElementById("btnClearDiagLog"),
  diagMeta: document.getElementById("diagMeta"),
  diagLogList: document.getElementById("diagLogList"),

  toast: document.getElementById("toast"),
  printArea: document.getElementById("printArea")
};

/* ==========================================================================
   Diagnostics Log Helpers (Settings modal + Browser Console)
   ========================================================================== */
function recordDiag(level, message) {
  const now = new Date();
  const timeStr = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
  diagLogs.unshift({ time: timeStr, level, message });
  if (diagLogs.length > MAX_DIAG_ENTRIES) {
    diagLogs.length = MAX_DIAG_ENTRIES;
  }
  const consoleFn = level === "error" ? console.error : level === "skip" ? console.warn : console.info;
  consoleFn(`[NCB Auto-Print ${timeStr}] ${message}`);
  if (!el.settingsModal.classList.contains("hidden")) {
    renderDiagnostics();
  }
}

function renderDiagnostics() {
  if (!el.diagMeta || !el.diagLogList) return;
  const modeLabel = isMobileDevice ? "Mobile/Tablet (Auto-Print locked OFF)" : "Desktop/Laptop";
  const armedLabel =
    autoPrintEnabled && autoPrintArmedAtMs > 0
      ? formatReceiptTime(new Date(autoPrintArmedAtMs))
      : "—";
  el.diagMeta.textContent = `Device: ${modeLabel} • Today synced: ${todayOrdersMap.size} • Armed: ${armedLabel} • Skew/age guard: 10m`;

  if (diagLogs.length === 0) {
    el.diagLogList.innerHTML = `<div class="diag-empty">No events recorded yet.</div>`;
    return;
  }
  el.diagLogList.innerHTML = diagLogs
    .map(
      (entry) =>
        `<div class="diag-entry ${escapeHtml(entry.level)}">[${escapeHtml(entry.time)}] ${escapeHtml(entry.message)}</div>`
    )
    .join("");
}

function syncAutoPrintUI() {
  el.autoPrintToggle.checked = autoPrintEnabled;
  el.autoPrintToggle.disabled = isMobileDevice;
  el.autoPrintPill.classList.toggle("active", autoPrintEnabled);
  el.autoPrintPill.classList.toggle("disabled-mobile", isMobileDevice);
  el.autoPrintLabel.textContent = isMobileDevice
    ? "Auto-Print: OFF (Mobile)"
    : autoPrintEnabled
      ? "Auto-Print: ON"
      : "Auto-Print: OFF";
}

/* ==========================================================================
   Initialization
   ========================================================================== */
function init() {
  syncAutoPrintUI();
  applyBranding();
  syncDateButtonsUI();
  bindEvents();
  recordDiag(
    "info",
    isMobileDevice
      ? "Initialized on mobile/tablet — Auto-Print forced OFF; manual Print runs synchronously."
      : `Initialized on desktop/laptop — Auto-Print default ${autoPrintEnabled ? "ON" : "OFF"}.`
  );

  try {
    const app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    subscribeSettings();
    subscribeUpiConfig();
    subscribeTodayOrders();
    scheduleMidnightRollover();
  } catch (err) {
    setConnectionStatus("error", "Firebase init failed");
    showFirebaseError(`Could not initialize Firebase: ${err?.message || err}`);
  }
}

/* ==========================================================================
   Date & Search Helpers
   ========================================================================== */
function getLocalDateKey(date) {
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const dd = String(date.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function getYesterdayDateKey() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return getLocalDateKey(d);
}

function getDayBoundsFromKey(dateKey) {
  const [y, m, d] = dateKey.split("-").map(Number);
  const start = new Date(y, m - 1, d, 0, 0, 0, 0);
  const end = new Date(y, m - 1, d, 23, 59, 59, 999);
  return { start, end };
}

function getDisplayDateLabel(dateKey) {
  if (dateKey === todayDateKey) return "Today";
  if (dateKey === getYesterdayDateKey()) return "Yesterday";
  const [y, m, d] = dateKey.split("-");
  return `${d}/${m}/${y}`;
}

function matchOrderSearch(order, rawQuery) {
  const q = String(rawQuery || "").trim().toLowerCase();
  if (!q) return { matched: true, exactRank: 0 };

  // Check 4-digit Zomato/Swiggy Platform Order ID first (before stripping prefixes)
  const platformId = sanitizePlatformOrderId(order?.platformOrderId);
  const rawStripped = q.replace(/^#/, "").trim();
  if (platformId && /^\d+$/.test(rawStripped)) {
    if (platformId === rawStripped) return { matched: true, exactRank: 0 };
    if (platformId.includes(rawStripped)) return { matched: true, exactRank: 1 };
  }

  const orderNum = Number(order.orderNumber) || 0;
  const formattedNcb = formatOrderNumber(orderNum).toLowerCase(); // e.g. ncb-003
  const formattedNs = `ns-${String(Math.trunc(orderNum > 0 ? orderNum : 0)).padStart(3, "0")}`; // legacy KDS prefix
  const compactQuery = q
    .replaceAll("#", "")
    .replaceAll("order", "")
    .replaceAll("ncb", "")
    .replaceAll("ns", "")
    .replaceAll("-", "")
    .replace(/\s+/g, "");

  if (/^\d+$/.test(compactQuery)) {
    const targetNum = parseInt(compactQuery, 10);
    const numStr = String(orderNum);
    const padded = numStr.padStart(3, "0");
    if (orderNum === targetNum) return { matched: true, exactRank: 0 };
    // Leading zeros (e.g. "012", "05") match padded prefix only, avoiding false hits like "105"
    if (compactQuery.startsWith("0")) {
      return padded.startsWith(compactQuery)
        ? { matched: true, exactRank: 1 }
        : { matched: false, exactRank: 99 };
    }
    if (numStr.includes(compactQuery) || padded.includes(compactQuery)) {
      return { matched: true, exactRank: 1 };
    }
    return { matched: false, exactRank: 99 };
  }

  const normalizedQ = q.replaceAll("-", "").replace(/\s+/g, "");
  if (
    formattedNcb.includes(q) ||
    formattedNcb.replaceAll("-", "").includes(normalizedQ) ||
    formattedNs.includes(q) ||
    formattedNs.replaceAll("-", "").includes(normalizedQ)
  ) {
    return { matched: true, exactRank: 0 };
  }
  return { matched: false, exactRank: 99 };
}

/* ==========================================================================
   Printed State Persistence (Browser-local with Edited-After-Print detection)
   ========================================================================== */
function loadPrintedMap() {
  try {
    const raw = localStorage.getItem(PRINTED_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function savePrintedMap() {
  try {
    const keys = Object.keys(printedMap);
    if (keys.length > 3000) {
      const cutoffMs = Date.now() - 90 * 24 * 60 * 60 * 1000;
      const pruned = {};
      for (const k of keys) {
        const entry = printedMap[k];
        if (entry && (Number(entry.printedAt) || 0) >= cutoffMs) {
          pruned[k] = entry;
        }
      }
      printedMap = pruned;
    }
    localStorage.setItem(PRINTED_STORAGE_KEY, JSON.stringify(printedMap));
  } catch {
    // Ignore quota errors on restricted browsing modes
  }
}

function markOrderPrinted(order) {
  if (!order || !order.orderId || order.orderId === "TEST_PRINT") return;
  printedMap[order.orderId] = {
    printedAt: Date.now(),
    fingerprint: computeOrderPrintFingerprint(order)
  };
  savePrintedMap();
}

function getPrintState(order) {
  const entry = printedMap[order?.orderId];
  if (!entry) return { printed: false, editedAfterPrint: false };
  const currentFp = computeOrderPrintFingerprint(order);
  const editedAfterPrint =
    typeof entry === "object" && entry.fingerprint
      ? entry.fingerprint !== currentFp
      : false;
  return { printed: true, editedAfterPrint };
}

/* ==========================================================================
   Firestore Listeners (STRICT READ-ONLY on `orders`)
   ========================================================================== */
function normalizeOrderDoc(docSnap) {
  const data = docSnap.data() || {};
  return {
    ...data,
    orderId: data.orderId && String(data.orderId).trim() ? String(data.orderId) : docSnap.id
  };
}

function subscribeSettings() {
  const settingsRef = doc(db, SETTINGS_COLLECTION, SETTINGS_DOC_ID);
  onSnapshot(
    settingsRef,
    (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data() || {};
        settings = {
          shopName: String(data.shopName ?? DEFAULT_SETTINGS.shopName).trim() || DEFAULT_SETTINGS.shopName,
          shopAddress:
            data.shopAddress !== undefined ? String(data.shopAddress) : DEFAULT_SETTINGS.shopAddress,
          footerText: data.footerText !== undefined ? String(data.footerText) : "",
          showComboSubItems: Boolean(data.showComboSubItems)
        };
      } else {
        settings = { ...DEFAULT_SETTINGS };
      }
      applyBranding();
      renderOrdersView();
      if (!el.customizeModal.classList.contains("hidden")) {
        refreshCustomizePreview();
      }
    },
    (err) => {
      console.warn("Settings listener warning:", err);
      // Do not block viewing/printing orders if settings doc rules aren't configured yet
    }
  );
}

/**
 * STRICT READ-ONLY subscription to `app_settings/upi_config`.
 * - Falls back to DEFAULT_UPI_CONFIG only when the doc does not exist yet.
 * - If doc exists with blank/invalid UPI ID, keeps exact raw value so broken QR hides cleanly.
 */
function subscribeUpiConfig() {
  const upiRef = doc(db, UPI_CONFIG_COLLECTION, UPI_CONFIG_DOC_ID);
  onSnapshot(
    upiRef,
    (snapshot) => {
      if (snapshot.exists()) {
        const data = snapshot.data() || {};
        upiConfig = {
          upiId: String(data.upiId ?? "").trim(),
          upiPayeeName: String(data.upiPayeeName ?? "").trim() || DEFAULT_UPI_CONFIG.upiPayeeName
        };
      } else {
        upiConfig = { ...DEFAULT_UPI_CONFIG };
      }
      if (!el.customizeModal.classList.contains("hidden")) {
        refreshCustomizePreview();
      }
    },
    (err) => {
      console.warn("UPI config listener warning:", err);
    }
  );
}

function generateProofDocId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID().replaceAll("-", "");
  }
  return `prf_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Fire-and-forget deduplicated print proof writer strictly into `order_upi_proofs/{orderId}/logs`.
 * - Zero writes to `orders` or `app_settings/upi_config`.
 * - Fails gracefully on brief Wi-Fi drops without ever freezing thermal printing.
 */
async function recordUpiPrintProofSafely(order, amountPrinted, activeUpiSnapshot) {
  if (!db || !order || !order.orderId || order.orderId === "TEST_PRINT") return;
  const cleanUpiId = String(activeUpiSnapshot?.upiId ?? "").trim();
  const cleanPayee = String(activeUpiSnapshot?.upiPayeeName ?? "").trim() || DEFAULT_UPI_CONFIG.upiPayeeName;
  const safeAmt = Number(amountPrinted);
  if (!isValidUpiId(cleanUpiId) || !Number.isFinite(safeAmt) || safeAmt <= 0) return;

  try {
    const logsRef = collection(db, UPI_PROOFS_COLLECTION, order.orderId, "logs");
    let lastProof = lastProofCache.get(order.orderId) || null;
    try {
      const latestSnap = await Promise.race([
        getDocs(query(logsRef, orderBy("printedAt", "desc"), limit(1))),
        new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), 3000))
      ]);
      if (latestSnap && !latestSnap.empty) {
        lastProof = latestSnap.docs[0].data() || null;
        lastProofCache.set(order.orderId, lastProof);
      }
    } catch {
      // Fall back to in-memory cache if offline/slow
    }

    const printType = determineNextProofPrintType(lastProof, cleanUpiId, cleanPayee, safeAmt);
    if (!printType) {
      recordDiag("info", `UPI proof deduplicated (unchanged) for #${formatOrderNumber(order.orderNumber)}`);
      return;
    }

    const proofId = generateProofDocId();
    const safeOrderNum = Math.max(0, Math.trunc(Number(order.orderNumber) || 0));
    const printedAtIst = formatIstTimestampDisplay(new Date());
    const proofPayload = {
      id: proofId,
      orderId: String(order.orderId),
      orderNumber: safeOrderNum,
      upiId: cleanUpiId,
      upiPayeeName: cleanPayee,
      amountPrinted: Number(safeAmt.toFixed(2)),
      printType,
      printedAt: serverTimestamp(),
      printedAtIst
    };

    // Update cache optimistically so back-to-back identical reprints never double-log
    lastProofCache.set(order.orderId, {
      upiId: cleanUpiId,
      upiPayeeName: cleanPayee,
      amountPrinted: Number(safeAmt.toFixed(2)),
      printType
    });

    await setDoc(doc(logsRef, proofId), proofPayload);
    recordDiag("info", `UPI proof saved (${printType}) for #${formatOrderNumber(order.orderNumber)}`);
  } catch (err) {
    console.warn("Non-blocking UPI proof write warning:", err);
  }
}

function subscribeTodayOrders() {
  if (unsubscribeToday) {
    unsubscribeToday();
    unsubscribeToday = null;
  }

  todayOrdersMap.clear();
  todayKnownIds.clear();
  autoPrintSkippedPlatformIds.clear();
  todayInitialLoaded = false;

  const { start, end } = getDayBoundsFromKey(todayDateKey);
  const todayQuery = query(
    collection(db, ORDERS_COLLECTION),
    where("createdAt", ">=", Timestamp.fromDate(start)),
    where("createdAt", "<=", Timestamp.fromDate(end)),
    orderBy("createdAt", "desc")
  );

  setConnectionStatus("loading", "Syncing live orders...");

  unsubscribeToday = onSnapshot(
    todayQuery,
    (snapshot) => {
      hideFirebaseError();
      setConnectionStatus("online", "Live • Connected");

      const wasInitialLoad = !todayInitialLoaded;
      const changes = snapshot.docChanges();

      for (const change of changes) {
        const id = change.doc.id;
        if (change.type === "removed") {
          todayOrdersMap.delete(id);
          autoPrintSkippedPlatformIds.delete(id);
          removeFromPrintQueue(id);
          continue;
        }

        const order = normalizeOrderDoc(change.doc);
        todayOrdersMap.set(order.orderId, order);

        // If an order was switched out of Zomato/Swiggy into a counter channel, clear its skip marker
        const ordChannel = resolveOrderChannel(order);
        if (ordChannel !== "ZOMATO" && ordChannel !== "SWIGGY") {
          autoPrintSkippedPlatformIds.delete(id);
          autoPrintSkippedPlatformIds.delete(order.orderId);
        }

        if (wasInitialLoad) {
          // Silently seed all already-existing orders — NEVER auto-print on initial load
          todayKnownIds.add(id);
          todayKnownIds.add(order.orderId);
        } else if (change.type === "added" && !todayKnownIds.has(id) && !todayKnownIds.has(order.orderId)) {
          todayKnownIds.add(id);
          todayKnownIds.add(order.orderId);
          maybeQueueAutoPrint(order);
        }
      }

      if (wasInitialLoad) {
        todayInitialLoaded = true;
        recordDiag(
          "info",
          `Initial sync complete: seeded ${todayOrdersMap.size} existing order(s) (no auto-print).`
        );
      }

      // If Customize Bill modal is open for a Today order, refresh live preview smoothly
      if (customizingOrderId && activeViewDateKey === todayDateKey) {
        if (!todayOrdersMap.has(customizingOrderId)) {
          closeCustomizeModal();
          showToast("Order was deleted in KDS", "error");
        } else {
          refreshCustomizePreview();
        }
      }

      renderOrdersView();
    },
    (error) => {
      console.error("Today orders listener error:", error);
      setConnectionStatus("error", "Connection issue");
      showFirebaseError(formatFirestoreErrorMessage(error));
    }
  );
}

function subscribeHistoryOrders(dateKey) {
  if (unsubscribeHistory) {
    unsubscribeHistory();
    unsubscribeHistory = null;
  }
  historyOrdersMap.clear();

  if (dateKey === todayDateKey) {
    renderOrdersView();
    return;
  }

  const { start, end } = getDayBoundsFromKey(dateKey);
  const histQuery = query(
    collection(db, ORDERS_COLLECTION),
    where("createdAt", ">=", Timestamp.fromDate(start)),
    where("createdAt", "<=", Timestamp.fromDate(end)),
    orderBy("createdAt", "desc")
  );

  unsubscribeHistory = onSnapshot(
    histQuery,
    (snapshot) => {
      hideFirebaseError();
      for (const change of snapshot.docChanges()) {
        const id = change.doc.id;
        if (change.type === "removed") {
          historyOrdersMap.delete(id);
        } else {
          const order = normalizeOrderDoc(change.doc);
          historyOrdersMap.set(order.orderId, order);
        }
      }

      if (customizingOrderId && activeViewDateKey !== todayDateKey) {
        if (!historyOrdersMap.has(customizingOrderId)) {
          closeCustomizeModal();
          showToast("Order was deleted in KDS", "error");
        } else {
          refreshCustomizePreview();
        }
      }

      renderOrdersView();
    },
    (error) => {
      console.error("History orders listener error:", error);
      showFirebaseError(formatFirestoreErrorMessage(error));
    }
  );
}

function scheduleMidnightRollover() {
  if (midnightTimerId) clearTimeout(midnightTimerId);
  const now = new Date();
  const nextMidnight = new Date(
    now.getFullYear(),
    now.getMonth(),
    now.getDate() + 1,
    0,
    0,
    1,
    0
  );
  const delayMs = Math.max(1000, nextMidnight.getTime() - now.getTime());
  midnightTimerId = setTimeout(() => {
    const newToday = getLocalDateKey(new Date());
    const wasViewingToday = activeViewDateKey === todayDateKey;
    todayDateKey = newToday;
    if (autoPrintEnabled) {
      autoPrintArmedAtMs = Date.now();
    }
    if (wasViewingToday) {
      activeViewDateKey = newToday;
    }
    syncDateButtonsUI();
    subscribeTodayOrders();
    renderOrdersView();
    scheduleMidnightRollover();
  }, delayMs);
}

/* ==========================================================================
   Auto-Print Anti-Flood Guard & Shared Print Engine
   ========================================================================== */
function maybeQueueAutoPrint(order) {
  const orderLabel = `#${formatOrderNumber(order?.orderNumber)}`;
  if (isMobileDevice) {
    recordDiag("skip", `Skipped ${orderLabel}: mobile/tablet device.`);
    return;
  }
  if (!autoPrintEnabled) {
    recordDiag("skip", `Skipped ${orderLabel}: Auto-Print is OFF.`);
    return;
  }
  if (!todayInitialLoaded) {
    recordDiag("skip", `Skipped ${orderLabel}: initial sync not finished.`);
    return;
  }
  if (!order?.orderId) {
    recordDiag("skip", `Skipped order: missing orderId.`);
    return;
  }

  // Zomato/Swiggy orders never auto-print on thermal counter paper (log + neutral toast once per order)
  const channel = resolveOrderChannel(order);
  if (channel === "ZOMATO" || channel === "SWIGGY") {
    if (!autoPrintSkippedPlatformIds.has(order.orderId)) {
      autoPrintSkippedPlatformIds.add(order.orderId);
      const platformLabel = channel === "ZOMATO" ? "Zomato" : "Swiggy";
      recordDiag("info", `Auto-print skipped for ${orderLabel} (${platformLabel})`);
      showToast(`Auto-print skipped for ${orderLabel} (${platformLabel})`, "info");
    }
    return;
  }
  autoPrintSkippedPlatformIds.delete(order.orderId);

  if (printedMap[order.orderId]) {
    recordDiag("skip", `Skipped ${orderLabel}: already marked Printed.`);
    return;
  }
  if (computeBillSummary(order).activeItems.length === 0) {
    recordDiag("skip", `Skipped ${orderLabel}: 0 active billable items.`);
    showToast(`Skipped auto-print ${orderLabel} (no active items)`, "error");
    return;
  }

  const createdDate = toDateSafe(order.createdAt);
  const nowMs = Date.now();
  const createdMs = createdDate ? createdDate.getTime() : nowMs;
  const ageMs = nowMs - createdMs;

  // Anti-flood guard with generous 10m clock-skew tolerance so Android-vs-laptop drift
  // never silently drops a live order, while stale offline backlogs (>10m) stay silent.
  if (createdMs < autoPrintArmedAtMs - CLOCK_SKEW_TOLERANCE_MS) {
    const minsBefore = Math.max(1, Math.round((autoPrintArmedAtMs - createdMs) / 60_000));
    recordDiag("skip", `Skipped ${orderLabel}: timestamp ${minsBefore}m before Auto-Print armed (check phone/laptop clock).`);
    showToast(`Skipped auto-print ${orderLabel} (older than 10m / clock skew)`, "error");
    return;
  }
  if (ageMs > MAX_AUTO_PRINT_AGE_MS) {
    const ageMins = Math.max(1, Math.round(ageMs / 60_000));
    recordDiag("skip", `Skipped ${orderLabel}: stale backlog (${ageMins}m old).`);
    showToast(`Skipped auto-print ${orderLabel} (${ageMins}m old backlog)`, "error");
    return;
  }

  if (printQueue.some((job) => job.kind === "auto" && job.orderId === order.orderId)) {
    return;
  }

  printQueue.push({ kind: "auto", orderId: order.orderId });
  updateQueuePill();
  processPrintQueue();
}

function removeFromPrintQueue(orderId) {
  const idx = printQueue.findIndex((job) => job.orderId === orderId);
  if (idx !== -1) {
    printQueue.splice(idx, 1);
    updateQueuePill();
  }
}

function clearActivePrintWait() {
  if (activePrintCleanup) {
    window.removeEventListener("afterprint", activePrintCleanup);
    activePrintCleanup = null;
  }
  if (releaseLockTimerId) {
    clearTimeout(releaseLockTimerId);
    releaseLockTimerId = null;
  }
}

/**
 * Executes print immediately & synchronously (critical for mobile tap user-activation
 * AND immediate firing inside live Firestore snapshot callbacks even while minimized).
 * NEVER wipes #printArea on a short timer — only clears on `afterprint` or next print job.
 */
function executePrintNow({
  order,
  kind,
  overrideDate = null,
  showComboSubItems = null,
  showPaymentUpiQr = null,
  settingsOverride = null
}) {
  const isTest = kind === "test";
  if (!order) return;

  const summary = computeBillSummary(order);
  if (!isTest && summary.activeItems.length === 0) {
    showToast(`No active items to print for #${formatOrderNumber(order.orderNumber)}`, "error");
    return;
  }

  // Deduplicate any pending auto job if manually printing the same order
  if (!isTest && order.orderId) {
    const autoIdx = printQueue.findIndex((j) => j.kind === "auto" && j.orderId === order.orderId);
    if (autoIdx !== -1) printQueue.splice(autoIdx, 1);
  }

  clearActivePrintWait();

  const effectiveSettings = settingsOverride || settings;
  const effectiveSubItems =
    showComboSubItems === null ? Boolean(effectiveSettings.showComboSubItems) : Boolean(showComboSubItems);
  const effectiveShowQr =
    showPaymentUpiQr === null ? getDefaultShowUpiQr(order) : Boolean(showPaymentUpiQr);
  const upiSnapshot = { ...upiConfig };
  const willPrintQr =
    !isTest && effectiveShowQr && summary.grandTotal > 0 && isValidUpiId(upiSnapshot.upiId);

  el.printArea.innerHTML = renderThermalReceiptHtml({
    order,
    settings: effectiveSettings,
    overrideDate: kind === "auto" ? null : overrideDate,
    showComboSubItems: effectiveSubItems,
    showPaymentUpiQr: effectiveShowQr,
    upiConfig: upiSnapshot
  });

  // Synchronous layout flush so printArea is painted immediately before window.print()
  void el.printArea.offsetHeight;

  isPrinting = true;
  updateQueuePill();

  // Persist printed state strictly BEFORE window.print() so errors never cause infinite loops
  if (!isTest) {
    markOrderPrinted(order);
    renderOrdersView();
    // Non-blocking deduplicated UPI print proof log (ONLY on actual print trigger, never preview)
    if (willPrintQr) {
      void recordUpiPrintProofSafely(order, summary.grandTotal, upiSnapshot);
    }
  }

  const label = isTest ? "Test 3-Inch Print" : `#${formatOrderNumber(order.orderNumber)}`;
  const hiddenNote = document.visibilityState === "hidden" ? " (window minimized)" : "";
  if (kind === "auto") {
    showToast(`Auto-printing ${label}...`, "success");
    recordDiag("success", `Auto-printing ${label}${hiddenNote}`);
  } else {
    recordDiag("info", `Manual print triggered: ${label}`);
  }

  let released = false;
  const releaseLock = (clearDom) => {
    if (released) return;
    released = true;
    clearActivePrintWait();
    if (clearDom) {
      el.printArea.innerHTML = "";
    }
    setTimeout(() => {
      isPrinting = false;
      updateQueuePill();
      processPrintQueue();
    }, 250);
  };

  // Clear #printArea ONLY when browser finishes printing (`afterprint`), never on timeout
  const onAfterPrint = () => {
    releaseLock(true);
  };
  activePrintCleanup = onAfterPrint;
  window.addEventListener("afterprint", onAfterPrint, { once: true });

  // Non-wiping lock-release fallback protects queue if a browser omits `afterprint`,
  // without blanking out an open mobile print preview / PDF save sheet.
  releaseLockTimerId = setTimeout(() => {
    releaseLock(false);
  }, 5000);

  try {
    window.print();
  } catch (err) {
    recordDiag("error", `window.print() error on ${label}: ${err?.message || err}`);
    showToast(`Print failed for ${label}`, "error");
    releaseLock(false);
  }
}

function processPrintQueue() {
  if (isPrinting || printQueue.length === 0) return;

  const job = printQueue.shift();
  updateQueuePill();

  if (job.kind === "auto") {
    const orderToPrint = todayOrdersMap.get(job.orderId) || null;
    if (
      !orderToPrint ||
      printedMap[orderToPrint.orderId] ||
      computeBillSummary(orderToPrint).activeItems.length === 0
    ) {
      processPrintQueue();
      return;
    }
    executePrintNow({
      order: orderToPrint,
      kind: "auto",
      overrideDate: null,
      showComboSubItems: Boolean(settings.showComboSubItems)
    });
    return;
  }

  executePrintNow({
    order: job.orderSnapshot,
    kind: job.kind,
    overrideDate: job.overrideDate,
    showComboSubItems: job.showComboSubItems,
    settingsOverride: job.settingsOverride
  });
}

function updateQueuePill() {
  const pending = printQueue.length + (isPrinting ? 1 : 0);
  if (pending > 0 && printQueue.length > 0) {
    el.statQueueWrap.classList.remove("hidden");
    el.statQueue.textContent = String(printQueue.length);
  } else {
    el.statQueueWrap.classList.add("hidden");
  }
}

/* ==========================================================================
   Rendering UI
   ========================================================================== */
function applyBranding() {
  const name = settings.shopName || DEFAULT_SETTINGS.shopName;
  document.title = `${name} — Billing`;
  el.headerShopName.textContent = name;

  const words = name.trim().split(/\s+/).filter(Boolean);
  const initials =
    words.length >= 2
      ? words
          .slice(0, 3)
          .map((w) => w[0])
          .join("")
          .toUpperCase()
      : (name.slice(0, 3) || "NCB").toUpperCase();
  el.brandMark.textContent = initials;
}

function setConnectionStatus(state, label) {
  el.connDot.className = "conn-dot";
  if (state === "online") el.connDot.classList.add("online");
  if (state === "error") el.connDot.classList.add("error");
  el.connLabel.textContent = label;
}

function showFirebaseError(message) {
  el.firebaseErrorBanner.innerHTML = `<strong>Firebase Notice:</strong> ${escapeHtml(message)}`;
  el.firebaseErrorBanner.classList.remove("hidden");
}

function hideFirebaseError() {
  el.firebaseErrorBanner.classList.add("hidden");
}

function formatFirestoreErrorMessage(error) {
  const code = String(error?.code || "");
  if (code.includes("permission-denied")) {
    return "Permission denied by Firestore Security Rules. Please confirm your rules allow reading the `orders` collection (and read/write on `billing_web_settings/default`).";
  }
  return error?.message || "Unable to connect to Firestore.";
}

function syncDateButtonsUI() {
  const yKey = getYesterdayDateKey();
  el.btnDateToday.classList.toggle("active", activeViewDateKey === todayDateKey);
  el.btnDateYesterday.classList.toggle("active", activeViewDateKey === yKey);
  el.customDateInput.value = activeViewDateKey;
  el.statViewingDate.textContent = getDisplayDateLabel(activeViewDateKey);

  const viewingPastDate = activeViewDateKey !== todayDateKey;
  el.autoPrintAwayBanner.classList.toggle("hidden", !(autoPrintEnabled && viewingPastDate));
  el.todayWatchHint.textContent = autoPrintEnabled
    ? `Auto-Print armed • Watching Today's live orders`
    : "";
}

function getActiveOrdersMap() {
  return activeViewDateKey === todayDateKey ? todayOrdersMap : historyOrdersMap;
}

function renderOrdersView() {
  const sourceMap = getActiveOrdersMap();
  const allOrders = Array.from(sourceMap.values());
  const rawSearch = el.orderSearchInput.value || "";
  el.btnClearSearch.classList.toggle("hidden", rawSearch.trim().length === 0);

  let liveCount = 0;
  let completedCount = 0;
  let editedAfterPrintCount = 0;

  for (const ord of allOrders) {
    if (String(ord.status || "").toUpperCase() === "COMPLETED") {
      completedCount++;
    } else {
      liveCount++;
    }
    if (getPrintState(ord).editedAfterPrint) {
      editedAfterPrintCount++;
    }
  }

  el.statTotal.textContent = String(allOrders.length);
  el.statLive.textContent = String(liveCount);
  el.statCompleted.textContent = String(completedCount);
  el.statEditedWrap.classList.toggle("hidden", editedAfterPrintCount === 0);
  el.statEdited.textContent = String(editedAfterPrintCount);

  const filtered = [];
  for (const order of allOrders) {
    const m = matchOrderSearch(order, rawSearch);
    if (m.matched) {
      filtered.push({ order, exactRank: m.exactRank });
    }
  }

  filtered.sort((a, b) => {
    if (rawSearch.trim() && a.exactRank !== b.exactRank) {
      return a.exactRank - b.exactRank;
    }
    const ta = toDateSafe(a.order.createdAt)?.getTime() || 0;
    const tb = toDateSafe(b.order.createdAt)?.getTime() || 0;
    return tb - ta;
  });

  if (filtered.length === 0) {
    el.ordersGrid.innerHTML = "";
    el.emptyState.classList.remove("hidden");
    if (rawSearch.trim()) {
      el.emptyTitle.textContent = `No order matching "${rawSearch.trim()}"`;
      el.emptyDesc.textContent = `Try another order number or switch dates from ${getDisplayDateLabel(activeViewDateKey)}.`;
    } else if (activeViewDateKey === todayDateKey) {
      el.emptyTitle.textContent = "No orders placed today yet";
      el.emptyDesc.textContent = "As soon as Billing Admin places an order in the KDS app, it will appear here live.";
    } else {
      el.emptyTitle.textContent = `No orders on ${getDisplayDateLabel(activeViewDateKey)}`;
      el.emptyDesc.textContent = "Pick another date above to view or reprint historical bills.";
    }
    return;
  }

  el.emptyState.classList.add("hidden");
  el.ordersGrid.innerHTML = filtered.map(({ order }) => buildOrderCardHtml(order)).join("");
}

function getChannelBadgeMeta(channel) {
  switch (channel) {
    case "PARCEL":
      return { label: "Parcel", cls: "badge-ch-parcel" };
    case "NORMAL_DELIVERY":
      return { label: "Delivery", cls: "badge-ch-delivery" };
    case "ZOMATO":
      return { label: "Zomato", cls: "badge-ch-zomato" };
    case "SWIGGY":
      return { label: "Swiggy", cls: "badge-ch-swiggy" };
    default:
      return { label: "Dining", cls: "badge-ch-dining" };
  }
}

function buildOrderCardHtml(order) {
  const created = toDateSafe(order.createdAt);
  const dateStr = created ? formatReceiptDate(created) : "--/--/----";
  const timeStr = created ? formatReceiptTime(created) : "--:--";
  const isCompleted = String(order.status || "").toUpperCase() === "COMPLETED";
  const summary = computeBillSummary(order);
  const printState = getPrintState(order);

  const cardClasses = ["order-card"];
  cardClasses.push(isCompleted ? "status-completed" : "status-live");
  if (printState.editedAfterPrint) cardClasses.push("edited-after-print");

  // Screen-only channel & 4-digit platform ID badges (never printed on 80mm thermal paper)
  const channelMeta = getChannelBadgeMeta(summary.channel);
  const cleanPlatformId = sanitizePlatformOrderId(order?.platformOrderId);
  const badges = [];
  badges.push(`<span class="badge ${channelMeta.cls}">${escapeHtml(channelMeta.label)}</span>`);
  if ((summary.channel === "ZOMATO" || summary.channel === "SWIGGY") && cleanPlatformId) {
    badges.push(`<span class="badge badge-platform-id">#${escapeHtml(cleanPlatformId)}</span>`);
  }
  badges.push(
    isCompleted
      ? `<span class="badge badge-completed">&#10003; Completed</span>`
      : `<span class="badge badge-live">&#9679; Live</span>`
  );
  if (printState.printed) {
    badges.push(`<span class="badge badge-printed">&#10003; Printed</span>`);
  }
  if (printState.editedAfterPrint) {
    badges.push(`<span class="badge badge-edited-alert">&#9888; Edited</span>`);
  }

  const itemsHtml = summary.activeItems
    .map((item) => {
      const opt = String(item.flavor || "").trim();
      const label = opt ? `${item.name} (${opt})` : item.name;
      const qty = Math.max(0, Number(item.quantity) || 0);
      const val = qty * (Number(item.price) || 0);
      const subs = Array.isArray(item.subItems) ? item.subItems : [];
      const subHtml =
        settings.showComboSubItems && subs.length > 0
          ? `<div class="preview-subitems">${subs
              .map((s) => {
                const sOpt = String(s.flavor || "").trim();
                const sLabel = sOpt ? `${s.name} (${sOpt})` : s.name;
                return `&#8627; ${escapeHtml(sLabel)}`;
              })
              .join("<br />")}</div>`
          : "";
      return `
        <div>
          <div class="preview-row">
            <span class="preview-name">${escapeHtml(label)} <span class="preview-qty">&times;${qty}</span></span>
            <span class="preview-val">${formatMoney(val)}</span>
          </div>
          ${subHtml}
        </div>
      `;
    })
    .join("");

  const freeDrinkHtml = summary.freeDrinkName
    ? `<div class="preview-freebie"><span>&#127873; ${escapeHtml(summary.freeDrinkName)}</span><span>0.00</span></div>`
    : "";

  const pkgHtml =
    summary.packagingFee > 0
      ? `<div class="preview-pkg"><span>Packaging Fee</span><span>${formatMoney(summary.packagingFee)}</span></div>`
      : "";

  const delHtml = summary.showFreeDeliveryRow
    ? `<div class="preview-freebie"><span>Free Delivery</span><span>0.00</span></div>`
    : summary.deliveryFee > 0
      ? `<div class="preview-del"><span>Delivery Charge</span><span>${formatMoney(summary.deliveryFee)}</span></div>`
      : "";

  const extraHtml = summary.extraFeeLines
    .map(
      (line) =>
        `<div class="preview-extra"><span>${escapeHtml(line.name)}</span><span>${formatMoney(line.amount)}</span></div>`
    )
    .join("");

  const canceledHtml =
    summary.canceledItems.length > 0
      ? `<div class="preview-canceled">Excluded canceled: ${summary.canceledItems
          .map((c) => {
            const cOpt = String(c.flavor || "").trim();
            const cName = cOpt ? `${c.name} (${cOpt})` : c.name;
            return escapeHtml(`${cName} ×${c.quantity || 1}`);
          })
          .join(", ")}</div>`
      : "";

  const editedCallout = printState.editedAfterPrint
    ? `<div class="edited-callout">&#9888; Edited in KDS after last print &mdash; tap <strong>Reprint Updated</strong> for the latest bill.</div>`
    : "";

  const mismatchHtml = summary.hasTotalMismatch
    ? `<div class="order-mismatch">Note: Computed ₹${formatMoney(summary.grandTotal)} (stored ₹${formatMoney(summary.storedTotal)})</div>`
    : "";

  const printBtnClass = printState.editedAfterPrint
    ? "btn-warning"
    : printState.printed
      ? "btn-secondary"
      : "btn-primary";
  const printBtnText = printState.editedAfterPrint
    ? "&#128424; Reprint Updated"
    : printState.printed
      ? "&#128424; Reprint"
      : "&#128424; Print";

  const hasNoBillable = summary.activeItems.length === 0;
  return `
    <article class="${cardClasses.join(" ")}" data-order-id="${escapeHtml(order.orderId)}">
      <div class="order-card-head">
        <div>
          <div class="order-number">#${escapeHtml(formatOrderNumber(order.orderNumber))}</div>
          <div class="order-datetime">${escapeHtml(dateStr)} &bull; ${escapeHtml(timeStr)}</div>
        </div>
        <div class="badge-stack">${badges.join("")}</div>
      </div>

      ${editedCallout}

      <div class="order-items-preview">
        ${itemsHtml || `<div class="preview-name" style="color:var(--text-muted);">No billable active items</div>`}
        ${freeDrinkHtml}
        ${pkgHtml}
        ${delHtml}
        ${extraHtml}
        ${canceledHtml}
      </div>

      <div class="order-total-row">
        <span class="order-total-label">Total Bill</span>
        <span class="order-total-amount">&#8377;${formatMoney(summary.grandTotal)}</span>
      </div>
      ${mismatchHtml}

      <div class="order-card-actions">
        <button type="button" class="btn ${printBtnClass}" data-action="print" data-order-id="${escapeHtml(order.orderId)}" ${hasNoBillable ? "disabled" : ""}>
          ${printBtnText}
        </button>
        <button type="button" class="btn btn-secondary" data-action="customize" data-order-id="${escapeHtml(order.orderId)}">
          &#9998; Customize Bill
        </button>
      </div>
    </article>
  `;
}

/* ==========================================================================
   Customize Bill Modal
   ========================================================================== */
function syncBodyModalLock() {
  const anyOpen =
    !el.customizeModal.classList.contains("hidden") ||
    !el.settingsModal.classList.contains("hidden");
  document.body.classList.toggle("modal-open", anyOpen);
}

function openCustomizeModal(orderId) {
  const order = getActiveOrdersMap().get(orderId);
  if (!order) return;

  customizingOrderId = orderId;
  customizingOriginalDate = toDateSafe(order.createdAt) || new Date();

  el.customizeTitle.textContent = `Customize Bill — #${formatOrderNumber(order.orderNumber)}`;
  el.custDateInput.value = formatDateInputValue(customizingOriginalDate);
  el.custTimeInput.value = formatTimeInputValue(customizingOriginalDate);
  el.custSubItemsToggle.checked = Boolean(settings.showComboSubItems);
  el.custUpiQrToggle.checked = getDefaultShowUpiQr(order);

  refreshCustomizePreview();
  el.customizeModal.classList.remove("hidden");
  syncBodyModalLock();
  const bodyEl = el.customizeModal.querySelector(".modal-body");
  if (bodyEl) bodyEl.scrollTop = 0;
}

function closeCustomizeModal() {
  customizingOrderId = null;
  customizingOriginalDate = null;
  el.customizeModal.classList.add("hidden");
  syncBodyModalLock();
}

function refreshCustomizePreview() {
  if (!customizingOrderId) return;
  const order = getActiveOrdersMap().get(customizingOrderId);
  if (!order) return;

  const summary = computeBillSummary(order);
  el.btnPrintCustomized.disabled = summary.activeItems.length === 0;

  const canShowQr = summary.grandTotal > 0 && isValidUpiId(upiConfig.upiId);
  el.custUpiQrToggle.disabled = !canShowQr;
  if (!canShowQr) {
    el.custUpiQrDesc.textContent =
      summary.grandTotal <= 0
        ? "Auto-hidden because bill total is ₹0.00."
        : "Auto-hidden because active UPI ID is blank or invalid.";
  } else {
    el.custUpiQrDesc.textContent = `Encodes ₹${formatMoney(summary.grandTotal)} to ${upiConfig.upiId} (offline SVG).`;
  }

  const overrideDate = combineDateAndTimeInputs(
    el.custDateInput.value,
    el.custTimeInput.value,
    customizingOriginalDate
  );

  el.customizePreview.innerHTML = renderThermalReceiptHtml({
    order,
    settings,
    overrideDate,
    showComboSubItems: el.custSubItemsToggle.checked,
    showPaymentUpiQr: canShowQr && Boolean(el.custUpiQrToggle.checked),
    upiConfig
  });
}

/* ==========================================================================
   Settings Modal (Isolated `billing_web_settings/default` ONLY)
   ========================================================================== */
function openSettingsModal() {
  el.setShopName.value = settings.shopName || DEFAULT_SETTINGS.shopName;
  el.setShopAddress.value = settings.shopAddress ?? DEFAULT_SETTINGS.shopAddress;
  el.setFooterText.value = settings.footerText ?? "";
  el.setShowSubItems.checked = Boolean(settings.showComboSubItems);
  renderDiagnostics();
  el.settingsModal.classList.remove("hidden");
  syncBodyModalLock();
  const bodyEl = el.settingsModal.querySelector(".modal-body");
  if (bodyEl) bodyEl.scrollTop = 0;
}

function closeSettingsModal() {
  el.settingsModal.classList.add("hidden");
  syncBodyModalLock();
}

function readSettingsFormValues() {
  return {
    shopName: el.setShopName.value.trim() || DEFAULT_SETTINGS.shopName,
    shopAddress: el.setShopAddress.value.trim(),
    footerText: el.setFooterText.value.trim(),
    showComboSubItems: Boolean(el.setShowSubItems.checked)
  };
}

async function handleSaveSettings(event) {
  event.preventDefault();
  if (!db) {
    showToast("Firebase not connected", "error");
    return;
  }

  const nextSettings = readSettingsFormValues();
  el.btnSaveSettings.disabled = true;
  el.btnSaveSettings.textContent = "Saving...";

  try {
    // STRICT ISOLATION: writes ONLY to billing_web_settings/default
    const settingsRef = doc(db, SETTINGS_COLLECTION, SETTINGS_DOC_ID);
    await setDoc(
      settingsRef,
      {
        shopName: nextSettings.shopName,
        shopAddress: nextSettings.shopAddress,
        footerText: nextSettings.footerText,
        showComboSubItems: nextSettings.showComboSubItems,
        updatedAt: serverTimestamp()
      },
      { merge: true }
    );
    settings = { ...nextSettings };
    applyBranding();
    renderOrdersView();
    closeSettingsModal();
    showToast("Settings saved & synced across all laptops", "success");
  } catch (err) {
    console.error("Failed to save settings:", err);
    showToast(`Could not save settings: ${err?.message || "Permission denied"}`, "error");
  } finally {
    el.btnSaveSettings.disabled = false;
    el.btnSaveSettings.textContent = "Save Settings";
  }
}

/* ==========================================================================
   Toast Helper
   ========================================================================== */
function showToast(message, type = "info") {
  clearTimeout(toastTimerId);
  el.toast.textContent = message;
  const variant =
    type === "success" ? "success" : type === "error" ? "error" : type === "info" ? "info" : "";
  el.toast.className = `toast ${variant}`.trim();
  el.toast.classList.remove("hidden");
  toastTimerId = setTimeout(() => {
    el.toast.classList.add("hidden");
  }, 3200);
}

/* ==========================================================================
   Event Wiring
   ========================================================================== */
function switchActiveDate(nextDateKey) {
  if (!nextDateKey) return;
  activeViewDateKey = nextDateKey;
  syncDateButtonsUI();
  subscribeHistoryOrders(nextDateKey);
  renderOrdersView();
}

function bindEvents() {
  // Auto-Print toggle (per-device localStorage, locked OFF on mobile/tablet)
  el.autoPrintToggle.addEventListener("change", () => {
    if (isMobileDevice) {
      autoPrintEnabled = false;
      syncAutoPrintUI();
      showToast("Auto-Print is disabled on mobile/tablet — tap Print manually", "error");
      return;
    }

    const enabled = Boolean(el.autoPrintToggle.checked);
    autoPrintEnabled = enabled;
    saveAutoPrintPreference(enabled);
    syncAutoPrintUI();

    if (enabled) {
      autoPrintArmedAtMs = Date.now();
      // Ensure every existing order loaded so far is recorded as known (zero retroactive flood)
      for (const id of todayOrdersMap.keys()) {
        todayKnownIds.add(id);
      }
      recordDiag("info", "Auto-Print turned ON for this device.");
      showToast("Auto-Print ON — only new orders placed from now will print", "success");
    } else {
      autoPrintArmedAtMs = 0;
      recordDiag("info", "Auto-Print turned OFF for this device.");
      showToast("Auto-Print turned OFF on this device");
    }
    syncDateButtonsUI();
  });

  if (el.btnClearDiagLog) {
    el.btnClearDiagLog.addEventListener("click", () => {
      diagLogs.length = 0;
      renderDiagnostics();
    });
  }

  // Date Filters
  el.btnDateToday.addEventListener("click", () => switchActiveDate(todayDateKey));
  el.btnDateYesterday.addEventListener("click", () => switchActiveDate(getYesterdayDateKey()));
  el.customDateInput.addEventListener("change", () => {
    if (el.customDateInput.value) {
      switchActiveDate(el.customDateInput.value);
    }
  });

  // Order # Search
  el.orderSearchInput.addEventListener("input", renderOrdersView);
  el.btnClearSearch.addEventListener("click", () => {
    el.orderSearchInput.value = "";
    renderOrdersView();
    el.orderSearchInput.focus();
  });

  // Order Card Actions (event delegation)
  el.ordersGrid.addEventListener("click", (event) => {
    const btn = event.target.closest("button[data-action]");
    if (!btn) return;
    const action = btn.dataset.action;
    const orderId = btn.dataset.orderId;
    const order = getActiveOrdersMap().get(orderId);
    if (!order) return;

    if (action === "print") {
      executePrintNow({
        order,
        kind: "manual",
        overrideDate: null,
        showComboSubItems: Boolean(settings.showComboSubItems)
      });
    } else if (action === "customize") {
      openCustomizeModal(orderId);
    }
  });

  // Customize Bill Modal
  el.btnCloseCustomize.addEventListener("click", closeCustomizeModal);
  el.btnCancelCustomize.addEventListener("click", closeCustomizeModal);
  el.customizeModal.addEventListener("click", (e) => {
    if (e.target === el.customizeModal) closeCustomizeModal();
  });
  el.custDateInput.addEventListener("input", refreshCustomizePreview);
  el.custTimeInput.addEventListener("input", refreshCustomizePreview);
  el.custSubItemsToggle.addEventListener("change", refreshCustomizePreview);
  el.custUpiQrToggle.addEventListener("change", refreshCustomizePreview);
  el.btnResetOriginalTime.addEventListener("click", () => {
    if (!customizingOriginalDate) return;
    el.custDateInput.value = formatDateInputValue(customizingOriginalDate);
    el.custTimeInput.value = formatTimeInputValue(customizingOriginalDate);
    refreshCustomizePreview();
  });
  el.btnPrintCustomized.addEventListener("click", () => {
    if (!customizingOrderId) return;
    const order = getActiveOrdersMap().get(customizingOrderId);
    if (!order) return;

    const overrideDate = combineDateAndTimeInputs(
      el.custDateInput.value,
      el.custTimeInput.value,
      customizingOriginalDate
    );
    const showSubs = Boolean(el.custSubItemsToggle.checked);
    const showQr = !el.custUpiQrToggle.disabled && Boolean(el.custUpiQrToggle.checked);
    closeCustomizeModal();
    executePrintNow({
      order,
      kind: "manual",
      overrideDate,
      showComboSubItems: showSubs,
      showPaymentUpiQr: showQr
    });
  });

  // Settings Modal
  el.btnOpenSettings.addEventListener("click", openSettingsModal);
  el.btnCloseSettings.addEventListener("click", closeSettingsModal);
  el.btnCancelSettings.addEventListener("click", closeSettingsModal);
  el.settingsModal.addEventListener("click", (e) => {
    if (e.target === el.settingsModal) closeSettingsModal();
  });
  el.settingsForm.addEventListener("submit", handleSaveSettings);
  el.btnTestPrint.addEventListener("click", () => {
    const draftSettings = readSettingsFormValues();
    executePrintNow({
      order: buildTestReceiptOrder(),
      kind: "test",
      overrideDate: new Date(),
      showComboSubItems: draftSettings.showComboSubItems,
      settingsOverride: draftSettings
    });
  });

  // ESC closes open modals cleanly
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (!el.customizeModal.classList.contains("hidden")) closeCustomizeModal();
      if (!el.settingsModal.classList.contains("hidden")) closeSettingsModal();
    }
  });
}

init();
