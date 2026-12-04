# Stock forecast dashboard (Haider's Inventory Forecast System)

A password-protected page for the SALLY SKOUFIS team showing what to reorder, sales pace
(yesterday, 7, 15, 30 and 60 days) and sales by channel (website, in-store, Myer, Amazon, other).

## How it fits together

```
Shopify + ShipStation (Amazon) + Gai/Sandy tabs
        │  every morning 7:00am Perth
        ▼
n8n  "Haider's Inventory Forecast System"  ──►  Google Sheet "Haider's Inventory Forecast"
                                                     │  (lead times + incoming are typed here)
n8n  "Haider's Inventory Forecast - dashboard data (read-only)"  ◄──┘
        ▲  x-dashboard-key header
        │
Vercel  /api/data  (checks the dashboard password)  ◄──  index.html in the browser
```

No costs or prices are in the sheet, the feed or this site.

## Files

- `index.html`: the whole page (no build step, no packages)
- `api/data.js`: Vercel function; checks the password and fetches the n8n feed server-side
- `vercel.json`: security headers and no search-engine indexing
- `assets/`: brand logomark and wordmark (white), favicons, and two black-and-white campaign images
  from the SALLY SKOUFIS Drive (sign-in backdrop and header image)

## Deploy on Vercel

1. In Vercel choose **Add New → Project**, import `concierge-sal/haider-inventory-dashboard`.
   Framework preset: **Other**. Leave build and output settings empty.
2. Add these **Environment Variables** (Production and Preview):
   - `DASHBOARD_PASSWORD`: the password the team will type
   - `N8N_DATA_URL`: `https://sallyskoufis.app.n8n.cloud/webhook/haider-forecast-data`
   - `N8N_DATA_KEY`: the key set in the n8n feed workflow (ask Haider; never commit it)
3. Deploy. Open the site and sign in with the password.

To change the password, edit `DASHBOARD_PASSWORD` in Vercel and redeploy.
If the key changes, update it in both the n8n feed workflow and Vercel.

## Data

The page reloads data when opened or when **Reload** is pressed. The numbers themselves refresh
when the n8n forecast runs (7:00am Perth). Lead times and incoming stock are edited on the sheet;
the change shows after the next run.

## Product photos, website links and "No restock needed"

- Each row shows the product's main photo from Shopify (hover to see it bigger, tap on a phone) and a
  View button that opens the product on sallyskoufis.com. The daily n8n run writes these into the
  Image and Website link columns of the Forecast tab.
- Tick products (or use a row's No restock button) and choose **No restock needed**. `api/no-restock.js`
  asks the n8n workflow "Haider's Inventory Forecast - mark no restock" to set No restock = Yes on the
  Lead times & incoming tab. The Forecast Status formula reads that column, so those products show
  NO RESTOCK, get no order quantity and are left out of Sally's emails. **Put back on restock list**
  clears it. Typing Yes in that column on the sheet does the same.
- It uses the same Vercel variables. The n8n address is the data feed address with
  `haider-forecast-data` replaced by `haider-forecast-no-restock` (or set `N8N_WRITE_URL`).
