const express = require('express');
const fetch = require('node-fetch');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

console.log('🚀 Thaw Date Backend v2 Starting...');

// ─── Token cache — avoid re-authenticating on every scan ─────────────────────
const tokenCache = {};

async function getAuthToken(username, password) {
  const cacheKey = `${username}:${password}`;
  const cached = tokenCache[cacheKey];
  if (cached && Date.now() < cached.expiresAt) {
    console.log('[AUTH] Using cached token for', username);
    return cached;
  }

  console.log('[AUTH] Authenticating:', username);

  // Attempt 1: Direct portal login (returns idToken or customToken)
  const loginRes = await fetch('https://storeportal.cfgodigital.com/api/auth/login', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Origin': 'https://storeportal.cfgodigital.com',
      'Referer': 'https://storeportal.cfgodigital.com/',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    },
    body: JSON.stringify({ username, password }),
    timeout: 12000
  });

  let loginData = {};
  try { loginData = await loginRes.json(); } catch(e) {}
  console.log('[AUTH] Login status:', loginRes.status, '| response keys:', Object.keys(loginData));

  // Got idToken directly — done
  if (loginData.idToken) {
    const storeId = loginData.storeId || deriveStoreId(username);
    const result = { idToken: loginData.idToken, storeId };
    tokenCache[cacheKey] = { ...result, expiresAt: Date.now() + 55 * 60 * 1000 };
    console.log('[AUTH] Got idToken directly. StoreId:', storeId);
    return result;
  }

  // Got a customToken — need to exchange with Firebase
  const customToken = loginData.customToken || loginData.token;
  const firebaseApiKey = loginData.firebaseApiKey || loginData.apiKey;

  if (customToken && firebaseApiKey) {
    console.log('[AUTH] Exchanging custom token with Firebase...');
    const exchRes = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${firebaseApiKey}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: customToken, returnSecureToken: true }),
        timeout: 10000
      }
    );
    const exchData = await exchRes.json().catch(() => ({}));
    console.log('[AUTH] Firebase exchange status:', exchRes.status);

    if (exchData.idToken) {
      const storeId = loginData.storeId || deriveStoreId(username);
      const result = { idToken: exchData.idToken, storeId };
      tokenCache[cacheKey] = { ...result, expiresAt: Date.now() + 55 * 60 * 1000 };
      return result;
    }
    throw new Error('Firebase exchange failed: ' + JSON.stringify(exchData).substring(0, 150));
  }

  // Nothing worked — surface the actual portal error so we can debug
  throw new Error(
    `Auth failed (HTTP ${loginRes.status}). Portal said: ` +
    JSON.stringify(loginData).substring(0, 200)
  );
}

// Username like "s723" or "0723" → storeId "0723"
function deriveStoreId(username) {
  const digits = username.replace(/\D/g, '');
  return digits.padStart(4, '0');
}

// ─── SEARCH PRODUCT ──────────────────────────────────────────────────────────
app.post('/api/search-product', async (req, res) => {
  const { username, password, upc } = req.body;

  if (!username || !password || !upc) {
    return res.status(400).json({ success: false, error: 'Missing username, password, or UPC' });
  }

  try {
    const { idToken, storeId } = await getAuthToken(username, password);

    // Portal searches WITHOUT the first digit of the UPC
    // e.g. 699975900165 → 99975900165
    const portalUpc = upc.length > 11 ? upc.substring(1) : upc;
    console.log(`[ITEM] UPC "${upc}" → portal UPC "${portalUpc}" for store ${storeId}`);

    const headers = {
      'Authorization': `Bearer ${idToken}`,
      'Content-Type': 'application/json',
      'Origin': 'https://storeportal.cfgodigital.com',
      'Referer': 'https://storeportal.cfgodigital.com/'
    };

    // Try the endpoint patterns we know from the network tab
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

        // Matches the response format we saw in the network tab
        if (d && d.responseCode === 200 && d.data) { itemData = d.data; break; }
        // Fallback for other possible formats
        if (d && (d.item || d.name || d.productName)) { itemData = d; break; }
      } catch(e) {
        console.log('[ITEM] Endpoint error:', e.message);
      }
    }

    if (!itemData) {
      return res.json({ success: false, error: `Item not found. Tried portal UPC: ${portalUpc} (original: ${upc})` });
    }

    // ── Parse shelf life / thaw days from additionalInfo ──────────────────────
    // From network tab: additionalInfo = "SHELF LIFE 7 DAYS"
    // Could also be: "THAW 2 DAYS SHELF LIFE 5 DAYS"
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
    delete tokenCache[`${username}:${password}`]; // clear bad token
    res.status(500).json({ success: false, error: error.message });
  }
});

// ─── HEALTH ──────────────────────────────────────────────────────────────────
app.get('/health', (req, res) => res.json({ status: 'ok', version: '2.0.0', ts: new Date().toISOString() }));
app.get('/', (req, res) => res.json({ message: 'Thaw Date Backend v2 running' }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`✅ Server on port ${PORT}`));
