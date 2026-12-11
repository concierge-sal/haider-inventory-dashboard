// Public connection check: says whether the dashboard can open the sheet with its service account.
// It shows no stock, order or customer data, only tab names and counts.
import { sheetsReady, tabNames, keyShape } from './_lib/google.js';

export default async function handler(req, res) {
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (!sheetsReady()) return res.end(JSON.stringify({ sheet: 'not set up', fix: 'Add GOOGLE_SA_EMAIL and GOOGLE_SA_KEY in Vercel, then redeploy.' }));
  try {
    const tabs = await tabNames();
    res.end(JSON.stringify({ sheet: 'connected', tabs }));
  } catch (e) {
    res.statusCode = 502;
    // keyShape only says what kind of text was pasted (length, start/end markers), never the key itself.
    res.end(JSON.stringify({ sheet: 'error', message: String(e.message || e).slice(0, 300), keyPasted: keyShape() }));
  }
}
