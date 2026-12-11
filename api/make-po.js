// ORDER NOW on the dashboard: asks the n8n "Make PO (dashboard button)" workflow to make one PO for
// Gai, Sandy or X.S. Needs the dashboard password AND the ORDER NOW password (ORDER_PASSWORD).
// The n8n address is the data feed address with "haider-forecast-data" swapped for
// "haider-forecast-make-po", unless N8N_MAKE_PO_URL is set. Nothing is ever sent to a factory:
// n8n saves the Excel in Drive and emails it to concierge@ and Sally.
//
// POST { what: 'Gai'|'Sandy'|'XS', test?: true }

import { sender, signedIn, orderAllowed, orderPasswordSet, readBody } from './_lib/http.js';

export default async function handler(req, res) {
  const send = sender(res);
  if (req.method !== 'POST') return send(405, { error: 'Method not allowed' });
  const { N8N_DATA_URL, N8N_DATA_KEY, N8N_MAKE_PO_URL } = process.env;
  if (!process.env.DASHBOARD_PASSWORD || !N8N_DATA_KEY || !(N8N_MAKE_PO_URL || N8N_DATA_URL)) return send(500, { error: 'The dashboard is not set up yet: environment variables are missing in Vercel.' });
  if (!signedIn(req)) return send(401, { error: 'Wrong password' });
  if (!orderPasswordSet()) return send(403, { error: 'The ORDER NOW password is not set up in Vercel yet (ORDER_PASSWORD).' });
  if (!orderAllowed(req)) return send(403, { error: 'Wrong ORDER NOW password.', orderPassword: true });

  let b;
  try { b = await readBody(req); } catch (e) { return send(400, { error: 'The request could not be read.' }); }
  const what = String((b && b.what) || '');
  if (!['Gai', 'Sandy', 'XS'].includes(what)) return send(400, { error: 'Choose Gai, Sandy or X.S.' });

  const url = N8N_MAKE_PO_URL || N8N_DATA_URL.replace(/haider-forecast-data/, 'haider-forecast-make-po');
  try {
    const r = await fetch(url, {
      method: 'POST',
      headers: { 'x-dashboard-key': N8N_DATA_KEY, 'content-type': 'application/json' },
      body: JSON.stringify({ what, test: b.test === true }),
      signal: AbortSignal.timeout(28000)
    });
    const data = await r.json().catch(() => null);
    if (r.status === 404) return send(502, { error: 'The n8n "Make PO" workflow is not published yet.' });
    if (!r.ok || !data) return send(502, { error: 'n8n did not answer properly (' + r.status + '). Nothing was changed; try again.' });
    if (data.ok !== true) return send(200, { ok: false, reason: data.reason || 'Nothing to order.' });
    return send(200, data);
  } catch (e) {
    return send(504, { error: 'n8n took too long to answer. Check your email in a few minutes before trying again, so the PO is not made twice.' });
  }
}
