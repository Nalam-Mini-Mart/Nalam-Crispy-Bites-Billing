/**
 * Firebase Web App configuration for Nalam Crispy Bites Billing Companion.
 * Project: nalam-snacks (same Firestore backend as E:\KDS Android app).
 *
 * SAFETY: app.js uses STRICT READ-ONLY access on `orders` and NEVER writes to
 * any KDS collection (`orders`, `menu_items`, `ledger_entries`, `monthly_targets`, `counters`).
 * Only the isolated document `billing_web_settings/default` is written when saving Settings.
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

// Read-only isolated UPI identity managed exclusively by Android Admin Dashboard (Owner PIN protected)
export const UPI_CONFIG_COLLECTION = "app_settings";
export const UPI_CONFIG_DOC_ID = "upi_config";

// Create-only immutable per-order print proofs (strictly separate from `orders`)
export const UPI_PROOFS_COLLECTION = "order_upi_proofs";

export const DEFAULT_UPI_CONFIG = Object.freeze({
  upiId: "Q545901581@ybl",
  upiPayeeName: "Nalam Crispy Bites"
});

// Future-proof VPA regex matching Android Phase 4 (allows letters & digits after '@')
export const UPI_ID_REGEX = /^[A-Za-z0-9._-]{2,256}@[A-Za-z0-9]{2,64}$/;

export function isValidUpiId(raw) {
  const candidate = String(raw ?? "").trim();
  if (!candidate || /\s/.test(candidate)) return false;
  return UPI_ID_REGEX.test(candidate);
}

export const DEFAULT_SETTINGS = Object.freeze({
  shopName: "Nalam Crispy Bites",
  shopAddress:
    "Plot No. 16, Bismillah Nagar, Muthalli Highroad, Near Shanthi Nagar, Hosur - 635109",
  footerText: "",
  showComboSubItems: false
});
