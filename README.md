# Nalam Crispy Bites — 3-Inch (80mm) Thermal Billing Companion

Standalone, zero-build static website for GitHub Pages that connects live to the **`nalam-snacks`** Firebase Firestore database used by the Nalam Snacks Android KDS app (`E:\KDS`).

## Safety & Isolation
- **Read-Only on KDS Data:** This site **never** writes, edits, or deletes anything in `orders`, `menu_items`, `ledger_entries`, `monthly_targets`, or `counters`.
- **Isolated Settings & Print Log:** Editable shop details (`Shop Name`, `Shop Address`, `Optional Footer Text`, default `Show Combo Sub-Items`, and shared `autoPrintEnabled` switch) are saved exclusively to `billing_web_settings/default`. Synced `✓ Printed` badges and the Windows Print Agent heartbeat live exclusively in `billing_web_print_log`.
- **Print-Only Overrides:** Editing Date/Time or Combo Sub-Items inside **Customize Bill** affects only that printout—never the Firestore order.

## Files Included (Upload Directly to GitHub Pages)
- `index.html`
- `styles.css`
- `firebase-config.js`
- `receipt.js`
- `app.js`

## 1. Upload to GitHub Pages
1. Create a new GitHub repository (e.g., `nalam-billing`).
2. Upload all 5 files (`index.html`, `styles.css`, `firebase-config.js`, `receipt.js`, `app.js`) directly into the repository root (`main` branch).
3. Go to **Settings → Pages → Source**: choose **Deploy from a branch**, select **`main`** and **`/ (root)`**, and click **Save**.
4. Open the generated `https://<your-username>.github.io/nalam-billing/` URL on your billing laptop.

## 2. Check Firestore Security Rules
In **Firebase Console → `nalam-snacks` → Firestore Database → Rules**, make sure:
- Your existing Android KDS app collections remain accessible as configured today.
- `orders` allows `read` from the web app.
- `billing_web_settings/default` allows `read` and `write`.
- `billing_web_print_log/{docId}` allows `read` and `write`.

*(Example isolated rule block if you have custom rules:)*
```txt
match /billing_web_settings/{docId} {
  allow read, write: if docId == 'default';
}
match /billing_web_print_log/{docId} {
  allow read, write: if true;
}
```

## 3. Hands-Free Background Auto-Print (Windows Print Agent)
Automatic printing is handled by the companion **`E:\NalamPrintAgent`** Windows service — it keeps printing new orders to your wired `RP3200 plus(U) 1 on client1` thermal printer **even when Chrome is completely closed**, and shows live **`Agent: Online`** status in the header.
- Flipping the **Auto-Print ON/OFF** toggle in the website updates `billing_web_settings/default.autoPrintEnabled` so it controls the Windows Print Agent remotely from any laptop or phone.
- Manual **Print / Reprint / Customize Bill / Test 3-Inch Print** buttons open the browser print dialog synchronously on both **mobile phones** and desktop browsers (no blocked popups or blank printouts).

## 4. Test Print & Everyday Tips
- Click **⚙ Settings → Test 3-Inch Print** to check alignment and crispness without placing a real order (or run `Test-Print.bat` inside `E:\NalamPrintAgent`).
- If a printed order is later edited in the KDS app (items added, removed/canceled, quantity/option changed, or packaging changed), every laptop and phone highlights the card in amber with **`Edited — Reprint`** without silently double-printing.
