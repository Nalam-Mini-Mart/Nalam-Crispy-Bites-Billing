/**
 * Firebase Web App configuration for Nalam Crispy Bites Billing Companion.
 * Project: nalam-snacks (same Firestore backend as E:\KDS Android app).
 *
 * SAFETY: app.js uses STRICT READ-ONLY access on `orders` and NEVER writes to
 * any KDS collection (`orders`, `menu_items`, `ledger_entries`, `monthly_targets`, `counters`).
 * Only isolated documents are written:
 *   - `billing_web_settings/default` (shop receipt settings & shared Auto-Print switch)
 *   - `billing_web_print_log/{orderId}` (synced `✓ Printed` status badges)
 */
export const firebaseConfig = {
  apiKey: "AIzaSyDMZ3a2PVaPAdDimhRZRa6p1arfCImS9wk",
  authDomain: "nalam-snacks.firebaseapp.com",
  projectId: "nalam-snacks",
  storageBucket: "nalam-snacks.firebasestorage.app",
  messagingSenderId: "369037675013",
  appId: "1:369037675013:web:2987fda1e9305314adaa6c"
};

export const FIREBASE_SDK_VERSION = "13.5.1";
export const ORDERS_COLLECTION = "orders";
export const SETTINGS_COLLECTION = "billing_web_settings";
export const SETTINGS_DOC_ID = "default";
export const PRINT_LOG_COLLECTION = "billing_web_print_log";
export const AGENT_STATUS_DOC_ID = "_agent_status";

export const DEFAULT_SETTINGS = Object.freeze({
  shopName: "Nalam Crispy Bites",
  shopAddress:
    "Plot No. 16, Bismillah Nagar, Muthalli Highroad, Near Shanthi Nagar, Hosur - 635109",
  footerText: "",
  showComboSubItems: false,
  autoPrintEnabled: true
});
