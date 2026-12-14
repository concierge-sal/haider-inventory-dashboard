// GET /api/details: the full Shopify description of every product, for the dashboard to show next to
// items (PO lines, customer orders, Amazon listings, the photo pop-up). Read from the sheet's
// "Product descriptions" tab, which the morning run fills from Shopify. Needs the dashboard password.
// Kept in memory for 10 minutes, so moving around the dashboard does not read the sheet each time.

import { sender, signedIn } from './_lib/http.js';
import { sheetsReady, readTabs, toObjects } from './_lib/google.js';

const TAB = 'Product descriptions';
let cache = null; // { at, body }

export default async function handler(req, res) {
  const send = sender(res);
  if (req.method !== 'GET') return send(405, { error: 'Method not allowed' });
  if (!signedIn(req)) return send(401, { error: 'Wrong password' });
  if (!sheetsReady()) return send(200, { items: [], note: 'The sheet connection is not set up, so descriptions are not available.' });
  if (cache && Date.now() - cache.at < 10 * 60 * 1000 && req.query?.fresh !== '1') return send(200, cache.body);
  try {
    let values = [];
    try { values = (await readTabs([TAB], 'FORMATTED_VALUE'))[TAB]; }
    catch (e) { return send(200, { items: [], note: 'The Product descriptions tab is not there yet. It is made by the next morning run.' }); }
    const rows = toObjects(values);
    // [title, description, [SKUs], [variant names], website link]
    const items = rows.filter(r => String(r['Product'] || '').trim()).map(r => [
      String(r['Product']).trim(),
      String(r['Description'] || '').trim(),
      String(r['SKUs'] || '').split(/,\s*/).map(s => s.trim()).filter(Boolean),
      String(r['Variant names'] || '').split(' | ').map(s => s.trim()).filter(Boolean),
      String(r['Website link'] || '').trim()
    ]);
    const updated = rows.length ? String(rows[0]['Updated'] || '') : '';
    const body = { updated, items };
    cache = { at: Date.now(), body };
    return send(200, body);
  } catch (e) {
    return send(502, { error: 'The descriptions could not be read: ' + e.message });
  }
}
