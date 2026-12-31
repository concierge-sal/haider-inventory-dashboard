// Every change made on the dashboard, written straight into the sheet with the Google service account.
// Password: DASHBOARD_PASSWORD. Marking a PO as sent also needs the ORDER NOW password (ORDER_PASSWORD).
//
// POST { action, ... }
//   noRestock  { skus: [..], value: true|false }                      Lead times & incoming > No restock
//   leadTime   { sku, factory?, makeDays?, deliveryDays?, incomingQty?, incomingEta?, notes? }
//   line       { tab, lineId, status?, notes?, qty?, po? }                   one line on Gai / Sandy / Check orders
//   lines      { items: [{ tab, lineId }], status }                     same status for several lines
//   moveLine   { lineId, to: 'Gai'|'Sandy', factoryCode? }              a Check orders line goes to a factory tab
//   addRestock { factory: 'Gai'|'Sandy', items: [{ product, size, factoryCode, colour, qty, photo }] }
//   xsQty      { sku, qty }                                              XS Amazon > Qty to order (Sally)
//   xsQtyMany  { items: [{ sku, qty }] }                                 several X.S quantities at once (0 = off the list)
//   amazonListings { rows: [{ sku, asin, title, qty, price, status }], source }   replaces the Amazon listings tab
//   setting    { key, value }                                            Settings > Value
//   markSent   { po }                                                    PO log Sent + its lines To order -> Ordered

import { sender, signedIn, orderAllowed, orderPasswordSet, readBody, perthToday } from './_lib/http.js';
import { sheetsReady, readTabs, toObjects, colLetter, writeCells, appendRows, ensureTab, clearTab } from './_lib/google.js';

const str = v => String(v ?? '').trim();
const LINE_TABS = ['Gai orders', 'Sandy orders', 'Check orders'];
const STATUSES = ['To order', 'Ordered', 'Arrived', 'Cancelled', 'On hold'];
const FACTORIES = ['Gai', 'Sandy', 'X.S', 'Other', ''];
const NUM_SETTINGS = {
  w7: [0, 1], w15: [0, 1], w30: [0, 1], w60: [0, 1],
  safety: [0, 365], cover: [0, 365], warn: [0, 365],
  make_default: [0, 400], delivery_default: [0, 200],
  rising: [1, 10], slowing: [0, 1],
  gai_days: [1, 400], sandy_days: [1, 400],
  xs_low: [0, 100], xs_target: [1, 500],
  fee_myer: [0, 60], fee_wb: [0, 60], fee_wb_tx: [0, 20], fee_wb_au: [0, 200], fee_wb_intl: [0, 200], fee_paypal: [0, 20], fee_paypal_fix: [0, 20], fee_afterpay: [0, 20], fee_afterpay_fix: [0, 20], fee_amazon: [0, 60], fee_tiktok: [0, 60]
};
// Settings that may not be on the sheet yet: the first change adds the row.
const NEW_SETTINGS = {
  xs_low: ['Amazon: low when stock is at most', 'A piece listed on Amazon is suggested for restock when its stock (plus what is on order) is this or less.'],
  xs_target: ['Amazon: top up to (pcs)', 'Suggested restock brings each piece listed on Amazon back up to this many in stock.'],
  fee_myer: ["Myer: commission (%)", "Taken from the price the customer paid on Myer (GST included). The $99 monthly Mirakl subscription is left out of the Sales pages."],
  fee_wb: ["Wolf & Badger: commission (%)", "Taken from the price the customer paid on Wolf & Badger. From the AUD rate card (Sept 2026)."],
  fee_wb_tx: ["Wolf & Badger: transaction fee (%)", "Also taken from the price the customer paid. Rate card prices are before GST."],
  fee_wb_au: ["Wolf & Badger: fee per Australian order ($)", "The operations fee for each order shipped within Australia."],
  fee_wb_intl: ["Wolf & Badger: fee per overseas order ($)", "The operations fee for each order shipped overseas."],
  fee_paypal: ["PayPal: fee (%)", "PayPal does not send its fees to Shopify. Add your PayPal rate so these orders show what you keep."],
  fee_paypal_fix: ["PayPal: fee per order ($)", "The fixed part of the PayPal fee, if any."],
  fee_afterpay: ["Afterpay: fee (%)", "Afterpay does not send its fees to Shopify. Add your Afterpay merchant rate."],
  fee_afterpay_fix: ["Afterpay: fee per order ($)", "The fixed part of the Afterpay fee, if any."],
  fee_amazon: ["Amazon: fees (%)", "For later: Amazon orders are not in the Sales pages yet."],
  fee_tiktok: ["TikTok Shop: fees (%)", "For later: no TikTok Shop orders have come through Shopify yet."]
};
const EMAIL_SETTINGS = ['email_to', 'email_cc'];

class Bad extends Error {}
const bad = m => { throw new Bad(m); };

// One tab as { head: {name: columnNumber}, rows: [objects with _row] }
async function tab(name) {
  const t = await readTabs([name], 'FORMATTED_VALUE');
  const values = t[name] || [];
  const head = {};
  (values[0] || []).forEach((h, i) => { const k = str(h); if (k && !head[k]) head[k] = i + 1; });
  return { head, rows: toObjects(values) };
}
const cell = (name, t, col, row) => {
  if (!t.head[col]) bad('The "' + col + '" column is missing on the ' + name + ' tab.');
  return "'" + name.replace(/'/g, "''") + "'!" + colLetter(t.head[col]) + row;
};
function numOrBlank(v, lo, hi, label) {
  if (v === '' || v === null) return '';
  const x = Number(v);
  if (!isFinite(x) || x < lo || x > hi) bad(label + ' must be a number from ' + lo + ' to ' + hi + '.');
  return x;
}
const clean = (v, max = 300) => str(v).replace(/[\r\n\t]+/g, ' ').replace(/^[=+\-@]+/, '').slice(0, max);

async function noRestock(b) {
  const skus = [...new Set((Array.isArray(b.skus) ? b.skus : []).map(str).filter(s => /^[A-Za-z0-9._\-\/]{1,40}$/.test(s)))];
  if (!skus.length || skus.length > 1000 || typeof b.value !== 'boolean') bad('Choose between 1 and 1000 products that have a SKU.');
  const name = 'Lead times & incoming';
  const t = await tab(name);
  const want = new Set(skus);
  const data = t.rows.filter(r => want.has(str(r['SKU']))).map(r => ({ range: cell(name, t, 'No restock', r._row), values: [[b.value ? 'Yes' : '']] }));
  await writeCells(data);
  return { updated: data.length, missing: skus.length - data.length };
}

async function leadTime(b) {
  const sku = str(b.sku);
  if (!sku) bad('This product has no SKU.');
  const name = 'Lead times & incoming';
  const t = await tab(name);
  const row = t.rows.find(r => str(r['SKU']) === sku);
  if (!row) bad('This SKU is not on the Lead times tab yet. It is added on the next morning run.');
  const set = [];
  if ('factory' in b) { const f = str(b.factory); if (!FACTORIES.includes(f)) bad('Factory must be Gai, Sandy, X.S or Other.'); set.push(['Factory', f]); }
  if ('makeDays' in b) set.push(['Make days', numOrBlank(b.makeDays, 0, 400, 'Make days')]);
  if ('deliveryDays' in b) set.push(['Delivery days', numOrBlank(b.deliveryDays, 0, 200, 'Delivery days')]);
  if ('incomingQty' in b) set.push(['Incoming qty', numOrBlank(b.incomingQty, 0, 100000, 'Incoming qty')]);
  if ('incomingEta' in b) { const d = str(b.incomingEta); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) bad('Incoming date must be a date.'); set.push(['Incoming ETA', d]); }
  if ('notes' in b) set.push(['Notes', clean(b.notes)]);
  if (!set.length) bad('Nothing to change.');
  // Dates go in as typed so the sheet treats them as dates; everything else as plain values.
  await writeCells(set.map(([c, v]) => ({ range: cell(name, t, c, row._row), values: [[v]] })), 'USER_ENTERED');
  return { updated: set.length };
}

async function line(b) {
  const name = str(b.tab);
  if (!LINE_TABS.includes(name)) bad('Unknown tab.');
  const t = await tab(name);
  const row = t.rows.find(r => str(r['Line ID']) === str(b.lineId));
  if (!row) bad('That line was not found. Press Reload.');
  const onPo = !!str(row['PO no.']);
  const set = [];
  if ('status' in b) { const s = str(b.status); if (!STATUSES.includes(s) && !/^CHECK - [a-z ]{3,30}$/.test(s)) bad('Unknown status.'); set.push(['Status', s]); }
  if ('due' in b) { const d = str(b.due); if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) bad('Due date must be a date.'); set.push(['Due date', d]); }
  if ('notes' in b) set.push(['Notes', clean(b.notes)]);
  if ('photo' in b) { const u = str(b.photo); if (u && !/^https:\/\/cdn\.shopify\.com\//.test(u)) bad('Photo must be a Shopify image link.'); set.push(['Photo link', u]); }
  if ('po' in b) { const p = str(b.po); if (p && !/^(PO-[A-Z]+-\d{4}-\d{2}-\d{2}(-\d+)?|PI .{1,60})$/.test(p)) bad('Unknown PO number.'); set.push(['PO no.', p]); }
  if ('qty' in b) {
    if (onPo) bad('This line is already on ' + str(row['PO no.']) + ', so its quantity cannot change.');
    const q = Number(b.qty);
    if (!Number.isInteger(q) || q < 1 || q > 999) bad('Quantity must be a whole number from 1 to 999.');
    set.push(['Qty', String(q)]);
  }
  if (!set.length) bad('Nothing to change.');
  await writeCells(set.map(([c, v]) => ({ range: cell(name, t, c, row._row), values: [[v]] })));
  return { updated: set.length };
}

// Several lines at once (Customer orders page): same status for all of them.
async function lines(b) {
  const status = str(b.status);
  if (!STATUSES.includes(status)) bad('Unknown status.');
  const items = (Array.isArray(b.items) ? b.items : []).map(i => ({ tab: str(i && i.tab), id: str(i && i.lineId) })).filter(i => i.id);
  if (!items.length || items.length > 500) bad('Choose between 1 and 500 lines.');
  if (items.some(i => !['Gai orders', 'Sandy orders'].includes(i.tab))) bad('Only Gai and Sandy lines can change status here.');
  const data = [];
  const names = [...new Set(items.map(i => i.tab))];
  const tabs = await Promise.all(names.map(n => tab(n)));
  names.forEach((name, k) => {
    const t = tabs[k];
    const want = new Set(items.filter(i => i.tab === name).map(i => i.id));
    t.rows.filter(r => want.has(str(r['Line ID']))).forEach(r => data.push({ range: cell(name, t, 'Status', r._row), values: [[status]] }));
  });
  await writeCells(data);
  return { updated: data.length };
}

async function moveLine(b) {
  const to = str(b.to);
  if (!['Gai', 'Sandy'].includes(to)) bad('Choose Gai or Sandy.');
  const from = 'Check orders';
  const [t, dest, settings] = await Promise.all([tab(from), tab(to + ' orders'), tab('Settings')]);
  const row = t.rows.find(r => str(r['Line ID']) === str(b.lineId));
  if (!row) bad('That line was not found. Press Reload.');
  if (/^moved/i.test(str(row['Status']))) bad('This line was already moved.');
  if (dest.rows.some(r => str(r['Line ID']) === str(row['Line ID']))) bad('This line is already on the ' + to + ' tab.');
  const days = Number((settings.rows.find(r => str(r['Key']) === (to === 'Gai' ? 'gai_days' : 'sandy_days')) || {})['Value']) || (to === 'Gai' ? 35 : 84);
  const orderDate = str(row['Order date']) || perthToday();
  const base = /^\d{4}-\d{2}-\d{2}$/.test(orderDate) ? Date.parse(orderDate + 'T00:00:00Z') : Date.now();
  const due = new Date(base + days * 86400000).toISOString().slice(0, 10);
  const code = clean(b.factoryCode || row['Factory code'], 60);
  const cols = Object.keys(dest.head).sort((a, c) => dest.head[a] - dest.head[c]);
  const values = {
    'Order no.': str(row['Order no.']), 'Order date': orderDate, 'Customer': str(row['Customer']), 'Product': str(row['Product']),
    'Photo link': str(row['Photo link']), 'Factory code': code, 'Colour letter': str(row['Colour letter']), 'Size': str(row['Size']),
    'Qty': str(row['Qty']) || '1', 'Due date': due, 'Status': 'To order', 'Notes': 'Moved from Check orders on the dashboard ' + perthToday(),
    'Line ID': str(row['Line ID']), 'PO no.': ''
  };
  await Promise.all([
    appendRows(to + ' orders', [cols.map(c => values[c] ?? '')]),
    writeCells([{ range: cell(from, t, 'Status', row._row), values: [['Moved to ' + to]] }])
  ]);
  return { moved: 1 };
}

async function addRestock(b) {
  const f = str(b.factory);
  if (!['Gai', 'Sandy'].includes(f)) bad('Choose Gai or Sandy.');
  const items = (Array.isArray(b.items) ? b.items : []).filter(i => i && str(i.product));
  if (!items.length || items.length > 200) bad('Add between 1 and 200 products.');
  items.forEach(i => { const q = Number(i.qty); if (!Number.isInteger(q) || q < 1 || q > 999) bad('Each quantity must be a whole number from 1 to 999.'); });
  const name = f + ' orders';
  const [t, settings] = await Promise.all([tab(name), tab('Settings')]);
  const days = Number((settings.rows.find(r => str(r['Key']) === (f === 'Gai' ? 'gai_days' : 'sandy_days')) || {})['Value']) || (f === 'Gai' ? 35 : 84);
  const today = perthToday();
  const due = perthToday(days);
  const prefix = 'RESTOCK-' + today.replace(/-/g, '') + '-' + f[0];
  let n = t.rows.map(r => str(r['Line ID'])).filter(id => id.startsWith(prefix)).map(id => Number(id.slice(prefix.length)) || 0).reduce((a, c) => Math.max(a, c), 0);
  const cols = Object.keys(t.head).sort((a, c) => t.head[a] - t.head[c]);
  const out = items.map(i => {
    n += 1;
    const v = {
      'Order no.': 'RESTOCK', 'Order date': today, 'Customer': '', 'Product': clean(i.product, 200),
      'Photo link': /^https:\/\/cdn\.shopify\.com\//.test(str(i.photo)) ? str(i.photo) : '',
      'Factory code': clean(i.factoryCode, 60), 'Colour letter': clean(i.colour, 20), 'Size': clean(i.size, 120),
      'Qty': String(Number(i.qty)), 'Due date': due, 'Status': 'To order', 'Notes': 'Restock added on the dashboard ' + today,
      'Line ID': prefix + String(n).padStart(2, '0'), 'PO no.': ''
    };
    return cols.map(c => v[c] ?? '');
  });
  await appendRows(name, out);
  return { added: out.length };
}

async function xsQty(b) {
  const name = 'XS Amazon';
  const t = await tab(name);
  const row = t.rows.find(r => str(r['SKU / barcode']) === str(b.sku));
  if (!row) bad('That X.S product was not found. Press Reload.');
  const q = b.qty === '' || b.qty === null ? '' : Number(b.qty);
  if (q !== '' && (!Number.isInteger(q) || q < 0 || q > 9999)) bad('Quantity must be a whole number.');
  await writeCells([{ range: cell(name, t, 'Qty to order (Sally)', row._row), values: [[q === 0 ? '' : q]] }]);
  return { updated: 1 };
}

// Several X.S quantities at once (the "Add to X.S order list" button).
async function xsQtyMany(b) {
  const items = (Array.isArray(b.items) ? b.items : []).map(i => ({ sku: str(i && i.sku), qty: Number(i && i.qty) }));
  if (!items.length || items.length > 300) bad('Choose between 1 and 300 X.S pieces.');
  if (items.some(i => !i.sku || !Number.isInteger(i.qty) || i.qty < 0 || i.qty > 9999)) bad('Each quantity must be a whole number from 0 to 9999.');
  const name = 'XS Amazon';
  const t = await tab(name);
  const want = new Map(items.map(i => [i.sku, i.qty]));
  // 0 takes the piece off the X.S order list (the cell is emptied).
  const data = t.rows.filter(r => want.has(str(r['SKU / barcode']))).map(r => { const q = want.get(str(r['SKU / barcode'])); return { range: cell(name, t, 'Qty to order (Sally)', r._row), values: [[q === 0 ? '' : q]] }; });
  await writeCells(data);
  return { updated: data.length };
}

// The Amazon listings (from Seller Central): replaces the whole "Amazon listings" tab.
async function amazonListings(b) {
  const rows = (Array.isArray(b.rows) ? b.rows : []).map(r => ({
    sku: clean(r && r.sku, 40), asin: clean(r && r.asin, 20), title: clean(r && r.title, 200),
    qty: Number(r && r.qty), price: r && r.price !== '' && r.price != null ? Number(r.price) : '', status: clean(r && r.status, 40)
  })).filter(r => r.sku);
  if (!rows.length || rows.length > 3000) bad('The file has no Amazon listings in it. Use the "All Listings Report" from Seller Central.');
  if (rows.some(r => !Number.isFinite(r.qty) || r.qty < 0)) bad('Some listings have no quantity. Use the "All Listings Report" from Seller Central.');
  const name = 'Amazon listings';
  await ensureTab(name);
  await clearTab(name);
  const checked = perthToday() + ' (' + (clean(b.source, 40) || 'Seller Central') + ')';
  const values = [['SKU', 'ASIN', 'Title', 'Amazon qty', 'Price', 'Listing status', 'Checked']]
    .concat(rows.map(r => [r.sku, r.asin, r.title, r.qty, Number.isFinite(r.price) ? r.price : '', r.status, checked]));
  await writeCells([{ range: "'" + name + "'!A1", values }]);
  return { updated: rows.length };
}

async function setting(b) {
  const key = str(b.key);
  let v;
  if (NUM_SETTINGS[key]) v = numOrBlank(b.value === '' ? null : b.value, NUM_SETTINGS[key][0], NUM_SETTINGS[key][1], 'This value');
  else if (EMAIL_SETTINGS.includes(key)) {
    v = str(b.value);
    if (!v.split(/\s*,\s*/).every(e => /^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/.test(e))) bad('Type email addresses separated by commas.');
  } else bad('This setting cannot be changed on the dashboard.');
  if (v === '') bad('Type a value.');
  const name = 'Settings';
  const t = await tab(name);
  const row = t.rows.find(r => str(r['Key']) === key);
  if (!row && NEW_SETTINGS[key]) { await appendRows(name, [[NEW_SETTINGS[key][0], v, NEW_SETTINGS[key][1], key]]); return { updated: 1, added: true }; }
  if (!row) bad('That setting is missing on the sheet.');
  await writeCells([{ range: cell(name, t, 'Value', row._row), values: [[v]] }]);
  return { updated: 1 };
}

async function markSent(b) {
  const po = str(b.po);
  if (!/^PO-[A-Z]+-\d{4}-\d{2}-\d{2}(-\d+)?$/.test(po)) bad('Unknown PO number.');
  const [log, gai, sandy] = await Promise.all([tab('PO log'), tab('Gai orders'), tab('Sandy orders')]);
  const entry = log.rows.find(r => str(r['PO no.']) === po);
  if (!entry) bad('That PO is not in the PO log.');
  const data = [{ range: cell('PO log', log, 'Sent', entry._row), values: [['Yes ' + perthToday()]] }];
  let lines = 0;
  for (const [name, t] of [['Gai orders', gai], ['Sandy orders', sandy]]) {
    t.rows.filter(r => str(r['PO no.']) === po && str(r['Status']).toLowerCase() === 'to order').forEach(r => {
      data.push({ range: cell(name, t, 'Status', r._row), values: [['Ordered']] });
      lines += 1;
    });
  }
  await writeCells(data);
  return { po, lines };
}

// A customer order that needs a factory piece but was not picked up from ShipStation (e.g. stock shown in
// Shopify is not really there). Same columns as the ShipStation lines, Line ID = order no. + Shopify line key.
async function addCustomer(b) {
  const f = str(b.factory);
  if (!['Gai', 'Sandy'].includes(f)) bad('Choose Gai or Sandy.');
  const orderNo = clean(b.orderNo, 40), lineId = clean(b.lineId, 80), product = clean(b.product, 200);
  if (!/^(SS\d{3,6}|\d{6,12}-A)$/.test(orderNo)) bad('Order number not recognised.');
  if (!lineId.startsWith(orderNo + '-')) bad('Line ID must start with the order number.');
  if (!product) bad('Product is missing.');
  const q = Number(b.qty || 1); if (!Number.isInteger(q) || q < 1 || q > 99) bad('Quantity must be 1 to 99.');
  const od = str(b.orderDate); if (od && !/^\d{4}-\d{2}-\d{2}$/.test(od)) bad('Order date must be YYYY-MM-DD.');
  const name = f + ' orders';
  const [t, settings, others] = await Promise.all([tab(name), tab('Settings'), Promise.all(LINE_TABS.filter(x => x !== name).map(x => tab(x).catch(() => ({ rows: [] }))))]);
  if ([t].concat(others).some(x => x.rows.some(r => str(r['Line ID']) === lineId))) bad('That order line is already on the dashboard.');
  const days = Number((settings.rows.find(r => str(r['Key']) === (f === 'Gai' ? 'gai_days' : 'sandy_days')) || {})['Value']) || (f === 'Gai' ? 35 : 84);
  const today = perthToday();
  const cols = Object.keys(t.head).sort((a, c) => t.head[a] - t.head[c]);
  const v = {
    'Order no.': orderNo, 'Order date': od || today, 'Customer': clean(b.customer, 120), 'Product': product,
    'Photo link': /^https:\/\/cdn\.shopify\.com\//.test(str(b.photo)) ? str(b.photo) : '',
    'Factory code': clean(b.factoryCode, 60), 'Colour letter': clean(b.colour, 20), 'Size': clean(b.size, 120),
    'Qty': String(q), 'Due date': perthToday(days), 'Status': 'To order', 'Notes': clean(b.notes, 300) || 'Bespoke, added on the dashboard ' + today,
    'Line ID': lineId, 'PO no.': ''
  };
  await appendRows(name, [cols.map(c => v[c] ?? '')]);
  return { added: 1, due: v['Due date'] };
}

const ACTIONS = { noRestock, leadTime, line, lines, moveLine, addRestock, addCustomer, xsQty, xsQtyMany, amazonListings, setting, markSent };

export default async function handler(req, res) {
  const send = sender(res);
  if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });
  if (!process.env.DASHBOARD_PASSWORD || !sheetsReady()) return send(500, { error: 'The dashboard is not set up yet: the sheet connection is missing in Vercel.' });
  if (!signedIn(req)) return send(401, { error: 'Wrong password' });
  let b;
  try { b = await readBody(req); } catch (e) { return send(400, { error: 'The request could not be read.' }); }
  const fn = ACTIONS[b && b.action];
  if (!fn) return send(400, { error: 'Unknown change.' });
  if (b.action === 'markSent') {
    if (!orderPasswordSet()) return send(403, { error: 'The ORDER NOW password is not set up in Vercel yet (ORDER_PASSWORD).' });
    if (!orderAllowed(req)) return send(403, { error: 'Wrong ORDER NOW password.', orderPassword: true });
  }
  try {
    const out = await fn(b);
    return send(200, Object.assign({ ok: true }, out));
  } catch (e) {
    if (e instanceof Bad) return send(400, { error: e.message });
    return send(502, { error: 'The sheet could not be updated: ' + e.message });
  }
}
