/**
 * Shared 80mm Thermal Receipt calculation & rendering module.
 * Reused identically by:
 *   1. Actual thermal printout (#printArea)
 *   2. Customize Bill live preview modal
 *   3. Test 3-Inch Print in Settings
 */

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
 * - Total = active items subtotal + packagingCharge + deliveryCharge
 *   (zero double counting of combo sub-items)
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
  const hasExplicitPkg = order?.packagingCharge !== undefined && order?.packagingCharge !== null;
  const parsedPkg = hasExplicitPkg ? Number(order.packagingCharge) : NaN;
  const packagingFee = Number.isFinite(parsedPkg)
    ? Math.max(0, parsedPkg)
    : (orderType === "PARCEL" ? 5 : 0);

  const hasExplicitDel = order?.deliveryCharge !== undefined && order?.deliveryCharge !== null;
  const parsedDel = hasExplicitDel ? Number(order.deliveryCharge) : NaN;
  const deliveryFee = Number.isFinite(parsedDel) ? Math.max(0, parsedDel) : 0;

  const grandTotal = itemsSubtotal + packagingFee + deliveryFee;
  const storedTotal = Number(order?.totalAmount);
  const hasTotalMismatch =
    Number.isFinite(storedTotal) && Math.abs(grandTotal - storedTotal) > 0.01;

  return {
    activeItems,
    canceledItems,
    itemsSubtotal,
    packagingFee,
    deliveryFee,
    grandTotal,
    storedTotal: Number.isFinite(storedTotal) ? storedTotal : grandTotal,
    hasTotalMismatch,
    orderType,
    channel
  };
}

/**
 * Computes a deterministic fingerprint of ONLY the printable bill content.
 * Used to detect "Edited Since Print" without false positives from Cook checkboxes,
 * order status transitions (LIVE -> COMPLETED), platformOrderId edits, or internal order notes.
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

  return JSON.stringify({
    pkg: formatMoney(summary.packagingFee),
    del: formatMoney(summary.deliveryFee),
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
  showComboSubItems = false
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

  if (summary.packagingFee > 0) {
    rowsHtml += `
      <tr class="rcpt-pkg-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">Packaging Fee</td>
        <td class="rcpt-col-val">${formatMoney(summary.packagingFee)}</td>
      </tr>
    `;
  }

  if (summary.deliveryFee > 0) {
    rowsHtml += `
      <tr class="rcpt-pkg-row">
        <td class="rcpt-col-sno"></td>
        <td class="rcpt-col-prod" colspan="3">Delivery Charge</td>
        <td class="rcpt-col-val">${formatMoney(summary.deliveryFee)}</td>
      </tr>
    `;
  }

  const addressHtml = shopAddress
    ? `<p class="rcpt-shop-address">${escapeHtml(shopAddress)}</p>`
    : "";

  const footerHtml = footerText
    ? `<hr class="rcpt-divider" /><div class="rcpt-footer">${escapeHtml(footerText)}</div>`
    : "";

  return `
    <div class="thermal-receipt">
      <div class="rcpt-shop-name">${escapeHtml(shopName)}</div>
      ${addressHtml}
      <hr class="rcpt-divider" />
      <div class="rcpt-meta-row">
        <span>No : ${escapeHtml(orderNoLabel)}</span>
      </div>
      <div class="rcpt-meta-row">
        <span>Date : ${escapeHtml(formatReceiptDate(printDate))}</span>
        <span>Time : ${escapeHtml(formatReceiptTime(printDate))}</span>
      </div>
      <hr class="rcpt-divider" />
      <table class="rcpt-table">
        <thead>
          <tr>
            <th class="rcpt-col-sno">SNo</th>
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
      <div class="rcpt-total-row">Total : ${formatMoney(summary.grandTotal)}</div>
      ${footerHtml}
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
