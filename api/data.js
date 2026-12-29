// Everything the dashboard shows, read straight from the "Haider's Inventory Forecast" sheet with the
// Google service account (no n8n runs used). Password: DASHBOARD_PASSWORD.
//
// Answer: { updated, sheetUrl, count, rows (forecast), lines: { Gai, Sandy, Check }, pos, xs, settings }
// If the service account is not set up, it falls back to the old n8n feed (forecast rows only).

import { createHash } from 'node:crypto';
import { sender, signedIn } from './_lib/http.js';
import { XS_COLLECTION_SKUS } from './_lib/xs-collection.js';
import { SHEET_ID, sheetsReady, readTabs, toObjects } from './_lib/google.js';

const num = v => (v === '' || v === null || v === undefined || isNaN(Number(v))) ? null : Number(v);
const link = v => { const s = String(v || ''); return /^https:\/\/(cdn\.shopify\.com|sallyskoufis\.com)\//.test(s) ? s : ''; };
const str = v => String(v ?? '').trim();
const yes = v => /^(y|yes|true)$/i.test(str(v));

function forecastRow(r, lt) {
  const sku = str(r['SKU']);
  const l = lt[sku] || {};
  return {
    status: str(r['Status']),
    product: str(r['Product']),
    variant: str(r['Variant']),
    sku,
    factory: str(r['Factory']),
    stock: num(r['Stock on hand']),
    incomingFactory: num(r['Incoming (factory tabs)']),
    incomingManual: num(r['Incoming (you entered)']),
    available: num(r['Available']),
    sold1: num(r['Sold yesterday']), sold7: num(r['Sold 7 days']), sold15: num(r['Sold 15 days']), sold30: num(r['Sold 30 days']), sold60: num(r['Sold 60 days']),
    web60: num(r['Website 60d']), instore60: num(r['In-store 60d']), myer60: num(r['Myer 60d']), amazon60: num(r['Amazon 60d']), other60: num(r['Other 60d']),
    perDay: num(r['Forecast per day']),
    trend: str(r['Trend']),
    makeDays: num(r['Make days']), deliveryDays: num(r['Delivery days']), leadDays: num(r['Lead time (days)']),
    daysLeft: num(r['Days of stock left']),
    orderBy: str(r['Order by']),
    orderQty: num(r['Order qty (if ordering now)']),
    notes: str(r['Notes']),
    img: link(r['Image']),
    url: link(r['Website link']),
    // What was typed on the Lead times & incoming tab for this SKU (editable on the dashboard)
    lt: {
      factory: str(l['Factory']),
      makeDays: num(l['Make days']), deliveryDays: num(l['Delivery days']),
      incomingQty: num(l['Incoming qty']), incomingEta: str(l['Incoming ETA']),
      notes: str(l['Notes']), noRestock: yes(l['No restock'])
    }
  };
}

function lineRow(r, tab) {
  return {
    tab,
    orderNo: str(r['Order no.']), orderDate: str(r['Order date']), customer: str(r['Customer']),
    product: str(r['Product']), photo: link(String(r['Photo link'] || '').replace(/"/g, '')),
    factoryCode: str(r['Factory code']), colour: str(r['Colour letter']), size: str(r['Size']),
    qty: num(r['Qty']), due: str(r['Due date']), status: str(r['Status']), notes: str(r['Notes']),
    lineId: str(r['Line ID']), po: str(r['PO no.']),
    restock: !str(r['Customer']) || /^restock/i.test(str(r['Order no.']))
  };
}

async function fromSheet() {
  // Every tab is read in one go, in parallel (was three rounds one after the other).
  // Amazon listings and Shipments may not exist yet; then they are read one by one so the rest still loads.
  const OPTIONAL = ['Amazon listings', 'Shipments', 'Shipment lines', 'Tracking'];
  const optional = readTabs(OPTIONAL, 'FORMATTED_VALUE').catch(() => Promise.all(OPTIONAL.map(n => readTabs([n], 'FORMATTED_VALUE').catch(() => ({}))))
    .then(parts => Object.assign({}, ...parts)));
  const [f, t, o] = await Promise.all([
    readTabs(['Forecast'], 'UNFORMATTED_VALUE'),
    readTabs(['Lead times & incoming', 'Gai orders', 'Sandy orders', 'Check orders', 'PO log', 'XS Amazon', 'Settings'], 'FORMATTED_VALUE'),
    optional
  ]);
  const lt = {};
  toObjects(t['Lead times & incoming']).forEach(r => { const s = str(r['SKU']); if (s) lt[s] = r; });
  const fc = toObjects(f['Forecast']).filter(r => r['Product']);
  const rows = fc.map(r => forecastRow(r, lt));
  const lines = {
    Gai: toObjects(t['Gai orders']).filter(r => r['Line ID']).map(r => lineRow(r, 'Gai orders')),
    Sandy: toObjects(t['Sandy orders']).filter(r => r['Line ID']).map(r => lineRow(r, 'Sandy orders')),
    Check: toObjects(t['Check orders']).filter(r => r['Line ID']).map(r => lineRow(r, 'Check orders'))
  };
  const pos = toObjects(t['PO log']).filter(r => r['PO no.']).map(r => ({
    po: str(r['PO no.']), factory: str(r['Factory']), lines: num(r['Lines']), made: str(r['Made on']),
    file: /^https:\/\/(drive|docs)\.google\.com\//.test(str(r['Excel file'])) ? str(r['Excel file']) : '',
    note: /^https?:/.test(str(r['Excel file'])) ? '' : str(r['Excel file']),
    sent: str(r['Sent'])
  }));
  // X.S rows, with today's stock from the forecast (the tab's own stock column is a 13 Nov snapshot).
  const bySku = {};
  rows.forEach(r => { if (r.sku) bySku[r.sku] = r; });
  const xs = toObjects(t['XS Amazon']).filter(r => str(r['SKU / barcode'])).map(r => {
    const sku = str(r['SKU / barcode']), f = bySku[sku];
    return {
      product: str(r['Product']), colour: str(r['Colour']), size: str(r['Size']), factoryCode: str(r['Factory code']),
      sku, stock: f ? f.stock : num(r['Shopify stock (13 Nov)']), live: !!f, status: str(r['Status']),
      incoming: f ? (f.incomingFactory || 0) + (f.incomingManual || 0) : 0, sold30: f ? f.sold30 : null, amazon60: f ? f.amazon60 : null,
      img: f ? f.img : '', url: f ? f.url : '',
      onAmazon: yes(r['On Amazon']), bespoke: /bespoke/i.test(str(r['Status']) + ' ' + str(r['Size'])),
      qty: num(r['Qty to order (Sally)']), last: str(r['Last ordered']), inCollection: XS_COLLECTION_SKUS.has(sku)
    };
  });
  // Amazon listings (written from Seller Central). The tab may not exist yet.
  let amazon = [];
  try {
    const a = o;
    // Some SKUs are used by two Shopify products: pick the one whose name is in the Amazon title.
    const allBySku = {};
    rows.forEach(r => { if (r.sku) (allBySku[r.sku] = allBySku[r.sku] || []).push(r); });
    const words = v => String(v || '').toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 2);
    const pick = (sku, title) => {
      const c = allBySku[sku] || [];
      if (c.length < 2) return c[0];
      const t = ' ' + words(title).join(' ') + ' ';
      const score = r => words(r.product).filter(w => t.indexOf(' ' + w + ' ') > -1).length * 2 + words(r.variant).filter(w => t.indexOf(' ' + w + ' ') > -1).length;
      return c.slice().sort((x, y) => score(y) - score(x))[0];
    };
    amazon = toObjects(a['Amazon listings']).filter(r => str(r['SKU'])).map(r => {
      const sku = str(r['SKU']), f = pick(sku, r['Title']), dupes = (allBySku[sku] || []).length;
      return {
        sku, asin: str(r['ASIN']), title: str(r['Title']), amazonQty: num(r['Amazon qty']), price: num(r['Price']),
        listing: str(r['Listing status']), checked: str(r['Checked']),
        product: f ? f.product : '', variant: f ? f.variant : '', factory: f ? f.factory : '', img: f ? f.img : '', url: f ? f.url : '',
        stock: f ? f.stock : null, incoming: f ? (f.incomingFactory || 0) + (f.incomingManual || 0) : 0, sold30: f ? f.sold30 : null, amazon60: f ? f.amazon60 : null,
        inShopify: !!f, sameSku: dupes > 1 ? (allBySku[sku] || []).filter(x => x !== f).map(x => x.product + (x.variant ? ' - ' + x.variant : '')) : []
      };
    });
  } catch (e) { amazon = []; }
  // Shipments (factory PIs and invoices). The tabs appear with the first shipment.
  let shipments = [];
  try {
    const sh = o;
    const items = {};
    toObjects(sh['Shipment lines']).filter(r => str(r['Shipment ID'])).forEach(r => {
      (items[str(r['Shipment ID'])] = items[str(r['Shipment ID'])] || []).push({
        ln: num(r['Ln']), code: str(r['Factory item']), plating: str(r['Plating']), size: str(r['Size']), desc: str(r['Description']),
        qty: num(r['Qty']), price: num(r['Unit price']), result: str(r['Result']), links: str(r['Line IDs']),
        product: str(r['Product']), sku: str(r['SKU']).replace(/^'/, ''), received: num(r['Received']) || 0, note: str(r['Note'])
      });
    });
    const trk = {};
    toObjects(sh['Tracking'] || []).filter(r => str(r['Shipment ID']) && str(r['Number'])).forEach(r => {
      (trk[str(r['Shipment ID'])] = trk[str(r['Shipment ID'])] || []).push({
        number: str(r['Number']), carrier: str(r['Carrier']), status: str(r['Status']), detail: str(r['Detail']), lastScan: str(r['Last scan']),
        lastAt: str(r['Last scan at']), location: str(r['Location']), etaFrom: str(r['Delivery from']), etaTo: str(r['Delivery to']),
        shipped: str(r['Shipped on']), delivered: str(r['Delivered on']), checked: str(r['Checked on']), error: str(r['Error'])
      });
    });
    shipments = toObjects(sh['Shipments']).filter(r => str(r['Shipment ID'])).map(r => ({
      id: str(r['Shipment ID']), factory: str(r['Factory']), pi: str(r['PI / invoice no.']), status: str(r['Status']),
      piDate: str(r['PI date']), due: str(r['Due date']), shipDate: str(r['Ship date']), eta: str(r['ETA at HQ']), tracking: str(r['Tracking']),
      po: str(r['PO no.']), lines: num(r['Lines']), pieces: num(r['Pieces']),
      files: str(r['Files']).split(/\s+/).filter(u => /^https:\/\/drive\.google\.com\//.test(u)),
      notes: str(r['Notes']), added: str(r['Added on']), received: str(r['Received on']),
      items: (items[str(r['Shipment ID'])] || []).sort((a, b) => (a.ln || 0) - (b.ln || 0)),
      track: trk[str(r['Shipment ID'])] || []
    }));
  } catch (e) { shipments = []; }
  const settings = toObjects(t['Settings']).filter(r => str(r['Key'])).map(r => ({
    key: str(r['Key']), label: str(r['Setting']), value: str(r['Value']), help: str(r['What it does'])
  }));
  return {
    source: 'sheet',
    updated: fc.length ? str(fc[0]['Updated']) : '',
    sheetUrl: 'https://docs.google.com/spreadsheets/d/' + SHEET_ID,
    count: rows.length, rows, lines, pos, xs, amazon, shipments, settings, canReadPi: !!process.env.ANTHROPIC_API_KEY, canTrack: !!process.env.TRACK17_KEY
  };
}

async function fromN8n() {
  const { N8N_DATA_URL, N8N_DATA_KEY } = process.env;
  if (!N8N_DATA_URL || !N8N_DATA_KEY) throw new Error('The sheet connection is not set up in Vercel.');
  const r = await fetch(N8N_DATA_URL, { headers: { 'x-dashboard-key': N8N_DATA_KEY }, signal: AbortSignal.timeout(25000) });
  const data = await r.json().catch(() => null);
  if (!r.ok || !data || !Array.isArray(data.rows)) throw new Error('The n8n data feed did not answer properly (' + r.status + ').');
  return Object.assign({ source: 'n8n', lines: { Gai: [], Sandy: [], Check: [] }, pos: [], xs: [], amazon: [], shipments: [], settings: [] }, data);
}

export default async function handler(req, res) {
  const send = sender(res);
  if (req.method !== 'GET') return send(405, { error: 'Method not allowed' });
  if (!process.env.DASHBOARD_PASSWORD) return send(500, { error: 'The dashboard is not set up yet: DASHBOARD_PASSWORD is missing in Vercel.' });
  if (!signedIn(req)) return send(401, { error: 'Wrong password' });
  try {
    const data = sheetsReady() ? await fromSheet() : await fromN8n();
    data.canOrder = !!process.env.ORDER_PASSWORD;
    const body = JSON.stringify(data);
    const tag = '"' + createHash('sha1').update(body).digest('base64url').slice(0, 22) + '"';
    res.setHeader('ETag', tag);
    if (String(req.headers['if-none-match'] || '') === tag) { res.statusCode = 304; return res.end(); }
    res.statusCode = 200;
    return res.end(body);
  } catch (e) {
    return send(502, { error: 'The sheet could not be read: ' + e.message });
  }
}
