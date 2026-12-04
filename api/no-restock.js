// Vercel serverless function: marks products as "No restock needed" (or puts them back).
// Checks the dashboard password, then asks the n8n "mark no restock" workflow to set or clear
// the No restock column on the Lead times & incoming tab. The sheet's Status formula reads that
// column, so flagged products show NO RESTOCK and drop out of Order now / Order soon and emails.
//
// Uses the same environment variables as api/data.js. The n8n address is the data feed address
// with "haider-forecast-data" swapped for "haider-forecast-no-restock", unless N8N_WRITE_URL is set.

import { timingSafeEqual } from 'node:crypto';

function same(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

async function readBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string') return JSON.parse(req.body || '{}');
  let raw = '';
  for await (const chunk of req) { raw += chunk; if (raw.length > 200000) throw new Error('too big'); }
  return JSON.parse(raw || '{}');
}

const SKU = /^[A-Za-z0-9._\-\/]{1,40}$/;

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  const send = (code, obj) => { res.statusCode = code; res.end(JSON.stringify(obj)); };

  if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });

  const { DASHBOARD_PASSWORD, N8N_DATA_URL, N8N_DATA_KEY, N8N_WRITE_URL } = process.env;
  if (!DASHBOARD_PASSWORD || !N8N_DATA_URL || !N8N_DATA_KEY) {
    return send(500, { error: 'The dashboard is not set up yet: environment variables are missing in Vercel.' });
  }
  if (!same(req.headers['x-dashboard-password'], DASHBOARD_PASSWORD)) return send(401, { error: 'Wrong password' });

  let body;
  try { body = await readBody(req); } catch (e) { return send(400, { error: 'The request could not be read.' }); }
  const skus = Array.isArray(body && body.skus) ? body.skus.map(s => String(s || '').trim()) : [];
  const clean = [...new Set(skus.filter(s => SKU.test(s)))];
  if (!clean.length || clean.length > 1000 || typeof body.noRestock !== 'boolean') {
    return send(400, { error: 'Choose between 1 and 1000 products that have a SKU.' });
  }

  const url = N8N_WRITE_URL || N8N_DATA_URL.replace(/haider-forecast-data/, 'haider-forecast-no-restock');
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'x-dashboard-key': N8N_DATA_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ noRestock: body.noRestock, items: clean.map(sku => ({ sku })) }),
      signal: AbortSignal.timeout(25000)
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!r.ok || !data || data.ok !== true) {
      return send(502, { error: r.status === 404 ? 'The n8n "mark no restock" workflow is not published.' : 'The sheet could not be updated. Nothing was changed; try again.' });
    }
    return send(200, { ok: true, updated: data.updated || clean.length, noRestock: body.noRestock });
  } catch (e) {
    return send(504, { error: 'The sheet took too long to answer. Press Reload to see whether the change was saved.' });
  }
}
