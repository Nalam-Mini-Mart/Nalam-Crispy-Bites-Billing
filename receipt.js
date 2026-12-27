/**
 * Shared 80mm Thermal Receipt calculation & rendering module.
 * Reused identically by:
 *   1. Actual thermal printout (#printArea)
 *   2. Customize Bill live preview modal
 *   3. Test 3-Inch Print in Settings
 */

import {
  DEFAULT_UPI_CONFIG,
  isValidUpiId
} from "./firebase-config.js?v=6";
import { renderQrSvg } from "./qr-offline.js?v=6";

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function formatMoney(amount) {
  const num = Number(amount);
  return (Number.isFinite(num) ? num : 0).toFixed(2);
}

export function formatOrderNumber(orderNumber) {
  const num = Number(orderNumber);
  if (!Number.isFinite(num) || num <= 0) return "NCB-000";
  return `NCB-${String(Math.trunc(num)).padStart(3, "0")}`;
}

/**
 * Canonical 5-channel resolution matching E:\KDS OrderChannel.fromRaw().
 * Legacy blank `orderType` safely resolves to PARCEL (if packagingCharge > 0) or DINING.
 */
export function resolveOrderChannel(order) {
  const raw = String(order?.orderType || "").trim().toUpperCase();
  const pkg = Number(order?.packagingCharge) || 0;
  if (raw === "DINING") return "DINING";
  if (raw === "PARCEL") return "PARCEL";
  if (raw === "NORMAL_DELIVERY" || raw === "DELIVERY") return "NORMAL_DELIVERY";
  if (raw === "ZOMATO") return "ZOMATO";
  if (raw === "SWIGGY") return "SWIGGY";
  return pkg > 0 ? "PARCEL" : "DINING";
}

export function sanitizePlatformOrderId(raw) {
  return String(raw ?? "").replace(/\D/g, "").slice(0, 4);
}

/**
 * Safely converts a Firestore Timestamp, Date, number, or serialized {seconds} object to Date.
 */
export function toDateSafe(value) {
  if (!value) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  if (typeof value.toDate === "function") {
    const d = value.toDate();
    return d instanceof Date && !Number.isNaN(d.getTime()) ? d : null;
  }
  if (typeof value.seconds === "number") {
    return new Date(value.seconds * 1000 + Math.floor((value.nanoseconds || 0) / 1e6));
  }
  if (typeof value === "number" || typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

export function formatReceiptDate(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const dd = String(d.getDate()).padStart(2, "0");
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const yyyy = d.getFullYear();
  return `${dd}/${mm}/${yyyy}`;
}

export function formatReceiptTime(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  let hours = d.getHours();
  const minutes = String(d.getMinutes()).padStart(2, "0");
  const period = hours >= 12 ? "pm" : "am";
  hours = hours % 12;
  if (hours === 0) hours = 12;
  return `${String(hours).padStart(2, "0")}:${minutes} ${period}`;
}

/**
 * Formats a Date strictly in IST (`Asia/Kolkata`) matching Android `IstDateUtils`.
 * Example: "27 Dec 2026, 12:15 PM IST"
 */
export function formatIstTimestampDisplay(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hour12: true
    }).formatToParts(d);
    const map = {};
    for (const p of parts) map[p.type] = p.value;
    const day = map.day || "01";
    const mon = map.month || "Jan";
    const year = map.year || "2026";
    const hour = map.hour || "12";
    const min = map.minute || "00";
    const dp = String(map.dayPeriod || "AM").toUpperCase();
    return `${day} ${mon} ${year}, ${hour}:${min} ${dp} IST`;
  } catch {
    // Manual UTC+05:30 fallback for minimal JS runtimes
    const istMs = d.getTime() + 330 * 60 * 1000;
    const ist = new Date(istMs);
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const dd = String(ist.getUTCDate()).padStart(2, "0");
    const mmm = months[ist.getUTCMonth()];
    const yyyy = ist.getUTCFullYear();
    let h = ist.getUTCHours();
    const min = String(ist.getUTCMinutes()).padStart(2, "0");
    const dp = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${dd} ${mmm} ${yyyy}, ${String(h).padStart(2, "0")}:${min} ${dp} IST`;
  }
}

export function getDefaultShowUpiQr(order) {
  const ch = resolveOrderChannel(order);
  return ch !== "ZOMATO" && ch !== "SWIGGY";
}

export function buildUpiPaymentUri(upiId, payeeName, amountRupees) {
  const cleanUpi = String(upiId ?? "").trim();
  const cleanPayee = String(payeeName ?? "").trim();
  const amt = Number(amountRupees);
  if (!isValidUpiId(cleanUpi) || !cleanPayee || !Number.isFinite(amt) || amt <= 0) {
    return "";
  }
  const pa = encodeURIComponent(cleanUpi);
  const pn = encodeURIComponent(cleanPayee);
  return `upi://pay?pa=${pa}&pn=${pn}&am=${amt.toFixed(2)}&cu=INR`;
}

/**
 * Exact smart reprint deduplication contract matching Android Phase 4 `UpiValidationHelper`:
 * - First QR print for order -> "INITIAL"
 * - Reprint with changed UPI ID or Payee Name -> "REPRINT_UPI_CHANGED"
 * - Reprint with changed amount -> "REPRINT_AMOUNT_CHANGED"
 * - Identical reprint -> null (skip duplicate logging!)
 */
export function determineNextProofPrintType(lastProof, nextUpiId, nextPayeeName, nextAmountPrinted) {
  if (!lastProof) return "INITIAL";
  const lastUpi = String(lastProof.upiId ?? "").trim().toLowerCase();
  const currUpi = String(nextUpiId ?? "").trim().toLowerCase();
  const lastPayee = String(lastProof.upiPayeeName ?? "").trim();
  const currPayee = String(nextPayeeName ?? "").trim();
  if (lastUpi !== currUpi || lastPayee !== currPayee) {
    return "REPRINT_UPI_CHANGED";
  }
  const lastAmt = Number(lastProof.amountPrinted) || 0;
  const currAmt = Number(nextAmountPrinted) || 0;
  if (Math.abs(lastAmt - currAmt) >= 0.005) {
    return "REPRINT_AMOUNT_CHANGED";
  }
  return null;
}

export function formatDateInputValue(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function formatTimeInputValue(date) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${min}`;
}

export function combineDateAndTimeInputs(dateStr, timeStr, fallbackDate) {
  const base = fallbackDate instanceof Date && !Number.isNaN(fallbackDate.getTime())
    ? new Date(fallbackDate.getTime())
    : new Date();
  const [y, m, d] = String(dateStr || "").split("-").map(Number);
  const [hh, mm] = String(timeStr || "").split(":").map(Number);
  if (y && m && d) {
    base.setFullYear(y, m - 1, d);
  }
  if (Number.isFinite(hh) && Number.isFinite(mm)) {
    base.setHours(hh, mm, 0, 0);
  }
  return base;
}

/**
 * Exact billing math matching E:\KDS:
 * - Excludes items with status === "canceled"
 * - Uses saved packagingCharge (falls back to 5.0 if missing on PARCEL order)
 * - Uses saved deliveryCharge (defaults to 0.0 on legacy orders missing the field)
 * - Includes checked Zomato/Swiggy customer extra fee charges (`customerCharge > 0` only on paper)
 * - Exposes Free Delivery (0.00) strictly for NORMAL_DELIVERY with deliveryFee <= 0
 * - Exposes Free Cold Drink (0.00) strictly for Direct Counter channels when enabled
 * - NEVER exposes any internal shop costs
 */
export function computeBillSummary(order) {
  const rawItems = Array.isArray(order?.items) ? order.items : [];
  const activeItems = [];
  const canceledItems = [];

  for (const item of rawItems) {
    if (!item) continue;
    if (String(item.status || "active").toLowerCase() === "canceled") {
      canceledItems.push(item);
    } else {
      activeItems.push(item);
    }
  }

  let itemsSubtotal = 0;
  for (const item of activeItems) {
    const qty = Math.max(0, Number(item.quantity) || 0);
    const rate = Number(item.price) || 0;
    itemsSubtotal += qty * rate;
  }

  const orderType = String(order?.orderType || "").toUpperCase();
  const channel = resolveOrderChannel(order);
  const isOnline = channel === "ZOMATO" || channel === "SWIGGY";

  const hasExplicitPkg = order?.packagingCharge !== undefined && order?.packagingCharge !== null;
  const parsedPkg = hasExplicitPkg ? Number(order.packagingCharge) : NaN;
  const packagingFee = Number.isFinite(parsedPkg)
    ? Math.max(0, parsedPkg)
    : (orderType === "PARCEL" ? 5 : 0);

  const hasExplicitDel = order?.deliveryCharge !== undefined && order?.deliveryCharge !== null;
  const parsedDel = hasExplicitDel ? Number(order.deliveryCharge) : NaN;
  const deliveryFee =
    channel === "NORMAL_DELIVERY" && Number.isFinite(parsedDel)
      ? Math.max(0, parsedDel)
      : (!isOnline && Number.isFinite(parsedDel) ? Math.max(0, parsedDel) : 0);

  // Zomato/Swiggy custom extra fees: include customerCharge in total, print ONLY when customerCharge > 0
  const rawExtraFees = isOnline && Array.isArray(order?.onlineExtraFees) ? order.onlineExtraFees : [];
  const extraFeeLines = [];
  let extraFeesCustomerTotal = 0;
  for (const fee of rawExtraFees) {
    if (!fee) continue;
    const charge = Number(fee.customerCharge);
    const cleanName = String(fee.name || "").trim();
    if (!Number.isFinite(charge) || charge <= 0 || !cleanName) continue;
    extraFeesCustomerTotal += charge;
    extraFeeLines.push({ name: cleanName, amount: charge });
  }

  const showFreeDeliveryRow = channel === "NORMAL_DELIVERY" && deliveryFee <= 0;
  const freeDrinkName =
    !isOnline && order?.freeDrinkEnabled === true
      ? String(order?.freeDrinkName || "").trim()
      : "";

  const grandTotal = itemsSubtotal + packagingFee + deliveryFee + extraFeesCustomerTotal;
  const storedTotal = Number(order?.totalAmount);
  const hasTotalMismatch =
    Number.isFinite(storedTotal) && Math.abs(grandTotal - storedTotal) > 0.01;

  return {
    activeItems,
    canceledItems,
    itemsSubtotal,
    packagingFee,
    deliveryFee,
    extraFeeLines,
    extraFeesCustomerTotal,
    showFreeDeliveryRow,
    freeDrinkName,
    grandTotal,
    storedTotal: Number.isFinite(storedTotal) ? storedTotal : grandTotal,
    hasTotalMismatch,
    orderType,
    channel,
    isOnline
  };
}

/**
 * Computes a deterministic fingerprint of ONLY the printable bill content.
 * Editing internal shop costs (`packagingCostSnapshot`, `deliveryCostSnapshot`,
 * `freeDrinkCostSnapshot`, `onlineExtraFees[].shopCost`) NEVER triggers a false "Edited After Print".
 */
export function computeOrderPrintFingerprint(order) {
  const summary = computeBillSummary(order);
  const normalizedItems = summary.activeItems.map((item) => {
    const subs = Array.isArray(item.subItems)
      ? item.subItems.map((sub) => ({
          n: String(sub?.name || ""),
          f: String(sub?.flavor || "")
        }))
      : [];
    return {
      id: String(item.menuItemId || ""),
      n: String(item.name || ""),
      f: String(item.flavor || ""),
      q: Number(item.quantity) || 0,
      p: formatMoney(item.price),
      s: subs
    };
  });

  const normalizedExtra = summary.extraFeeLines.map((line) => ({
    n: line.name,
    c: formatMoney(line.amount)
  }));

  return JSON.stringify({
    pkg: formatMoney(summary.packagingFee),
    del: formatMoney(summary.deliveryFee),
    freeDel: summary.showFreeDeliveryRow ? 1 : 0,
    drink: summary.freeDrinkName,
    extra: normalizedExtra,
    tot: formatMoney(summary.grandTotal),
    items: normalizedItems
  });
}

function buildProductDisplayName(item) {
  const name = String(item?.name || "Item").trim();
  const opt = String(item?.flavor || "").trim();
  return opt ? `${name} (${opt})` : name;
}

/**
 * Returns safe escaped HTML for a crisp 80mm (72mm printable) thermal receipt.
 */
export function renderThermalReceiptHtml({
  order,
  settings,
  overrideDate = null,
  showComboSubItems = false,
  showPaymentUpiQr = null,
  upiConfig = DEFAULT_UPI_CONFIG
}) {
  const shopName = String(settings?.shopName || "Nalam Crispy Bites").trim() || "Nalam Crispy Bites";
  const shopAddress = String(settings?.shopAddress || "").trim();
  const footerText = String(settings?.footerText || "").trim();

  const createdDate = toDateSafe(order?.createdAt) || new Date();
  const printDate = overrideDate instanceof Date && !Number.isNaN(overrideDate.getTime())
    ? overrideDate
    : createdDate;

  const orderNoLabel = formatOrderNumber(order?.orderNumber);
  const summary = computeBillSummary(order);

  let rowsHtml = "";
  summary.activeItems.forEach((item, index) => {
    const qty = Math.max(0, Number(item.quantity) || 0);
    const rate = Number(item.price) || 0;
    const value = qty * rate;
    const productName = escapeHtml(buildProductDisplayName(item));
    const subItems = Array.isArray(item.subItems) ? item.subItems : [];

    rowsHtml += `
      <tr>
        <td class="rcpt-col-sno">${index + 1}</td>
        <td class="rcpt-col-prod">${productName}</td>
        <td class="rcpt-col-qty">${qty}</td>
        <td class="rcpt-col-rate">${formatMoney(rate)}</td>
        <td class="rcpt-col-val">${formatMoney(value)}</td>
      </tr>
    `;

    if (showComboSubItems && subItems.length > 0) {
      const subLines = subItems
        .map((sub) => {
          const sName = String(sub?.name || "").trim();
          const sOpt = String(sub?.flavor || "").trim();
          const label = sOpt ? `${sName} (${sOpt})` : sName;
          return `<div class="rcpt-subitem-line">&#8627; ${escapeHtml(label)}</div>`;
        })
        .join("");

      rowsHtml += `
        <tr>
          <td class="rcpt-col-sno"></td>
          <td class="rcpt-subitems-cell" colspan="4">${subLines}</td>
        </tr>
      `;
    }
  });

  if (summary.freeDrinkName) {
    rowsHtml += `
      <tr class="rcpt-freebie-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">${escapeHtml(summary.freeDrinkName)}</td>
        <td class="rcpt-col-val">0.00</td>
      </tr>
    `;
  }

  if (summary.packagingFee > 0) {
    rowsHtml += `
      <tr class="rcpt-pkg-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">Packaging Fee</td>
        <td class="rcpt-col-val">${formatMoney(summary.packagingFee)}</td>
      </tr>
    `;
  }

  if (summary.showFreeDeliveryRow) {
    rowsHtml += `
      <tr class="rcpt-freebie-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">Free Delivery</td>
        <td class="rcpt-col-val">0.00</td>
      </tr>
    `;
  } else if (summary.deliveryFee > 0) {
    rowsHtml += `
      <tr class="rcpt-pkg-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">Delivery Charge</td>
        <td class="rcpt-col-val">${formatMoney(summary.deliveryFee)}</td>
      </tr>
    `;
  }

  for (const extra of summary.extraFeeLines) {
    rowsHtml += `
      <tr class="rcpt-pkg-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">${escapeHtml(extra.name)}</td>
        <td class="rcpt-col-val">${formatMoney(extra.amount)}</td>
      </tr>
    `;
  }

  // Dynamic 100% Offline UPI QR block (hidden cleanly when disabled, invalid UPI ID, or total <= 0)
  const wantQr = showPaymentUpiQr === null ? getDefaultShowUpiQr(order) : Boolean(showPaymentUpiQr);
  const activeUpiId = String(upiConfig?.upiId ?? "").trim();
  const activePayeeName = String(upiConfig?.upiPayeeName ?? "").trim() || shopName;
  const upiUri =
    wantQr && summary.grandTotal > 0 && isValidUpiId(activeUpiId)
      ? buildUpiPaymentUri(activeUpiId, activePayeeName, summary.grandTotal)
      : "";
  const qrSvg = upiUri ? renderQrSvg(upiUri, { pixelSize: 84, quietZone: 2 }) : "";

  const isShortSingleLineFooter = Boolean(
    footerText && !/\r?\n/.test(footerText) && footerText.length <= 42
  );

  let bottomSectionHtml = "";
  if (qrSvg) {
    const inlineFooterHtml = isShortSingleLineFooter
      ? `<div class="rcpt-side-footer">${escapeHtml(footerText)}</div>`
      : "";
    const belowFooterHtml =
      footerText && !isShortSingleLineFooter
        ? `<hr class="rcpt-divider" /><div class="rcpt-footer">${escapeHtml(footerText)}</div>`
        : "";
    // Pure #000000 inline arched ribbon swoosh pointing from "Scan & Pay via UPI" to the 22mm QR (203 DPI safe)
    const qrArrowSvg =
      `<svg class="rcpt-qr-arrow" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 76 24" aria-hidden="true">` +
      `<path d="M73.0,12.2 C56.0,1.5 32.0,1.8 15.0,10.6 Q17.5,6.2 18.2,4.4 L1.8,15.6 L20.4,21.8 Q17.6,17.8 15.8,15.2 C33.5,6.6 55.5,6.5 71.5,14.3 Q74.2,14.4 73.0,12.2 Z" fill="#000000"/>` +
      `</svg>`;
    bottomSectionHtml = `
      <div class="rcpt-side-bottom">
        <div class="rcpt-side-qr">${qrSvg}</div>
        <div class="rcpt-side-right">
          <div class="rcpt-total-row rcpt-total-side">Total : ${formatMoney(summary.grandTotal)}</div>
          <div class="rcpt-side-upi">
            <div class="rcpt-scan-row">
              ${qrArrowSvg}
              <div class="rcpt-upi-caption">Scan &amp; Pay via UPI</div>
            </div>
            <div class="rcpt-upi-id">UPI: ${escapeHtml(activeUpiId)}</div>
          </div>
          ${inlineFooterHtml}
        </div>
      </div>
      ${belowFooterHtml}
    `;
  } else {
    const fallbackFooterHtml = footerText
      ? `<hr class="rcpt-divider" /><div class="rcpt-footer">${escapeHtml(footerText)}</div>`
      : "";
    bottomSectionHtml = `
      <div class="rcpt-total-row">Total : ${formatMoney(summary.grandTotal)}</div>
      ${fallbackFooterHtml}
    `;
  }

  const addressHtml = shopAddress
    ? `<p class="rcpt-shop-address">${escapeHtml(shopAddress)}</p>`
    : "";

  return `
    <div class="thermal-receipt">
      <div class="rcpt-shop-name">${escapeHtml(shopName)}</div>
      ${addressHtml}
      <hr class="rcpt-divider" />
      <div class="rcpt-meta-row">
        <span class="rcpt-meta-no">No: ${escapeHtml(orderNoLabel)}</span>
        <span class="rcpt-meta-dt">${escapeHtml(formatReceiptDate(printDate))} ${escapeHtml(formatReceiptTime(printDate))}</span>
      </div>
      <hr class="rcpt-divider" />
      <table class="rcpt-table">
        <thead>
          <tr>
            <th class="rcpt-col-sno">#</th>
            <th class="rcpt-col-prod">Product</th>
            <th class="rcpt-col-qty">Qty</th>
            <th class="rcpt-col-rate">Rate</th>
            <th class="rcpt-col-val">Value</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
      <hr class="rcpt-divider-solid" />
      ${bottomSectionHtml}
    </div>
  `;
}

/**
 * Sample receipt used by Settings -> Test 3-Inch Print.
 */
export function buildTestReceiptOrder() {
  return {
    orderId: "TEST_PRINT",
    orderNumber: 999,
    orderType: "PARCEL",
    packagingCharge: 5.0,
    totalAmount: 304.0,
    createdAt: new Date(),
    items: [
      {
        menuItemId: "test-1",
        name: "French Fries",
        flavor: "Peri Peri",
        quantity: 2,
        price: 70.0,
        status: "active",
        subItems: []
      },
      {
        menuItemId: "test-2",
        name: "Mega NV Meal Combo",
        flavor: "",
        quantity: 1,
        price: 159.0,
        status: "active",
        subItems: [
          { name: "Crispy Fries", flavor: "Salted" },
          { name: "Chicken Nuggets", flavor: "" },
          { name: "Chicken Momos", flavor: "Fried" }
        ]
      }
    ]
  };
}
