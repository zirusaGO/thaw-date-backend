const express = require('express');
const fetch = require('node-fetch');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

console.log('🚀 Thaw Date Backend v3 Starting...');

// ─── Firebase API key (from portal network tab) ───────────────────────────────
const FIREBASE_API_KEY = 'AlzaSyAuxBB3NPG8XmG6x_UsV8lpA7dBhZiNXgk';

// ─── Token cache — avoid re-authenticating on every scan ─────────────────────
const tokenCache = {};

async function getAuthToken(storeId) {
  const cached = tokenCache[storeId];
  if (cached && Date.now() < cached.expiresAt) {
    console.log('[AUTH] Using cached token for store', storeId);
    return cached.idToken;
  }

  console.log('[AUTH] Getting custom token for store', storeId);

  // Step 1: GET token from portal using storeId only
  const tokenRes = await fetch(
    `https://storeportal.cfgodigital.com/api/token?storeId=${storeId}`,
    {
      method: 'GET',
      headers: {
        'Origin': 'https://storeportal.cfgodigital.com',
        'Referer': 'https://storeportal.cfgodigital.com/',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
      },
      timeout: 12000
    }
  );

  const tokenData = await tokenRes.json().catch(() => ({}));
  console.log('[AUTH] Token endpoint status:', tokenRes.status, '| success:', tokenData.success);

  if (!tokenData.success || !tokenData.data) {
    throw new Error(`Failed to get portal token (HTTP ${tokenRes.status}): ${JSON.stringify(tokenData).substring(0, 150)}`);
  }

  const customToken = tokenData.data;

  // Step 2: Exchange custom token with Firebase for idToken
  console.log('[AUTH] Exchanging custom token with Firebase...');
  const exchRes = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${FIREBASE_API_KEY}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: customToken, returnSecureToken: true }),
      timeout: 10000
    }
  );

  const exchData = await exchRes.json().catch(() => ({}));
  console.log('[AUTH] Firebase exchange status:', exchRes.status);

  if (!exchData.idToken) {
    throw new Error('Firebase exchange failed: ' + JSON.stringify(exchData).substring(0, 150));
  }

  // Cache for 55 minutes
  tokenCache[storeId] = {
    idToken: exchData.idToken,
    expiresAt: Date.now() + 55 * 60 * 1000
  };

  console.log('[AUTH] ✅ Got idToken for store', storeId);
  return exchData.idToken;
}

// ─── SEARCH PRODUCT ──────────────────────────────────────────────────────────
app.post('/api/search-product', async (req, res) => {
  const { username, password, upc } = req.body;

  if (!upc) {
    return res.status(400).json({ success: false, error: 'UPC is required' });
  }

  // Derive storeId from username (e.g. "s723" or "0723" → "0723")
  const storeId = (username || '').replace(/\D/g, '').padStart(4, '0');
  if (!storeId || storeId === '0000') {
    return res.status(400).json({ success: false, error: 'Invalid store number' });
  }

  try {
    const idToken = await getAuthToken(storeId);

    // Portal uses UPC without the first digit for 12-digit barcodes
    // e.g. 699975900165 → 99975900165
    const portalUpc = upc.length > 11 ? upc.substring(1) : upc;
    console.log(`[ITEM] UPC "${upc}" → portal UPC "${portalUpc}" | store ${storeId}`);

    const headers = {
      'Authorization': `Bearer ${idToken}`,
      'Content-Type': 'application/json',
      'Origin': 'https://storeportal.cfgodigital.com',
      'Referer': 'https://storeportal.cfgodigital.com/'
    };

    // Try endpoint patterns — first match wins
    const endpoints = [
      `https://storeportal.cfgodigital.com/api/details?storeId=${storeId}&itemId=${portalUpc}`,
      `https://storeportal.cfgodigital.com/api/details?storeId=${storeId}&upc=${portalUpc}`,
      `https://storeportal.cfgodigital.com/api/item/details?storeId=${storeId}&upc=${portalUpc}`,
      `https://storeportal.cfgodigital.com/api/items?storeId=${storeId}&upc=${portalUpc}`,
    ];

    let itemData = null;
    for (const url of endpoints) {
      console.log('[ITEM] Trying:', url);
      try {
        const r = await fetch(url, { headers, timeout: 10000 });
        const d = await r.json().catch(() => null);
        console.log('[ITEM]', r.status, JSON.stringify(d || {}).substring(0, 250));

        if (d && d.responseCode === 200 && d.data) { itemData = d.data; break; }
        if (d && (d.item || d.name || d.productName)) { itemData = d; break; }
      } catch(e) {
        console.log('[ITEM] Endpoint error:', e.message);
      }
    }

    if (!itemData) {
      return res.json({ success: false, error: `Item not found. Portal UPC tried: ${portalUpc}` });
    }

    // Parse shelf life / thaw days from additionalInfo
    // e.g. "SHELF LIFE 7 DAYS" or "THAW 2 DAYS SHELF LIFE 5 DAYS"
    const additionalInfo = (itemData.additionalInfo || itemData.comments || '').toUpperCase();
    const shelfFieldRaw = itemData.shelfLife || '';

    let shelfLifeDays = 7;
    let thawDays = 0;
    let shelfNote = '';

    if (shelfFieldRaw !== '') {
      shelfLifeDays = parseInt(shelfFieldRaw) || 7;
      shelfNote = shelfFieldRaw;
    } else if (additionalInfo) {
      const shelfMatch = additionalInfo.match(/SHELF\s*LIFE\s*(\d+)\s*DAY/);
      const thawMatch  = additionalInfo.match(/THAW\s*(\d+)\s*DAY/);
      if (shelfMatch) shelfLifeDays = parseInt(shelfMatch[1]);
      if (thawMatch)  thawDays      = parseInt(thawMatch[1]);
      shelfNote = itemData.additionalInfo || '';
    }

    res.json({
      success: true,
      product: {
        name:           itemData.item || itemData.name || itemData.productName || 'Unknown',
        upc:            itemData.upc || upc,
        price:          itemData.price || '',
        margin:         itemData.margin || '',
        elsewherePrice: itemData.elsewherePrice || '',
        onHand:         itemData.totalOh?.unit || '',
        tag:            (itemData.tags || []).join(', '),
        department:     itemData.department?.name || '',
        shelfLifeDays,
        thawDays,
        shelfNote
      }
    });

  } catch (error) {
    console.error('[ERROR]', error.message);
    delete tokenCache[storeId]; // clear bad token so next request re-authenticates
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─── HEALTH ──────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', version: '3.0.0', ts: new Date().toISOString() }));
app.get('/', (req, res) => res.json({ message: 'Thaw Date Backend v3 running' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Server on port ${PORT}`));
