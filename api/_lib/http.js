// Shared helpers for the dashboard's web addresses: password checks, reading the request body,
// and sending JSON answers. Files in api/_lib are helpers, not web addresses.

import { timingSafeEqual } from 'node:crypto';

export function same(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function sender(res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  return (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };
}

// Dashboard password (DASHBOARD_PASSWORD): needed for every read and every change.
export function signedIn(req) {
  const pw = process.env.DASHBOARD_PASSWORD;
  return !!pw && same(req.headers['x-dashboard-password'], pw);
}

// ORDER NOW password (ORDER_PASSWORD): needed on top, to make a PO or mark one as sent.
export function orderPasswordSet() { return !!String(process.env.ORDER_PASSWORD || '').trim(); }
export function orderAllowed(req) {
  // Spaces or a line break pasted around the password in Vercel, or added by a phone keyboard, are ignored.
  const pw = String(process.env.ORDER_PASSWORD || '').trim();
  return !!pw && same(String(req.headers['x-order-password'] || '').trim(), pw);
}

export async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 300000) throw new Error('too big'); }
  return JSON.parse(raw || '{}');
}

// Today's date in Perth, as YYYY-MM-DD.
export function perthToday(plusDays = 0) {
  const d = new Date(Date.now() + 8 * 3600 * 1000 + plusDays * 86400000);
  return d.toISOString().slice(0, 10);
}
