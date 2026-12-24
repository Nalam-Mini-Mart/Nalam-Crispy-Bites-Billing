import { initializeApp } from "https://www.gstatic.com/firebasejs/13.5.1/firebase-app.js";
import {
  getFirestore,
  collection,
  doc,
  query,
  where,
  orderBy,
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
  DEFAULT_SETTINGS
} from "./firebase-config.js";

import {
  escapeHtml,
  formatMoney,
  formatOrderNumber,
  toDateSafe,
  formatReceiptDate,
  formatReceiptTime,
  formatDateInputValue,
  formatTimeInputValue,
  combineDateAndTimeInputs,
  computeBillSummary,
  computeOrderPrintFingerprint,
  renderThermalReceiptHtml,
  buildTestReceiptOrder
} from "./receipt.js";

/* ==========================================================================
   Local Storage Keys (browser-local Printed markers only)
   ========================================================================== */
const PRINTED_STORAGE_KEY = "nalam_billing_printed_v1";

/* ==========================================================================
   Application State
   ========================================================================== */
let db = null;
let settings = { ...DEFAULT_SETTINGS };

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

// Auto-Print anti-flood engine (defaults ON, strictly guarded against initial-load & backlog floods)
let autoPrintEnabled = true;
let autoPrintArmedAtMs = Date.now();
const CLOCK_SKEW_TOLERANCE_MS = 60_000;
const MAX_AUTO_PRINT_AGE_MS = 5 * 60 * 1000; // Prevent long offline reconnect backlogs from flooding
const printQueue = [];
let isPrinting = false;
let toastTimerId = null;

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

  toast: document.getElementById("toast"),
  printArea: document.getElementById("printArea")
};

/* ==========================================================================
   Initialization
   ========================================================================== */
function init() {
  el.autoPrintToggle.checked = autoPrintEnabled;
  el.autoPrintPill.classList.toggle("active", autoPrintEnabled);
  el.autoPrintLabel.textContent = autoPrintEnabled ? "Auto-Print: ON" : "Auto-Print: OFF";
  applyBranding();
  syncDateButtonsUI();
  bindEvents();

  try {
    const app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    subscribeSettings();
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

function subscribeTodayOrders() {
  if (unsubscribeToday) {
    unsubscribeToday();
    unsubscribeToday = null;
  }

  todayOrdersMap.clear();
  todayKnownIds.clear();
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
          removeFromPrintQueue(id);
          continue;
        }

        const order = normalizeOrderDoc(change.doc);
        todayOrdersMap.set(order.orderId, order);

        if (wasInitialLoad) {
          // Silently seed all already-existing orders — NEVER auto-print on initial load
          todayKnownIds.add(order.orderId);
        } else if (change.type === "added" && !todayKnownIds.has(order.orderId)) {
          todayKnownIds.add(order.orderId);
          maybeQueueAutoPrint(order);
        }
      }

      if (wasInitialLoad) {
        todayInitialLoaded = true;
        autoPrintArmedAtMs = Math.max(autoPrintArmedAtMs, Date.now());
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
   Auto-Print Anti-Flood Guard & FIFO Print Queue
   ========================================================================== */
function maybeQueueAutoPrint(order) {
  if (!autoPrintEnabled) return;
  if (!todayInitialLoaded) return;
  if (!order?.orderId) return;
  if (printedMap[order.orderId]) return;

  const createdDate = toDateSafe(order.createdAt);
  const createdMs = createdDate ? createdDate.getTime() : Date.now();

  // Critical anti-flood guard: ignore orders created before Auto-Print was armed
  // or stale backlogs arriving after a long offline disconnect (> 5 min old)
  const ageMs = Date.now() - createdMs;
  if (createdMs < autoPrintArmedAtMs - CLOCK_SKEW_TOLERANCE_MS || ageMs > MAX_AUTO_PRINT_AGE_MS) {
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

function enqueueManualPrint({
  order,
  overrideDate = null,
  showComboSubItems = null,
  settingsOverride = null,
  isTest = false
}) {
  const targetId = order?.orderId || "TEST_PRINT";
  // If user manually clicks Print on an order waiting in the auto-print queue, drop the duplicate auto job
  if (!isTest && targetId) {
    const autoIdx = printQueue.findIndex((j) => j.kind === "auto" && j.orderId === targetId);
    if (autoIdx !== -1) printQueue.splice(autoIdx, 1);
  }
  printQueue.push({
    kind: isTest ? "test" : "manual",
    orderId: targetId,
    orderSnapshot: order,
    overrideDate,
    settingsOverride,
    showComboSubItems:
      showComboSubItems === null ? Boolean(settings.showComboSubItems) : Boolean(showComboSubItems)
  });
  updateQueuePill();
  processPrintQueue();
}

function processPrintQueue() {
  if (isPrinting || printQueue.length === 0) return;

  const job = printQueue.shift();
  updateQueuePill();

  let orderToPrint = null;
  if (job.kind === "auto") {
    orderToPrint = todayOrdersMap.get(job.orderId) || null;
    if (
      !orderToPrint ||
      printedMap[orderToPrint.orderId] ||
      computeBillSummary(orderToPrint).activeItems.length === 0
    ) {
      processPrintQueue();
      return;
    }
  } else {
    orderToPrint = job.orderSnapshot;
  }

  const effectiveSettings = job.settingsOverride || settings;
  const receiptHtml = renderThermalReceiptHtml({
    order: orderToPrint,
    settings: effectiveSettings,
    overrideDate: job.kind === "auto" ? null : job.overrideDate,
    showComboSubItems:
      job.kind === "auto" ? Boolean(effectiveSettings.showComboSubItems) : job.showComboSubItems
  });

  el.printArea.innerHTML = receiptHtml;
  isPrinting = true;

  if (job.kind !== "test") {
    markOrderPrinted(orderToPrint);
    renderOrdersView();
    if (job.kind === "auto") {
      showToast(`Auto-printing ${formatOrderNumber(orderToPrint.orderNumber)}...`, "success");
    }
  }

  let finished = false;
  let fallbackTimer = null;
  const finishJob = () => {
    if (finished) return;
    finished = true;
    window.removeEventListener("afterprint", finishJob);
    clearTimeout(fallbackTimer);
    el.printArea.innerHTML = "";
    setTimeout(() => {
      isPrinting = false;
      updateQueuePill();
      processPrintQueue();
    }, 300);
  };

  // Use direct setTimeout (not requestAnimationFrame) so minimized/background tabs still auto-print silently
  setTimeout(() => {
    window.addEventListener("afterprint", finishJob, { once: true });
    fallbackTimer = setTimeout(finishJob, 4000);
    try {
      window.print();
    } catch (err) {
      console.error("window.print error:", err);
      finishJob();
    }
  }, 60);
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

  const badges = [];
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

  const pkgHtml =
    summary.packagingFee > 0
      ? `<div class="preview-pkg"><span>Packaging Fee</span><span>${formatMoney(summary.packagingFee)}</span></div>`
      : "";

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
        ${pkgHtml}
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

  const overrideDate = combineDateAndTimeInputs(
    el.custDateInput.value,
    el.custTimeInput.value,
    customizingOriginalDate
  );

  el.customizePreview.innerHTML = renderThermalReceiptHtml({
    order,
    settings,
    overrideDate,
    showComboSubItems: el.custSubItemsToggle.checked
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
  el.toast.className = `toast ${type === "success" ? "success" : type === "error" ? "error" : ""}`;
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
  // Auto-Print toggle (strict anti-flood arm timestamp set on every OFF -> ON switch)
  el.autoPrintToggle.addEventListener("change", () => {
    const enabled = Boolean(el.autoPrintToggle.checked);
    autoPrintEnabled = enabled;
    el.autoPrintPill.classList.toggle("active", enabled);
    el.autoPrintLabel.textContent = enabled ? "Auto-Print: ON" : "Auto-Print: OFF";

    if (enabled) {
      autoPrintArmedAtMs = Date.now();
      // Ensure every existing order loaded so far is recorded as known (zero retroactive flood)
      for (const id of todayOrdersMap.keys()) {
        todayKnownIds.add(id);
      }
      showToast("Auto-Print ON — only new orders placed from now will print", "success");
    } else {
      showToast("Auto-Print turned OFF");
    }
    syncDateButtonsUI();
  });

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
      enqueueManualPrint({
        order,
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
    closeCustomizeModal();
    enqueueManualPrint({
      order,
      overrideDate,
      showComboSubItems: showSubs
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
    enqueueManualPrint({
      order: buildTestReceiptOrder(),
      overrideDate: new Date(),
      showComboSubItems: draftSettings.showComboSubItems,
      settingsOverride: draftSettings,
      isTest: true
    });
    showToast("Queued Test 3-Inch Print");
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
