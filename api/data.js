// Vercel serverless function: checks the dashboard password, then fetches the
// forecast from the n8n data feed. The n8n address and key never reach the browser.
//
// Environment variables (set in Vercel > Project > Settings > Environment Variables):
//   DASHBOARD_PASSWORD  password the team types to open the dashboard
//   N8N_DATA_URL        https://sallyskoufis.app.n8n.cloud/webhook/haider-forecast-data
//   N8N_DATA_KEY        the key the n8n feed expects in the x-dashboard-key header

import { timingSafeEqual } from 'node:crypto';

function same(a, b) {
  const x = Buffer.from(String(a || ''));
  const y = Buffer.from(String(b || ''));
  return x.length === y.length && timingSafeEqual(x, y);
}

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  if (req.method !== 'GET') {
    res.statusCode = 405;
    return res.end(JSON.stringify({ error: 'Method not allowed' }));
  }

  const { DASHBOARD_PASSWORD, N8N_DATA_URL, N8N_DATA_KEY } = process.env;
  if (!DASHBOARD_PASSWORD || !N8N_DATA_URL || !N8N_DATA_KEY) {
    res.statusCode = 500;
    return res.end(JSON.stringify({ error: 'The dashboard is not set up yet: environment variables are missing in Vercel.' }));
  }

  if (!same(req.headers['x-dashboard-password'], DASHBOARD_PASSWORD)) {
    res.statusCode = 401;
    return res.end(JSON.stringify({ error: 'Wrong password' }));
  }

  try {
    const r = await fetch(N8N_DATA_URL, {
      headers: { 'x-dashboard-key': N8N_DATA_KEY },
      signal: AbortSignal.timeout(25000)
    });
    const text = await r.text();
    let data = null;
    try { data = JSON.parse(text); } catch (e) { data = null; }
    if (!r.ok || !data || !Array.isArray(data.rows)) {
      let why;
      if (r.status === 404) why = 'n8n says the feed address does not exist (404). Check N8N_DATA_URL and that the feed workflow is published.';
      else if (!r.ok) why = 'n8n answered with an error (' + r.status + '). Check the feed workflow\'s executions in n8n.';
      else if (!text.trim()) why = 'n8n answered with nothing. That usually means N8N_DATA_KEY does not match the key in the feed workflow.';
      else why = 'n8n answered, but not with forecast data.';
      res.statusCode = 502;
      return res.end(JSON.stringify({ error: 'The n8n data feed did not answer properly: ' + why }));
    }
    res.statusCode = 200;
    return res.end(JSON.stringify(data));
  } catch (e) {
    res.statusCode = 504;
    return res.end(JSON.stringify({ error: 'The n8n data feed took too long or could not be reached.' }));
  }
}
