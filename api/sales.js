// Sales for the Sales pages: one row per order and per order line, by channel, from the "Sales orders" and
// "Sales lines" tabs of the forecast sheet. n8n fills them every morning (Shopify orders of the last 60 days,
// Amazon and "Bought in Store" from ShipStation); the history since 1 Jan 2025 was loaded once.
//
// GET                         -> { orders, products, lines, updated }   (dashboard password)
// POST { action: 'upsert', orders: [...], lines: [...] }          (n8n, x-dashboard-key) adds or updates by Order no. / Line ID
// POST { action: 'fees', rows: [[orderNo, gateway, fees]] }      (n8n) fills Gateway and Payment fees only
//
// Channels (8): Website, Store, Myer, Amazon, Wolf & Badger, TikTok Shop, Manual, Other.
// Net sales = after discounts and refunds, before tax and shipping. Total sales = what the customer paid (Shopify's figure).
// Payment fees = the fees Shopify Payments charged on the order (exact). Marketplace commissions and PayPal/Afterpay fees
// are worked out on the page from the rates in Settings.

import { createHash } from 'node:crypto';
import { sender, signedIn, same, readBody } from './_lib/http.js';
import { sheetsReady, readTabs, toObjects, appendRows, ensureTab, writeCells, colLetter } from './_lib/google.js';

export const TABS = {
  'Sales orders': ['Order no.', 'Order ID', 'Date', 'Channel', 'Source', 'Country', 'Pieces', 'Gross sales', 'Discounts', 'Returns', 'Net sales', 'Shipping', 'Tax', 'Total sales', 'Status', 'Updated', 'Gateway', 'Payment fees'],
  'Sales lines': ['Line ID', 'Order no.', 'Date', 'Channel', 'Country', 'Product', 'Variant', 'SKU', 'Qty', 'Net qty', 'Unit price', 'Net sales', 'Status']
};
const KEY = { 'Sales orders': 'Order no.', 'Sales lines': 'Line ID' };
export const CHANNELS = ['Website', 'Store', 'Myer', 'Amazon', 'Wolf & Badger', 'TikTok Shop', 'Manual', 'Other'];
const str = v => String(v ?? '').trim();
const num = v => { const n = Number(v); return isFinite(n) ? n : 0; };
const r2 = n => Math.round(n * 100) / 100;
const bad = m => { const e = new Error(m); e.code = 400; throw e; };

async function ensureTabs() {
  for (const [name, head] of Object.entries(TABS)) {
    if (await ensureTab(name)) await writeCells([{ range: "'" + name + "'!A1", values: [head] }]);
  }
}

// A value as the sheet should keep it: serial dates -> YYYY-MM-DD, ids and SKUs as text.
// SKUs are kept exactly as sent: some Shopify SKUs really are 12 digits, so no leading 0 is added here.
function clean(col, v) {
  if (v === null || v === undefined) return '';
  if (col === 'Date' || col === 'Updated') {
    if (typeof v === 'number') return new Date(Math.round((v - 25569) * 86400000)).toISOString().slice(0, 10);
    return str(v).slice(0, 10);
  }
  if (col === 'SKU') return str(v);
  if (col === 'Order ID' || col === 'Order no.' || col === 'Line ID') return str(v);
  return v;
}

// Columns added later (Gateway, Payment fees) get their heading the first time they are written.
async function headerUpToDate(name, t) {
  const head = TABS[name], have = (t[0] || []).map(str);
  if (have.length >= head.length && head.every((h, i) => have[i] === h)) return;
  if (head.slice(0, have.length).some((h, i) => have[i] && have[i] !== h)) bad('The ' + name + ' headings are not what the dashboard expects.');
  await writeCells([{ range: "'" + name + "'!A1", values: [head] }]);
}

// Fills only Gateway and Payment fees for orders that are already on the tab. rows: [[orderNo, gateway, fees]]
async function setFees(rows) {
  const name = 'Sales orders', head = TABS[name];
  const t = (await readTabs([name]))[name] || [];
  await headerUpToDate(name, t);
  const by = {}; for (const r of rows) if (Array.isArray(r) && str(r[0])) by[str(r[0])] = [str(r[1]), r2(num(r[2]))];
  const gi = head.indexOf('Gateway'), k = head.indexOf('Order no.');
  const vals = []; let hit = 0;
  for (let i = 1; i < t.length; i++) {
    const row = t[i] || [], f = by[str(row[k])];
    if (f) hit++;
    vals.push(f || [row[gi] ?? '', row[gi + 1] ?? '']);
  }
  if (vals.length) await writeCells([{ range: "'" + name + "'!" + colLetter(gi + 1) + '2:' + colLetter(gi + 2) + (vals.length + 1), values: vals }]);
  return { updated: hit, notFound: Object.keys(by).length - hit };
}

// Adds rows, or rewrites the row with the same key. rows: arrays in the tab's column order.
async function upsertRows(name, rows) {
  if (!rows.length) return { added: 0, updated: 0 };
  const head = TABS[name], k = head.indexOf(KEY[name]);
  const t = (await readTabs([name]))[name] || [];
  await headerUpToDate(name, t);
  const at = {}; for (let i = 1; i < t.length; i++) { const key = str((t[i] || [])[k]); if (key) at[key] = i + 1; }
  const seen = {}, add = [], cells = [];
  for (const row of rows) {
    const key = str(row[k]); if (!key || seen[key]) continue; seen[key] = 1;
    const v = head.map((c, i) => clean(c, row[i]));
    if (at[key]) cells.push({ range: "'" + name + "'!A" + at[key] + ':' + colLetter(head.length) + at[key], values: [v] });
    else add.push(v);
  }
  for (let i = 0; i < cells.length; i += 500) await writeCells(cells.slice(i, i + 500));
  for (let i = 0; i < add.length; i += 3000) await appendRows(name, add.slice(i, i + 3000));
  return { added: add.length, updated: cells.length };
}

async function read() {
  const t = await readTabs(Object.keys(TABS));
  const oRows = toObjects(t['Sales orders'] || []), lRows = toObjects(t['Sales lines'] || []);
  // Orders: [no, date, channel, country, pieces, gross, discounts, returns, net, shipping, tax, total, status, gateway, payment fees]
  const idx = {}, orders = [];
  let updated = '';
  for (const r of oRows) {
    const st = str(r['Status']);
    if (/cancel|void|test/i.test(st)) continue;
    const no = str(r['Order no.']); if (!no || idx[no] !== undefined) continue;
    idx[no] = orders.length;
    orders.push([no, clean('Date', r['Date']), CHANNELS.includes(str(r['Channel'])) ? str(r['Channel']) : 'Other', str(r['Country']), num(r['Pieces']),
      r2(num(r['Gross sales'])), r2(num(r['Discounts'])), r2(num(r['Returns'])), r2(num(r['Net sales'])), r2(num(r['Shipping'])), r2(num(r['Tax'])), r2(num(r['Total sales'])), st, str(r['Gateway']), r2(num(r['Payment fees']))]);
    const u = clean('Updated', r['Updated']); if (u > updated) updated = u;
  }
  // Lines: [orderIndex, productIndex, pieces (after refunds), net sales]; products: [product, variant, sku]
  const pIdx = {}, products = [], lines = [];
  for (const r of lRows) {
    if (/cancel/i.test(str(r['Status']))) continue;
    const oi = idx[str(r['Order no.'])]; if (oi === undefined) continue;
    const q = num(r['Net qty']), net = r2(num(r['Net sales']));
    if (!q && !net) continue;
    const pk = str(r['Product']) + '|' + str(r['Variant']) + '|' + clean('SKU', r['SKU']);
    if (pIdx[pk] === undefined) { pIdx[pk] = products.length; products.push([str(r['Product']), str(r['Variant']), clean('SKU', r['SKU'])]); }
    lines.push([oi, pIdx[pk], q, net]);
  }
  return { channels: CHANNELS, orders, products, lines, updated };
}

export default async function handler(req, res) {
  const send = sender(res);
  if (!sheetsReady()) return send(500, { error: 'The Google service account is not set up in Vercel.' });
  const n8n = same(req.headers['x-dashboard-key'], process.env.N8N_DATA_KEY || '') && !!process.env.N8N_DATA_KEY;
  if (!signedIn(req) && !n8n) return send(401, { error: 'Wrong password' });
  try {
    if (req.method === 'GET') {
      await ensureTabs();
      const body = JSON.stringify(await read());
      const tag = '"' + createHash('sha1').update(body).digest('base64url').slice(0, 22) + '"';
      res.setHeader('ETag', tag);
      if (String(req.headers['if-none-match'] || '') === tag) { res.statusCode = 304; return res.end(); }
      res.statusCode = 200; return res.end(body);
    }
    if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });
    const b = await readBody(req);
    await ensureTabs();
    if (b.action === 'upsert') {
      const o = Array.isArray(b.orders) ? b.orders : [], l = Array.isArray(b.lines) ? b.lines : [];
      if (o.length > 5000 || l.length > 10000) bad('Too many rows in one go.');
      const toRow = (name, x) => Array.isArray(x) ? x : TABS[name].map(c => x[c]);
      const ro = await upsertRows('Sales orders', o.map(x => toRow('Sales orders', x)));
      const rl = await upsertRows('Sales lines', l.map(x => toRow('Sales lines', x)));
      return send(200, { ok: true, orders: ro, lines: rl });
    }
    if (b.action === 'fees') {
      const rows = Array.isArray(b.rows) ? b.rows : [];
      if (rows.length > 20000) bad('Too many rows in one go.');
      return send(200, Object.assign({ ok: true }, await setFees(rows)));
    }
    bad('Unknown action.');
  } catch (e) {
    return send(e.code === 400 ? 400 : 502, { error: e.message });
  }
}
