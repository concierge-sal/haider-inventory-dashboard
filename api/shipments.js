// Shipments: factory PIs and invoices, from the moment a PI arrives until the pieces are on the shelf.
// Dashboard password only (anyone signed in can do all of this, Sally's choice 21 Dec).
//
// POST { action, ... }
//   read     { file: { name, type, data (base64) } }            -> reads one PI / invoice page with Claude (ANTHROPIC_API_KEY)
//   match    { factory, lines: [...] }                           -> matches the PI lines to our open Gai / Sandy lines and Shopify products
//   save     { shipment: {...}, lines: [...] }                   -> keeps the shipment, sets due dates on the matched lines,
//                                                                    adds PI lines that are not on our POs as Ordered (so they count as coming)
//   update   { id, shipDate?, eta?, due?, tracking?, status?, notes?, files? }
//   receive  { id, items: [{ ln, received }], handAdded?: true } -> adds the pieces to Shopify stock (through n8n), marks lines Arrived
//   file     { name, type, data (base64) }                       -> keeps the file in Drive > Purchase Orders (through n8n), returns its link
//   access   {}                                                  -> can n8n add stock in Shopify yet? (read-only check)
//   track    { id? }                                             -> live tracking from 17TRACK (TRACK17_KEY) for one or all open shipments
// GET ?cron=track (Vercel cron, twice a day) runs track for every open shipment.
//
// Tabs it adds the first time: Shipments, Shipment lines, Factory codes, Tracking.

import { sender, signedIn, readBody, perthToday } from './_lib/http.js';
import { sheetsReady, readTabs, toObjects, colLetter, writeCells, appendRows, ensureTab } from './_lib/google.js';

const str = v => String(v ?? '').trim();
const clean = (v, max = 300) => str(v).replace(/[\r\n\t]+/g, ' ').replace(/^[=+\-@]+/, '').slice(0, max);
class Bad extends Error {}
const bad = m => { throw new Bad(m); };
const MODEL_READ = process.env.PI_MODEL || 'claude-sonnet-5-5';
const MODEL_MATCH = process.env.PI_MATCH_MODEL || 'claude-sonnet-5-5';
const FACTORIES = ['Gai', 'Sandy'];

const TABS = {
  'Shipments': ['Shipment ID', 'Factory', 'PI / invoice no.', 'Status', 'PI date', 'Due date', 'Ship date', 'ETA at HQ', 'Tracking', 'PO no.', 'Lines', 'Pieces', 'Files', 'Notes', 'Added on', 'Received on'],
  'Shipment lines': ['Shipment ID', 'Ln', 'Factory item', 'Plating', 'Size', 'Description', 'Qty', 'Unit price', 'Result', 'Line IDs', 'Product', 'SKU', 'Received', 'Note'],
  'Factory codes': ['Factory', 'Factory item', 'Plating', 'Size', 'Product', 'SKU', 'Learned on'],
  'Tracking': ['Shipment ID', 'Number', 'Carrier', 'Status', 'Detail', 'Last scan', 'Last scan at', 'Location', 'Delivery from', 'Delivery to', 'Shipped on', 'Delivered on', 'Checked on', 'Error']
};
const STATUSES = ['In production', 'Shipped', 'Part arrived', 'Arrived', 'Cancelled'];

async function ensureTabs() {
  for (const [name, head] of Object.entries(TABS)) {
    if (await ensureTab(name)) await writeCells([{ range: "'" + name + "'!A1", values: [head] }]);
  }
}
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
const isDate = v => /^\d{4}-\d{2}-\d{2}$/.test(str(v));
const dateOrBlank = (v, label) => { const s = str(v); if (s && !isDate(s)) bad(label + ' must be a date (YYYY-MM-DD).'); return s; };

// ---------- Claude ----------
async function claude(model, system, content, maxTokens) {
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) bad('Reading PIs needs ANTHROPIC_API_KEY in Vercel (Settings > Environment Variables), then a redeploy.');
  const r = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }),
    signal: AbortSignal.timeout(55000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) bad('Claude could not read it (' + ((j.error && j.error.message) || r.status) + ').');
  const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) bad('Claude did not send back a list. Try a clearer photo.');
  try { return JSON.parse(m[0]); } catch (e) { bad('Claude sent back something that could not be read. Try again.'); }
}

const READ_PROMPT = `You read factory proforma invoices (PI), open-order statements and invoices sent to SALLY SKOUFIS, a jewellery brand in Fremantle, Australia, by its factories in Thailand (Gai and Sandy). You get one page or screenshot (a long list may be cut over several screenshots, so read only what is on this one).

Send back JSON only, no other words:
{"piNo":"","piDate":"","shipDate":"","dueDate":"","currency":"","kind":"pi|invoice|statement|other","lines":[{"ln":1,"code":"","size":"","qty":0,"um":"PC","price":0,"ext":0,"desc":"","plating":"","note":"","unclear":false}]}

Rules:
- One entry per numbered line on the page, in order. Skip headings, totals and page footers. If the page has no line items, send "lines": [].
- "ln" is the line number printed on the page. "code" is the item number exactly as printed (e.g. 2ES0285102100RP), never corrected.
- "size": ring sizes like "#6" or "#7.5" as printed; empty if none.
- "qty", "price", "ext" as numbers (Qty Open / Qty, Price / Price per unit, Ext Price / Amount).
- "desc": the description line in capitals (e.g. EAR CUFF SILVER CENTER WHITE CZ).
- "plating": the plating codes printed under the description or in a Plate column: GP, RP, BP, or combinations written like "RP+BP". Keep words like "on pave" in note.
- "note": anything else printed for that line: sizes in brackets, factory model refs (e.g. ES02314 (62365)), and Thai notes translated to short English (e.g. "customer's stones", "make wider", "hang customer tag", "hand-set", "wax-set", "buy CA").
- Dates as YYYY-MM-DD. Dates on these papers are day first (20/01/27 is 2027-01-20). dueDate is the Due column if all lines share it.
- If you cannot read a value, give your best reading and set "unclear": true.`;

const MATCH_PROMPT = `You match lines of a factory PI (proforma invoice) or invoice to SALLY SKOUFIS's own order lines and Shopify products. Jewellery: earrings, ear cuffs, necklaces, rings, bracelets.

How the factory writes things:
- Item number like 2ES0285102100RP: the style is the letters and first 5 digits after the leading 2 (ES02851 = a style). The digits after it are the stone/version, the last letters are a plating. Our own factory codes are often only the style, and are sometimes wrong, so never trust a code alone: product type, stone, plating, size and quantity decide.
- Plating: GP = 18K gold / 18K gold vermeil / yellow gold. RP = sterling silver / premium silver rhodium / white (and "Platinum" white). BP = black rhodium / platinum black / premium black rhodium. RP+BP two-tone is usually our "Platinum".
- Stones: WHITE CZ = White Diamonds. BLACK CZ = Black Diamonds. CHAMPAGNE (CHAMPANGE) CZ = Champagne Diamonds. GREEN NANO / GREEN GLASS / GREEN CZ = Emerald. SYN.RED = Ruby. LAPIZ = Lapis Lazuli. SYN.TURQUOISE = Turquoise. PEARL SHELL = Natural Pearl Shell (white or pink). FRESH WATER PEARL = White Pearl. ENAMEL BLACK = Black Enamel.
- Sizes: #7 = US 7.
- A style can be several of our products (e.g. a necklace and a lariat) - use the description, stone and plating.

You get: PI lines; OPEN LINES (our order lines with lineId, order no, product, size, qty, PO, status - customer orders have an SS number, restock says RESTOCK); CATALOGUE (Shopify "Product - Variant" | SKU) for this factory; LEARNED codes from earlier PIs (trust these most).

Send back JSON only:
{"lines":[{"ln":1,"matches":[{"lineId":"...","qty":1}],"sku":"","product":"","confidence":"high|medium|low","why":""}]}
- "matches": which open lines this PI line covers and how many pieces of each. One PI line can cover several of our lines (e.g. 1 customer + 2 restock). Never give one open line more pieces in total than its qty across all PI lines. If nothing fits, [].
- "sku" and "product": the Shopify product this PI line is (exact SKU and "Product - Variant" from the CATALOGUE), also when there is no open line. "" if you are not sure.
- "why": a few plain words, e.g. "Cosmic Ear Cuff white, silver" or "plating differs: PI says RP, we ordered 18K gold". Mention when quantities differ or the line looks like a repeat of another PI line.`;

async function read(b) {
  const f = b.file || {};
  const type = str(f.type).toLowerCase();
  const data = str(f.data);
  // Excel and CSV: the page turns them into plain text first.
  if (typeof f.text === 'string' && f.text.trim()) {
    const out = await claude(MODEL_READ, READ_PROMPT, [{ type: 'text', text: 'This is a spreadsheet (' + clean(f.name, 120) + ') as CSV text. Read it the same way.\n\n' + f.text.slice(0, 150000) }], 16000);
    return shapeRead(out);
  }
  if (!data) bad('No file.');
  if (data.length > 4200000) bad('That file is too big. Send a smaller photo, or one page at a time.');
  let block;
  if (type === 'application/pdf') block = { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  else if (/^image\/(jpeg|png|webp|gif)$/.test(type)) block = { type: 'image', source: { type: 'base64', media_type: type, data } };
  else bad('Send a photo, screenshot or PDF. For Excel files the page reads them itself.');
  const out = await claude(MODEL_READ, READ_PROMPT, [block, { type: 'text', text: 'Read this page. File name: ' + clean(f.name, 120) }], 8000);
  return shapeRead(out);
}
function shapeRead(out) {
  const lines = (Array.isArray(out.lines) ? out.lines : []).map(l => ({
    ln: Number(l.ln) || null, code: clean(l.code, 40), size: clean(l.size, 20), qty: Number(l.qty) || 0, um: clean(l.um, 6),
    price: Number(l.price) || 0, ext: Number(l.ext) || 0, desc: clean(l.desc, 160), plating: clean(l.plating, 30), note: clean(l.note, 200), unclear: !!l.unclear
  })).filter(l => l.code || l.desc);
  return { piNo: clean(out.piNo, 60), piDate: isDate(out.piDate) ? out.piDate : '', shipDate: isDate(out.shipDate) ? out.shipDate : '', dueDate: isDate(out.dueDate) ? out.dueDate : '', currency: clean(out.currency, 10), kind: clean(out.kind, 20), lines };
}

async function matchLines(b) {
  const factory = str(b.factory);
  if (!FACTORIES.includes(factory)) bad('Choose Gai or Sandy.');
  const pi = (Array.isArray(b.lines) ? b.lines : []).slice(0, 400).map(l => ({ ln: Number(l.ln) || 0, code: clean(l.code, 40), size: clean(l.size, 20), qty: Number(l.qty) || 0, desc: clean(l.desc, 160), plating: clean(l.plating, 30), note: clean(l.note, 200) }));
  if (!pi.length) bad('No PI lines to match.');
  const t = await readTabs([factory + ' orders', 'Forecast'], 'FORMATTED_VALUE');
  let codes = [];
  try { codes = toObjects((await readTabs(['Factory codes'], 'FORMATTED_VALUE'))['Factory codes']).filter(r => str(r['Factory']) === factory); } catch (e) { codes = []; }
  const open = toObjects(t[factory + ' orders']).filter(r => str(r['Line ID']) && !/^(arrived|cancel)/i.test(str(r['Status'])));
  const cat = toObjects(t['Forecast']).filter(r => str(r['Product']) && str(r['SKU']) && (!str(r['Factory']) || str(r['Factory']) === factory));
  const openTxt = open.map(r => [str(r['Line ID']), str(r['Order no.']), str(r['Product']), str(r['Size']).slice(0, 40), 'qty ' + str(r['Qty']), str(r['PO no.']) || 'no PO', str(r['Status']), 'code ' + str(r['Factory code'])].join(' | ')).join('\n');
  const catTxt = cat.map(r => str(r['Product']) + (str(r['Variant']) && str(r['Variant']) !== 'Default Title' ? ' - ' + str(r['Variant']) : '') + ' | ' + str(r['SKU']).replace(/^'/, '')).join('\n');
  const learnTxt = codes.map(r => [str(r['Factory item']), str(r['Plating']), str(r['Size']), str(r['Product']), str(r['SKU'])].join(' | ')).join('\n');
  const chunks = [];
  for (let i = 0; i < pi.length; i += 40) chunks.push(pi.slice(i, i + 40));
  const answers = await Promise.all(chunks.map(ch => claude(MODEL_MATCH, MATCH_PROMPT, [{ type: 'text', text:
    'FACTORY: ' + factory + '\n\nPI LINES:\n' + ch.map(l => [l.ln, l.code, l.size, 'qty ' + l.qty, l.desc, l.plating, l.note].join(' | ')).join('\n') +
    '\n\nOPEN LINES (lineId | order | product | size | qty | PO | status | our code):\n' + (openTxt || '(none)') +
    '\n\nCATALOGUE (Product - Variant | SKU):\n' + catTxt +
    '\n\nLEARNED (factory item | plating | size | product | SKU):\n' + (learnTxt || '(none yet)') }], 8000)));
  const byLn = {};
  answers.forEach(a => (Array.isArray(a.lines) ? a.lines : []).forEach(l => { byLn[Number(l.ln)] = l; }));
  // Check what Claude sent: real line IDs only, and no open line used for more pieces than it has.
  const qtyOf = {}; open.forEach(r => { qtyOf[str(r['Line ID'])] = Number(r['Qty']) || 0; });
  const skuOk = new Set(cat.map(r => str(r['SKU']).replace(/^'/, '')));
  const used = {};
  const lines = pi.map(l => {
    const a = byLn[l.ln] || {};
    const matches = [];
    let warn = '';
    (Array.isArray(a.matches) ? a.matches : []).forEach(m => {
      const id = str(m.lineId), q = Math.max(0, Math.round(Number(m.qty) || 0));
      if (!(id in qtyOf) || !q) return;
      const left = qtyOf[id] - (used[id] || 0);
      const take = Math.min(q, left);
      if (take < q) warn = 'An order line was already used by another PI line.';
      if (take > 0) { matches.push({ lineId: id, qty: take }); used[id] = (used[id] || 0) + take; }
    });
    const sku = skuOk.has(str(a.sku)) ? str(a.sku) : '';
    return Object.assign({}, l, { matches, sku, product: sku ? clean(a.product, 160) : '', confidence: clean(a.confidence, 10) || 'low', why: [clean(a.why, 200), warn].filter(Boolean).join(' ') });
  });
  const openLines = open.map(r => ({ lineId: str(r['Line ID']), orderNo: str(r['Order no.']), product: str(r['Product']), size: str(r['Size']), qty: Number(r['Qty']) || 0, po: str(r['PO no.']), status: str(r['Status']), customer: !!str(r['Customer']) && !/^restock/i.test(str(r['Order no.'])) }));
  const catalogue = cat.map(r => ({ sku: str(r['SKU']).replace(/^'/, ''), name: str(r['Product']) + (str(r['Variant']) && str(r['Variant']) !== 'Default Title' ? ' - ' + str(r['Variant']) : '') }));
  return { factory, lines, open: openLines, catalogue };
}

async function save(b) {
  const s = b.shipment || {};
  const factory = str(s.factory);
  if (!FACTORIES.includes(factory)) bad('Choose Gai or Sandy.');
  const lines = (Array.isArray(b.lines) ? b.lines : []).slice(0, 400);
  if (!lines.length) bad('There are no lines to keep.');
  const piNo = clean(s.pi, 60);
  // Our PO for this PI (optional): written on matched lines that have none yet, and on new customer lines.
  const poNo = clean(s.po, 40);
  if (poNo && !/^PO-[A-Z]+-\d{4}-\d{2}-\d{2}(-\d+)?$/.test(poNo)) bad('Unknown PO number.');
  const due = dateOrBlank(s.due, 'Due date'), eta = dateOrBlank(s.eta, 'ETA'), shipDate = dateOrBlank(s.shipDate, 'Ship date'), piDate = dateOrBlank(s.piDate, 'PI date');
  await ensureTabs();
  const today = perthToday();
  const st = await tab('Shipments');
  const usedIds = new Set(st.rows.map(r => str(r['Shipment ID'])));
  let id = 'SH-' + factory.toUpperCase() + '-' + today, n = 2;
  while (usedIds.has(id)) id = 'SH-' + factory.toUpperCase() + '-' + today + '-' + n++;
  if (piNo && st.rows.some(r => str(r['Factory']) === factory && str(r['PI / invoice no.']) === piNo && str(r['Status']) !== 'Cancelled')) bad('PI ' + piNo + ' is already kept as a shipment. Open it there instead of adding it again.');

  const tabName = factory + ' orders';
  const lt = await tab(tabName);
  const byId = {}; lt.rows.forEach(r => { byId[str(r['Line ID'])] = r; });
  const when = eta || due;
  const data = [], newRows = [], lineRows = [], learn = [];
  const touched = new Set();
  const pos = new Set();
  let pieces = 0;
  const headOrder = Object.keys(lt.head).sort((a, b2) => lt.head[a] - lt.head[b2]);
  for (const l of lines) {
    const ln = Number(l.ln) || 0, qty = Math.max(0, Math.round(Number(l.qty) || 0));
    pieces += qty;
    const matches = (Array.isArray(l.matches) ? l.matches : []).filter(m => byId[str(m.lineId)]).map(m => ({ lineId: str(m.lineId), qty: Math.max(0, Math.round(Number(m.qty) || 0)) })).filter(m => m.qty);
    const ids = matches.map(m => m.lineId + ':' + m.qty);
    for (const m of matches) {
      const r = byId[m.lineId];
      touched.add(m.lineId);
      // forcePo: the PI shows these pieces belong to this PO, so a different PO number on the line is corrected.
      if (poNo && (s.forcePo ? str(r['PO no.']) !== poNo : !str(r['PO no.']))) { data.push({ range: cell(tabName, lt, 'PO no.', r._row), values: [[poNo]] }); pos.add(poNo); }
      else if (str(r['PO no.'])) pos.add(str(r['PO no.']));
      if (when) data.push({ range: cell(tabName, lt, 'Due date', r._row), values: [[when]] });
      if (str(r['Status']).toLowerCase() === 'to order') data.push({ range: cell(tabName, lt, 'Status', r._row), values: [['Ordered']] });
      const note = str(r['Notes']);
      if (!note.includes(id)) data.push({ range: cell(tabName, lt, 'Notes', r._row), values: [[(note ? note + ' · ' : '') + 'On ' + id + (piNo ? ' (PI ' + piNo + ')' : '')]] });
    }
    const covered = matches.reduce((t2, m) => t2 + m.qty, 0);
    const sku = clean(l.sku, 40), product = clean(l.product, 200);
    // Pieces on the PI that are not on our order lines: added as Ordered so the forecast counts them as coming.
    const extra = qty - covered;
    // A customer piece that is not on our order lines yet (e.g. a remake for an order that already shipped).
    const no = l.newOrder && typeof l.newOrder === 'object' ? l.newOrder : null;
    if (extra > 0 && no && /^[A-Z]{1,4}\d{3,7}$/.test(str(no.orderNo))) {
      const orderNo = str(no.orderNo), lineId = orderNo + '-' + id + '-' + ln;
      const row = {
        'Order no.': orderNo, 'Order date': dateOrBlank(no.orderDate, 'Order date') || today, 'Customer': clean(no.customer, 80), 'Product': product || clean(no.product, 200) || clean(l.desc, 160),
        'Photo link': /^https:\/\//.test(str(no.photo)) ? clean(no.photo, 400) : '', 'Factory code': clean(l.code, 40), 'Colour letter': clean(no.colour, 10), 'Size': clean(l.size, 30),
        'Qty': extra, 'Due date': when, 'Status': 'Ordered', 'Notes': clean(no.notes, 300) || ('From ' + (piNo ? 'PI ' + piNo : id)),
        'Line ID': lineId, 'PO no.': poNo || (piNo ? 'PI ' + piNo : id)
      };
      newRows.push(headOrder.map(h => row[h] === undefined ? '' : row[h]));
      ids.push(lineId + ':' + extra);
      if (poNo) pos.add(poNo);
    } else if (extra > 0 && l.addAsNew && sku && product) {
      const lineId = id + '-' + ln;
      const row = {
        'Order no.': 'RESTOCK', 'Order date': today, 'Customer': '', 'Product': product, 'Photo link': '', 'Factory code': clean(l.code, 40),
        'Colour letter': '', 'Size': clean(l.size, 30), 'Qty': extra, 'Due date': when, 'Status': 'Ordered',
        'Notes': 'From ' + (piNo ? 'PI ' + piNo : id) + ' - not on our POs', 'Line ID': lineId, 'PO no.': poNo || (piNo ? 'PI ' + piNo : id)
      };
      newRows.push(headOrder.map(h => row[h] === undefined ? '' : row[h]));
      ids.push(lineId + ':' + extra);
    }
    const result = clean(l.result, 40) || (no && extra > 0 ? 'Added as customer line' : covered === qty ? 'Matches' : covered === 0 ? 'Not on our POs' : covered < qty ? 'More than ordered' : 'Less than ordered');
    lineRows.push([id, ln, clean(l.code, 40), clean(l.plating, 30), clean(l.size, 20), clean(l.desc, 160), qty, Number(l.price) || '', result, ids.join(';'), product, sku, '', clean(l.note, 300)]);
    if (sku && product && l.code) learn.push([factory, clean(l.code, 40), clean(l.plating, 30), clean(l.size, 20), product, sku, today]);
  }
  await writeCells(data);
  if (newRows.length) await appendRows(tabName, newRows);
  await appendRows('Shipment lines', lineRows);
  // Learned codes: only ones not kept yet.
  try {
    const known = new Set(toObjects((await readTabs(['Factory codes'], 'FORMATTED_VALUE'))['Factory codes']).map(r => [r['Factory'], r['Factory item'], r['Plating'], r['Size']].map(str).join('|')));
    const fresh = learn.filter(r => !known.has(r.slice(0, 4).map(str).join('|')));
    if (fresh.length) await appendRows('Factory codes', fresh);
  } catch (e) { /* learning is a bonus */ }
  const status = shipDate ? 'Shipped' : 'In production';
  await appendRows('Shipments', [[id, factory, piNo, status, piDate, due, shipDate, eta, clean(s.tracking, 120), [...pos].join(', '), lines.length, pieces, clean(s.files, 1000), clean(s.notes, 500), today, '']]);
  return { id, lines: lines.length, pieces, matchedLines: touched.size, added: newRows.length };
}

async function update(b) {
  const id = str(b.id);
  const st = await tab('Shipments');
  const r = st.rows.find(x => str(x['Shipment ID']) === id);
  if (!r) bad('That shipment is not on the Shipments tab.');
  const data = [];
  const set = (col, v) => data.push({ range: cell('Shipments', st, col, r._row), values: [[v]] });
  if ('shipDate' in b) set('Ship date', dateOrBlank(b.shipDate, 'Ship date'));
  if ('eta' in b) set('ETA at HQ', dateOrBlank(b.eta, 'ETA'));
  if ('due' in b) set('Due date', dateOrBlank(b.due, 'Due date'));
  if ('tracking' in b) set('Tracking', clean(b.tracking, 120));
  if ('notes' in b) set('Notes', clean(b.notes, 500));
  if ('pi' in b) set('PI / invoice no.', clean(b.pi, 60));
  if ('files' in b) set('Files', clean(b.files, 1000));
  if ('status' in b) { if (!STATUSES.includes(str(b.status))) bad('Unknown status.'); set('Status', str(b.status)); }
  else if (str(b.shipDate) && str(r['Status']) === 'In production') set('Status', 'Shipped');
  // A new arrival date goes onto the order lines too.
  const when = str(b.eta) || str(b.due);
  if (when && isDate(when)) {
    const factory = str(r['Factory']);
    const sl = await tab('Shipment lines');
    const ids = new Set();
    sl.rows.filter(x => str(x['Shipment ID']) === id).forEach(x => str(x['Line IDs']).split(';').forEach(p => { const k = p.split(':')[0]; if (k) ids.add(k); }));
    if (FACTORIES.includes(factory) && ids.size) {
      const lt = await tab(factory + ' orders');
      lt.rows.filter(x => ids.has(str(x['Line ID'])) && !/^(arrived|cancel)/i.test(str(x['Status']))).forEach(x => data.push({ range: cell(factory + ' orders', lt, 'Due date', x._row), values: [[when]] }));
    }
  }
  await writeCells(data);
  return { updated: data.length };
}

// Choose (or change) the Shopify product of one shipment line, e.g. before receiving it.
async function setLine(b) {
  const id = str(b.id), ln = Number(b.ln) || 0, sku = clean(b.sku, 40), product = clean(b.product, 200);
  if (!sku || !product) bad('Choose a product from the list.');
  const [sl, shs] = await Promise.all([tab('Shipment lines'), tab('Shipments')]);
  const r = sl.rows.find(x => str(x['Shipment ID']) === id && Number(x['Ln']) === ln);
  if (!r) bad('That line is not on this shipment.');
  await writeCells([{ range: cell('Shipment lines', sl, 'Product', r._row), values: [[product]] }, { range: cell('Shipment lines', sl, 'SKU', r._row), values: [[sku]] }]);
  const sh = shs.rows.find(x => str(x['Shipment ID']) === id);
  if (sh && str(r['Factory item'])) {
    try { await appendRows('Factory codes', [[str(sh['Factory']), str(r['Factory item']), str(r['Plating']), str(r['Size']), product, sku, perthToday()]]); } catch (e) { /* bonus */ }
  }
  return { ln };
}

async function n8n(body) {
  const { N8N_DATA_URL, N8N_DATA_KEY, N8N_STOCK_URL } = process.env;
  const url = N8N_STOCK_URL || (N8N_DATA_URL || '').replace(/haider-forecast-data/, 'haider-forecast-stock');
  if (!url || !N8N_DATA_KEY) bad('The n8n connection is missing in Vercel.');
  const r = await fetch(url, { method: 'POST', headers: { 'x-dashboard-key': N8N_DATA_KEY, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(50000) });
  const j = await r.json().catch(() => null);
  if (r.status === 404) bad('The n8n "Receive stock" workflow is not published.');
  if (!r.ok || !j) bad('n8n did not answer properly (' + r.status + ').');
  return j;
}

async function receive(b) {
  const id = str(b.id);
  const items = (Array.isArray(b.items) ? b.items : []).map(i => ({ ln: Number(i.ln) || 0, received: Math.max(0, Math.round(Number(i.received) || 0)) })).filter(i => i.ln && i.received > 0);
  if (!items.length) bad('Type how many pieces arrived.');
  const [st, sl] = await Promise.all([tab('Shipments'), tab('Shipment lines')]);
  const sh = st.rows.find(x => str(x['Shipment ID']) === id);
  if (!sh) bad('That shipment is not on the Shipments tab.');
  const factory = str(sh['Factory']);
  const mine = sl.rows.filter(x => str(x['Shipment ID']) === id);
  const byLn = {}; mine.forEach(x => { byLn[Number(x['Ln'])] = x; });
  const rows = items.map(i => {
    const x = byLn[i.ln];
    if (!x) bad('Line ' + i.ln + ' is not on this shipment.');
    const before = Number(x['Received']) || 0, qty = Number(x['Qty']) || 0;
    if (before + i.received > qty + 50) bad('Line ' + i.ln + ': that is far more than the PI says.');
    return { x, add: i.received, before, qty, sku: str(x['SKU']).replace(/^'/, ''), name: str(x['Product']) };
  });
  // 1) Shopify stock (unless the team already added it by hand). One adjustment, safe to repeat: the key is fixed per receipt.
  let shop = { ok: true, added: [], problems: [] }, skipped = [];
  if (!b.handAdded) {
    const toAdd = rows.filter(r => r.sku);
    skipped = rows.filter(r => !r.sku).map(r => ({ ln: Number(r.x['Ln']), reason: 'No Shopify product chosen for this line' }));
    if (toAdd.length) {
      const key = ('rcv-' + id + '-' + rows.map(r => Number(r.x['Ln']) + 'x' + (r.before + r.add)).join('_')).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 110);
      shop = await n8n({ action: 'receive', key, reference: id, items: toAdd.map(r => ({ sku: r.sku, name: r.name, qty: r.add })) });
      if (!shop.ok) {
        const why = str(shop.reason);
        if (/access|scope|permission|denied/i.test(why)) bad('Shopify does not let the dashboard add stock yet (the "n8n order alerts" app needs the inventory permission). Tick "Already added in Shopify by hand" to only mark them arrived, or ask Claude to finish the Shopify set-up.');
        bad(why || 'Shopify did not add the stock. Nothing was changed.');
      }
    }
  }
  const failed = new Set((shop.problems || []).map(p => str(p.sku)));
  // 2) The sheet: Received on the shipment lines, Arrived on the order lines (customer pieces first).
  const data = [];
  const today = perthToday();
  let lt = null;
  if (FACTORIES.includes(factory)) lt = await tab(factory + ' orders');
  const ordById = {}; if (lt) lt.rows.forEach(r => { ordById[str(r['Line ID'])] = r; });
  const done = [], customers = [];
  for (const r of rows) {
    if (!b.handAdded && r.sku && failed.has(r.sku)) continue;
    if (!b.handAdded && !r.sku) continue;
    const total = r.before + r.add;
    data.push({ range: cell('Shipment lines', sl, 'Received', r.x._row), values: [[total]] });
    done.push({ ln: Number(r.x['Ln']), qty: r.add });
    // Pieces received so far go to the linked order lines in order: customer orders first, then restock.
    let left = total;
    const links = str(r.x['Line IDs']).split(';').map(p => ({ id: p.split(':')[0], qty: Number(p.split(':')[1]) || 0 })).filter(p => p.id && ordById[p.id]);
    links.sort((a2, b2) => (/^restock/i.test(str(ordById[a2.id]['Order no.'])) ? 1 : 0) - (/^restock/i.test(str(ordById[b2.id]['Order no.'])) ? 1 : 0));
    for (const p of links) {
      const o = ordById[p.id];
      const got = Math.min(p.qty, left); left -= got;
      if (got >= p.qty && !/^(arrived|cancel)/i.test(str(o['Status']))) {
        data.push({ range: cell(factory + ' orders', lt, 'Status', o._row), values: [['Arrived']] });
        const note = str(o['Notes']);
        data.push({ range: cell(factory + ' orders', lt, 'Notes', o._row), values: [[(note ? note + ' · ' : '') + 'Received ' + today + ' (' + id + ')']] });
        if (!/^restock/i.test(str(o['Order no.'])) && str(o['Customer'])) customers.push({ orderNo: str(o['Order no.']), customer: str(o['Customer']), product: str(o['Product']), size: str(o['Size']) });
      }
    }
  }
  // 3) The shipment's status.
  const recv = {}; mine.forEach(x => { recv[Number(x['Ln'])] = Number(x['Received']) || 0; });
  done.forEach(d => { recv[d.ln] = (recv[d.ln] || 0) + d.qty; });
  const all = mine.every(x => (recv[Number(x['Ln'])] || 0) >= (Number(x['Qty']) || 0));
  if (done.length) {
    data.push({ range: cell('Shipments', st, 'Status', sh._row), values: [[all ? 'Arrived' : 'Part arrived']] });
    data.push({ range: cell('Shipments', st, 'Received on', sh._row), values: [[today]] });
  }
  await writeCells(data);
  return { id, received: done.reduce((t2, d) => t2 + d.qty, 0), lines: done.length, problems: (shop.problems || []).concat(skipped), customers, status: done.length ? (all ? 'Arrived' : 'Part arrived') : str(sh['Status']), handAdded: !!b.handAdded };
}

async function keepFile(b) {
  const data = str(b.data);
  if (!data) bad('No file.');
  if (data.length > 4200000) bad('That file is too big to keep (about 3 MB at most).');
  const j = await n8n({ action: 'saveFile', name: clean(b.name, 120) || 'invoice', mimeType: clean(b.type, 80), data });
  if (!j.ok || !/^https:\/\/drive\.google\.com\//.test(str(j.url))) bad(str(j.reason) || 'The file could not be kept in Drive.');
  return { url: j.url };
}

async function access() {
  const j = await n8n({ action: 'scopes' });
  return { canAddStock: !!j.canAdjust, canRead: !!process.env.ANTHROPIC_API_KEY };
}

// Give spare (restock) pieces on a shipment line to customer orders, so those customers are not ordered again.
// { id, ln, lineIds: [customer Line IDs] }: each customer line takes 1 piece from the line's restock pieces.
async function allocate(b) {
  const id = str(b.id), ln = Number(b.ln) || 0;
  const want = (Array.isArray(b.lineIds) ? b.lineIds : []).map(str).filter(Boolean).slice(0, 50);
  const release = (Array.isArray(b.release) ? b.release : []).map(str).filter(Boolean).slice(0, 50);
  if (!want.length && !release.length) bad('Choose the customer lines.');
  const [st, sl] = await Promise.all([tab('Shipments'), tab('Shipment lines')]);
  const sh = st.rows.find(x => str(x['Shipment ID']) === id);
  if (!sh) bad('That shipment is not on the Shipments tab.');
  const factory = str(sh['Factory']);
  if (!FACTORIES.includes(factory)) bad('Unknown factory.');
  const x = sl.rows.find(r => str(r['Shipment ID']) === id && Number(r['Ln']) === ln);
  if (!x) bad('That line is not on this shipment.');
  const name = factory + ' orders';
  const lt = await tab(name);
  const byId = {}; lt.rows.forEach(r => { byId[str(r['Line ID'])] = r; });
  const parts = str(x['Line IDs']).split(';').filter(Boolean).map(p => ({ id: p.split(':')[0], qty: Number(p.split(':')[1]) || 0 }));
  const data = [];
  // Release: a customer line put on this shipment line by mistake gives its piece back to the restock pieces.
  for (const lid of release) {
    const i = parts.findIndex(p => p.id === lid);
    if (i < 0 || /^restock/i.test(str((byId[lid] || {})['Order no.']))) bad(lid + ' is not a customer line on this shipment line.');
    const back = parts[i].qty; parts.splice(i, 1);
    const rp = parts.find(p => byId[p.id] && /^restock/i.test(str(byId[p.id]['Order no.'])));
    if (rp) {
      const r = byId[rp.id], was = /^cancel/i.test(str(r['Status'])) ? 0 : (Number(r['Qty']) || 0);
      rp.qty += back;
      r['Qty'] = String(was + back); if (!was) r['Status'] = 'Ordered';
      data.push({ range: cell(name, lt, 'Qty', r._row), values: [[r['Qty']]] });
      if (!was) data.push({ range: cell(name, lt, 'Status', r._row), values: [['Ordered']] });
    }
  }
  const spare = parts.filter(p => byId[p.id] && /^restock/i.test(str(byId[p.id]['Order no.'])) && p.qty > 0);
  const free = spare.reduce((t, p) => t + p.qty, 0);
  if (want.length > free) bad('Only ' + free + ' spare piece' + (free === 1 ? '' : 's') + ' on this line.');
  const po = str((parts.map(p => byId[p.id]).find(r => r && str(r['PO no.'])) || {})['PO no.']) || str(sh['PO no.']).split(',')[0].trim();
  const due = str(sh['ETA at HQ']) || str(sh['Due date']);
  const today = perthToday();
  let take = want.length;
  for (const p of spare) {
    if (!take) break;
    const n = Math.min(take, p.qty); take -= n; p.qty -= n;
    const r = byId[p.id];
    const left = (Number(r['Qty']) || 0) - n;
    data.push({ range: cell(name, lt, 'Qty', r._row), values: [[left > 0 ? String(left) : String(Number(r['Qty']) || 0)]] });
    if (left <= 0) data.push({ range: cell(name, lt, 'Status', r._row), values: [['Cancelled']] });
    data.push({ range: cell(name, lt, 'Notes', r._row), values: [[(str(r['Notes']) ? str(r['Notes']) + ' · ' : '') + n + ' given to customer orders ' + today + (left <= 0 ? ' (all of them)' : '')]] });
  }
  for (const lid of want) {
    const r = byId[lid];
    if (!r) bad('Line ' + lid + ' was not found. Press Reload.');
    if (/^(arrived|cancel|moved)/i.test(str(r['Status']))) bad(str(r['Order no.']) + ' is already ' + str(r['Status']) + '.');
    if (parts.some(p => p.id === lid)) bad(str(r['Order no.']) + ' is already on this line.');
    data.push({ range: cell(name, lt, 'Status', r._row), values: [['Ordered']] });
    if (po) data.push({ range: cell(name, lt, 'PO no.', r._row), values: [[po]] });
    if (due) data.push({ range: cell(name, lt, 'Due date', r._row), values: [[due]] });
    data.push({ range: cell(name, lt, 'Notes', r._row), values: [[(str(r['Notes']) ? str(r['Notes']) + ' · ' : '') + 'On ' + id + ' (spare piece, ' + today + ')']] });
    parts.push({ id: lid, qty: 1 });
  }
  const ids = parts.filter(p => p.qty > 0).map(p => p.id + ':' + p.qty).join(';');
  data.push({ range: cell('Shipment lines', sl, 'Line IDs', x._row), values: [[ids]] });
  await writeCells(data);
  return { allocated: want.length, po, due };
}

// ---------- Live tracking (17TRACK) ----------
// TRACK17_KEY in Vercel. Each tracking number in a shipment's Tracking box is registered once with 17TRACK,
// then read on every check. Results go on the Tracking tab; a first scan marks the shipment Shipped (with
// its ship date), and the carrier's delivery estimate becomes the ETA at HQ (and the order lines' due date).
const T17 = 'https://api.17track.net/track/v2.4/';
const SHIPPED_LIKE = /^(InTransit|OutForDelivery|AvailableForPickup|Delivered|DeliveryFailure|Exception)$/;
const day = iso => (str(iso).match(/^\d{4}-\d{2}-\d{2}/) || [''])[0];
function trackNumbers(v) { return [...new Set(str(v).toUpperCase().split(/[\s,;/]+/).map(x => x.replace(/[^A-Z0-9]/g, '')).filter(x => x.length >= 6 && x.length <= 40))]; }
async function t17(path, body) {
  const r = await fetch(T17 + path, { method: 'POST', headers: { '17token': process.env.TRACK17_KEY, 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(20000) });
  const j = await r.json().catch(() => null);
  if (!r.ok || !j) throw new Error('17TRACK answered ' + r.status);
  if (j.code && j.code !== 0) throw new Error('17TRACK error ' + j.code + (j.data && j.data.errors && j.data.errors[0] ? ': ' + j.data.errors[0].message : ''));
  return j.data || {};
}
async function track(b) {
  if (!process.env.TRACK17_KEY) bad('Live tracking needs TRACK17_KEY in Vercel (Settings > Environment Variables), then a redeploy.');
  await ensureTabs();
  const [st, tt] = await Promise.all([tab('Shipments'), tab('Tracking')]);
  const only = str(b.id);
  const ships = st.rows.filter(r => str(r['Shipment ID']) && (only ? str(r['Shipment ID']) === only : !/^(arrived|cancelled)$/i.test(str(r['Status']))) && trackNumbers(r['Tracking']).length);
  if (!ships.length) return { tracked: 0, shipments: 0 };
  const known = {}; tt.rows.forEach(r => { known[str(r['Shipment ID']) + '|' + str(r['Number'])] = r; });
  const wanted = [];
  ships.forEach(r => trackNumbers(r['Tracking']).forEach(n => wanted.push({ id: str(r['Shipment ID']), n })));
  const nums = [...new Set(wanted.map(w => w.n))];
  // Register numbers not seen before (17TRACK only reads registered numbers; registering twice is harmless).
  const fresh = nums.filter(n => !wanted.some(w => w.n === n && known[w.id + '|' + n]));
  for (let i = 0; i < fresh.length; i += 40) { try { await t17('register', fresh.slice(i, i + 40).map(number => ({ number }))); } catch (e) { /* reported per number below */ } }
  const info = {}, errs = {};
  for (let i = 0; i < nums.length; i += 40) {
    const d = await t17('gettrackinfo', nums.slice(i, i + 40).map(number => ({ number })));
    (d.accepted || []).forEach(a => { info[str(a.number).toUpperCase()] = a; });
    (d.rejected || []).forEach(x => { errs[str(x.number).toUpperCase()] = (x.error && x.error.message) || 'Not found'; });
  }
  const today = perthToday(), now = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const head = TABS['Tracking'], cells = [], add = [];
  const perShip = {};
  for (const w of wanted) {
    const a = info[w.n], ti = (a && a.track_info) || {};
    const ls = ti.latest_status || {}, le = ti.latest_event || {}, tm = ti.time_metrics || {}, ed = tm.estimated_delivery_date || {};
    const prov = (((ti.tracking || {}).providers || [])[0] || {}).provider || {};
    const ms = ti.milestone || [];
    const msDay = k => day((ms.find(m => m.key_stage === k && m.time_iso) || {}).time_iso);
    const status = str(ls.status) || (errs[w.n] ? 'NotFound' : 'Pending');
    const rowv = {
      'Shipment ID': w.id, 'Number': w.n, 'Carrier': clean(prov.name, 60), 'Status': status, 'Detail': clean(ls.sub_status_descr || ls.sub_status, 120),
      'Last scan': clean(le.description, 200), 'Last scan at': clean(le.time_iso, 40), 'Location': clean(le.location, 80),
      'Delivery from': day(ed.from), 'Delivery to': day(ed.to), 'Shipped on': msDay('PickedUp') || msDay('InTransit'), 'Delivered on': msDay('Delivered'),
      'Checked on': now, 'Error': a ? '' : clean(errs[w.n] || 'No answer yet', 120)
    };
    const old = known[w.id + '|' + w.n];
    if (old) head.forEach(h => { if (tt.head[h]) cells.push({ range: cell('Tracking', tt, h, old._row), values: [[rowv[h]]] }); });
    else add.push(head.map(h => rowv[h]));
    (perShip[w.id] = perShip[w.id] || []).push(rowv);
  }
  if (cells.length) await writeCells(cells);
  if (add.length) await appendRows('Tracking', add);
  // Move shipments along: first scan = Shipped (+ ship date); carrier estimate = ETA at HQ.
  const changed = [];
  for (const r of ships) {
    const id = str(r['Shipment ID']), rs = perShip[id] || [];
    const u = { id };
    const scanned = rs.filter(x => SHIPPED_LIKE.test(x.Status));
    if (scanned.length && str(r['Status']) === 'In production') { u.status = 'Shipped'; const sd = scanned.map(x => x['Shipped on']).filter(Boolean).sort()[0] || today; if (!str(r['Ship date'])) u.shipDate = sd; }
    const est = rs.map(x => x['Delivery to'] || x['Delivery from']).filter(Boolean).sort().pop();
    if (est && est !== str(r['ETA at HQ']) && !/^arrived/i.test(str(r['Status']))) u.eta = est;
    if (Object.keys(u).length > 1) { await update(u); changed.push(id); }
  }
  return { tracked: wanted.length, shipments: ships.length, changed, delivered: Object.entries(perShip).filter(([, v]) => v.length && v.every(x => x.Status === 'Delivered')).map(([k]) => k) };
}

const ACTIONS = { read, match: matchLines, save, update, setLine, receive, file: keepFile, access, allocate, track };

export default async function handler(req, res) {
  const send = sender(res);
  // Vercel cron (vercel.json): refresh live tracking twice a day. With CRON_SECRET set, Vercel sends it as a Bearer token.
  if (req.method === 'GET' && /[?&]cron=track\b/.test(req.url || '')) {
    const secret = process.env.CRON_SECRET, auth = String(req.headers.authorization || '');
    const ok = secret ? auth === 'Bearer ' + secret : /vercel-cron/i.test(String(req.headers['user-agent'] || ''));
    if (!ok) return send(401, { error: 'Not allowed' });
    if (!process.env.TRACK17_KEY || !sheetsReady()) return send(200, { ok: true, skipped: 'Tracking is not set up' });
    try { return send(200, Object.assign({ ok: true }, await track({}))); } catch (e) { return send(200, { ok: false, error: e.message }); }
  }
  if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });
  if (!process.env.DASHBOARD_PASSWORD || !sheetsReady()) return send(500, { error: 'The dashboard is not set up yet: the sheet connection is missing in Vercel.' });
  if (!signedIn(req)) return send(401, { error: 'Wrong password' });
  let b;
  try { b = await readBody(req); } catch (e) { return send(400, { error: 'The request could not be read (a file may be too big).' }); }
  const fn = ACTIONS[b && b.action];
  if (!fn) return send(400, { error: 'Unknown request.' });
  try {
    return send(200, Object.assign({ ok: true }, await fn(b)));
  } catch (e) {
    if (e instanceof Bad) return send(400, { error: e.message });
    return send(502, { error: 'Something went wrong: ' + e.message });
  }
}
