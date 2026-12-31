// Direct access to the "Haider's Inventory Forecast" Google Sheet from Vercel, with the
// inventory-dashboard service account (Vercel variables GOOGLE_SA_EMAIL and GOOGLE_SA_KEY).
// No n8n runs are used for reading or editing. Files in api/_lib are helpers, not web addresses.

import { createSign } from 'node:crypto';

export const SHEET_ID = process.env.SHEET_ID || '1dX6gm1U99G8q4Y-aQ4H1ORhuybRZGC0tNB0fcx_b6dU';
const API = 'https://sheets.googleapis.com/v4/spreadsheets/' + SHEET_ID;

export function sheetsReady() {
  return !!process.env.GOOGLE_SA_KEY && !!(process.env.GOOGLE_SA_EMAIL || /client_email/.test(process.env.GOOGLE_SA_KEY));
}

// Accepts the key however it was pasted into Vercel: the whole downloaded .json file, the
// "private_key" value with or without quotes, with \n written out or as real line breaks.
function readKeyFile() {
  const raw = String(process.env.GOOGLE_SA_KEY || '').trim();
  try { const j = JSON.parse(raw); if (j && j.private_key) return { key: j.private_key, email: j.client_email }; } catch (e) {}
  return { key: raw, email: '' };
}
function privateKey() {
  let k = readKeyFile().key.replace(/\\n/g, '\n').replace(/\\r/g, '');
  const m = k.match(/-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]*?)-----END (RSA )?PRIVATE KEY-----/);
  if (!m) {
    // Only the middle of the key was pasted (no BEGIN/END lines): put the lines back around it.
    const body = k.replace(/^["']|["',]+$/g, '').replace(/[\s]/g, '');
    if (/^[A-Za-z0-9+/=]{500,}$/.test(body)) return '-----BEGIN PRIVATE KEY-----\n' + body.match(/.{1,64}/g).join('\n') + '\n-----END PRIVATE KEY-----\n';
    return k;
  }
  const body = m[2].replace(/[^A-Za-z0-9+/=]/g, '');
  const kind = m[1] ? 'RSA PRIVATE KEY' : 'PRIVATE KEY';
  return '-----BEGIN ' + kind + '-----\n' + body.match(/.{1,64}/g).join('\n') + '\n-----END ' + kind + '-----\n';
}
function serviceEmail() {
  return (readKeyFile().email || String(process.env.GOOGLE_SA_EMAIL || '')).trim();
}
export function keyShape() {
  const raw = String(process.env.GOOGLE_SA_KEY || '');
  return { length: raw.trim().length, hasBegin: /BEGIN (RSA )?PRIVATE KEY/.test(raw), hasEnd: /END (RSA )?PRIVATE KEY/.test(raw), wholeFile: /"private_key"/.test(raw) };
}

let cached = null;
async function token() {
  if (cached && cached.exp > Date.now() + 60000) return cached.token;
  const now = Math.floor(Date.now() / 1000);
  const b64 = o => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({
    iss: serviceEmail(),
    scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600
  });
  const signer = createSign('RSA-SHA256');
  signer.update(head + '.' + claim);
  let sig;
  try { sig = signer.sign(privateKey()).toString('base64url'); }
  catch (e) { throw new Error('GOOGLE_SA_KEY in Vercel is not a valid private key (copy everything from -----BEGIN to END PRIVATE KEY-----).'); }
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error('Google sign-in failed: ' + (j.error_description || j.error || r.status));
  cached = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return cached.token;
}

async function call(path, init = {}) {
  const t = await token();
  const r = await fetch(API + path, {
    ...init,
    headers: { authorization: 'Bearer ' + t, 'content-type': 'application/json', ...(init.headers || {}) },
    signal: AbortSignal.timeout(20000)
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) {
    const msg = (j.error && j.error.message) || ('HTTP ' + r.status);
    if (r.status === 403 || r.status === 404) throw new Error('The sheet is not shared with the service account (' + msg + ').');
    throw new Error('Google Sheets said: ' + msg);
  }
  return j;
}

const q = s => "'" + String(s).replace(/'/g, "''") + "'";

// Reads whole tabs. Returns { tabName: [[row], ...] }.
export async function readTabs(tabs, render = 'UNFORMATTED_VALUE') {
  const params = new URLSearchParams({ valueRenderOption: render, dateTimeRenderOption: 'FORMATTED_STRING' });
  tabs.forEach(t => params.append('ranges', q(t)));
  const j = await call('/values:batchGet?' + params.toString());
  const out = {};
  (j.valueRanges || []).forEach((vr, i) => { out[tabs[i]] = vr.values || []; });
  return out;
}

// [[header...], [row...]] -> [{ header: value, _row: sheetRowNumber }]
export function toObjects(values) {
  if (!values || !values.length) return [];
  const head = values[0].map(h => String(h || '').trim());
  const out = [];
  for (let i = 1; i < values.length; i++) {
    const row = values[i] || [];
    if (!row.some(v => v !== '' && v !== null && v !== undefined)) continue;
    const o = { _row: i + 1 };
    head.forEach((h, c) => { if (h) o[h] = row[c] === undefined ? '' : row[c]; });
    out.push(o);
  }
  return out;
}

export function colLetter(n) { // 1 -> A
  let s = '';
  while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

// data: [{ range: "'Tab'!A2", values: [[...]] }]
export async function writeCells(data, input = 'RAW') {
  if (!data.length) return { totalUpdatedCells: 0 };
  return call('/values:batchUpdate', { method: 'POST', body: JSON.stringify({ valueInputOption: input, data }) });
}

export async function appendRows(tab, rows, input = 'RAW') {
  if (!rows.length) return {};
  return call('/values/' + encodeURIComponent(q(tab) + '!A1') + ':append?valueInputOption=' + input + '&insertDataOption=INSERT_ROWS', { method: 'POST', body: JSON.stringify({ values: rows }) });
}

export async function tabNames() {
  const j = await call('?fields=sheets.properties.title');
  return (j.sheets || []).map(s => s.properties.title);
}

// Adds a tab if it is not on the sheet yet.
export async function ensureTab(name) {
  const names = await tabNames();
  if (names.includes(name)) return false;
  await call(':batchUpdate', { method: 'POST', body: JSON.stringify({ requests: [{ addSheet: { properties: { title: name } } }] }) });
  return true;
}

// Empties a whole tab (keeps the tab itself).
export async function clearTab(name) {
  return call('/values/' + encodeURIComponent(q(name)) + ':clear', { method: 'POST', body: '{}' });
}

// Reads the first tab of ANOTHER spreadsheet shared with the service account (used once, to load the sales history).
// Dates come back as serial numbers so they can be turned into YYYY-MM-DD exactly.
export async function readOtherSheet(id) {
  if (!/^[A-Za-z0-9_-]{20,80}$/.test(String(id))) throw new Error('Not a spreadsheet id.');
  const t = await token();
  const base = 'https://sheets.googleapis.com/v4/spreadsheets/' + id;
  const get = async url => {
    const r = await fetch(url, { headers: { authorization: 'Bearer ' + t }, signal: AbortSignal.timeout(20000) });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error('Google Sheets said: ' + ((j.error && j.error.message) || r.status));
    return j;
  };
  const meta = await get(base + '?fields=sheets.properties.title');
  const title = meta.sheets[0].properties.title;
  const j = await get(base + '/values/' + encodeURIComponent(q(title)) + '?valueRenderOption=UNFORMATTED_VALUE&dateTimeRenderOption=SERIAL_NUMBER');
  return j.values || [];
}
