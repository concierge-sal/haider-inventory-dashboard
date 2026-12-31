# Stock dashboard (Haider's Inventory Forecast System)

A password-protected site for the SALLY SKOUFIS team: what to order, the next Gai and Sandy POs,
customer orders being made, Amazon stock, and every product with its sales and forecast.
Since 14 Dec 2026 it replaces Ken's "Inventory System" (INV 1, 2, 2b, 2x, 3, Order now and the
SS site feed are switched off in n8n; INV 0, the error alert, stays on).

## How it fits together

```
Shopify (website, Shop, Myer via Mirakl) + ShipStation (Amazon, orange tags)
        │  every morning 7:00am Perth
        ▼
n8n "Haider's Inventory Forecast System"  ──►  Google Sheet "Haider's Inventory Forecast"
   - customer orders into Gai / Sandy / Check orders (orange tag = already with the factory)
   - status changes and restock arrivals, X.S on Amazon, Shopify product descriptions
   - forecast, restock email with a CSV (to the addresses in Settings)
        ▲                                             ▲
        │ dashboard button (secret key)               │ Google service account (read + write)
n8n "… Make PO (dashboard button)"            Vercel /api/*  ◄──  index.html in the browser
   - one Gai, Sandy or X.S PO as an Excel with photos and descriptions,
     saved in Drive > Purchase Orders and emailed with a CSV. Nothing is sent to a factory.
```

No costs or prices from Shopify are shown. Amazon prices come from Seller Central.

## Daily use

- **Today**: what needs doing, with one card per job.
- **Sales** (Overview, By channel, By product, Orders): every Shopify order since 1 Jan 2025 in eight channels
  (Website, Store, Myer, Amazon, Wolf & Badger, TikTok Shop, Manual, Other) with filters for dates, comparison, country,
  Net/Total sales and channels, plus Download CSV. Myer includes Mirakl orders (app "Mirakl Connect" with source "Myer").
  Store = Shopify POS + ShipStation tag "Bought in Store". Amazon (FBA) is not in Shopify or ShipStation, so it stays empty
  until a Seller Central source is added. Net sales = product sales after discounts and refunds, without shipping and tax;
  Total = net + shipping + tax; tax-inclusive orders (e.g. Myer) have the GST taken out of net.
  After fees and GST = total − GST − fees. Shopify Payments fees are exact (Gateway / Payment fees columns, from each
  order's transactions); Myer, Wolf & Badger, PayPal, Afterpay, Amazon and TikTok use the rates in Settings (fee_* keys). Each order counts on the day
  it was placed (Perth); refunds come off that order. Data: tabs "Sales orders" and "Sales lines", filled every morning at
  7:20am Perth by n8n "Haider's Inventory Forecast - Sales ingest (daily)" (last few days of Shopify orders, ShipStation
  store tags, Amazon store in ShipStation) through `POST /api/sales` (upsert). History since 1 Jan 2025 was loaded once
  on 31 Dec 2026.
- **What to order** → **Next PO** → **Make PO** (needs the ORDER NOW password) → send the Excel on
  WhatsApp → **POs to send** → **Mark as sent** (the lines become Ordered and count as on the way).
- **Customer orders / Orders to check**: statuses and notes are saved straight into the sheet.
- **Amazon**: Stock check, Restock for Amazon, X.S order list, and Update quantities (upload the
  All Listings Report from Seller Central).
- **Shipments**: factory PIs and invoices from the PI to the shelf. Until `ANTHROPIC_API_KEY` is set,
  send the PI pages to Claude in chat and Claude adds the shipment (arrival date goes on the matched
  order lines). When the parcel arrives, open the shipment, enter what arrived and press Receive.
  Until the Shopify app "n8n order alerts" has `read_inventory`/`write_inventory` (then reconnect the
  "Shopify account" credential in n8n), add the stock in Shopify by hand; the page ticks
  "Already added in Shopify by hand" for you. Tabs: Shipments, Shipment lines, Factory codes, Tracking.
- **Live tracking**: tracking numbers typed on a shipment are read from 17TRACK (`TRACK17_KEY`) when saved, when
  the Shipments page opens (if older than 3 hours) and by a Vercel cron at 6am and 2pm Perth. Results go on the Tracking
  tab; the first scan marks the shipment Shipped (with its ship date) and the carrier's estimate becomes the ETA at HQ and
  the due date of its order lines. Delivered is shown, not auto-received.
  n8n workflow: "Haider's Inventory Forecast - Receive stock + keep invoices (dashboard)".
- **Settings**: lead times, safety stock, Amazon top-up, email addresses; Advanced holds the forecast weights.

## Files

- `index.html`: the whole page (no build step, no packages)
- `api/data.js`: everything the page shows, read from the sheet
- `api/update.js`: every change made on the page, written to the sheet
- `api/make-po.js`: passes Make PO to the n8n workflow
- `api/details.js`: Shopify descriptions (Product descriptions tab)
- `api/shipments.js`: Shipments (read/match a PI with Claude, save, update, receive into Shopify via n8n)
- `api/sales.js`: Sales tabs (GET for the Sales pages; POST upsert from n8n with the n8n key)
- `api/chat.js`: the helper in the corner (uses `ANTHROPIC_API_KEY` if set, else built-in answers)
- `api/_lib/`: Google service-account access and password checks
- `vercel.json`: security headers and no search-engine indexing

## Vercel settings

Environment variables (Production and Preview):
- `DASHBOARD_PASSWORD`: the team's password
- `ORDER_PASSWORD`: the second password for Make PO and Mark as sent
- `GOOGLE_SA_EMAIL`, `GOOGLE_SA_KEY`: the Google service account that reads and writes the sheet
- `N8N_DATA_URL`, `N8N_DATA_KEY`: the n8n webhook address and key (Make PO uses the same key)
- optional: `ANTHROPIC_API_KEY` (Helper chat and reading PIs on the Shipments page), `CHAT_MODEL`, `PI_MODEL`, `N8N_MAKE_PO_URL`, `N8N_STOCK_URL`, `TRACK17_KEY` (live tracking), `CRON_SECRET` (locks the tracking cron to Vercel)

Never commit keys or passwords. Pushing to `main` deploys.

## One-off workflows from the switch-over (14 Dec 2026)

- "compare with Ken (read-only)": shows what differs between Ken's sheet and ours.
- "bring Ken's new POs across (one-off)": brought PO-GAI-2026-12-14 and its PO numbers across.
- "copy Ken's tabs (one-off)": archived. Running it would replace our tabs with Ken's and erase
  everything changed on the dashboard since 11 Dec.
