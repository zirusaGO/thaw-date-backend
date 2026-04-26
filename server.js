const express = require('express');
const fetch = require('node-fetch');
const cors = require('cors');
require('dotenv').config();

const app = express();
app.use(cors());
app.use(express.json());

console.log('🚀 Thaw Date Backend Starting...');

// Search product endpoint
app.post('/api/search-product', async (req, res) => {
  const { username, password, upc } = req.body;

  if (!username || !password || !upc) {
    return res.status(400).json({ error: 'Missing username, password, or UPC' });
  }

  try {
    console.log('Searching for UPC:', upc);
    
    // Step 1: Try authentication
    const loginResponse = await fetch('https://storeportal.cfgodigital.com/api/auth/login', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        username: username,
        password: password
      }),
      timeout: 10000
    });

    if (!loginResponse.ok) {
      console.log('Login attempt returned:', loginResponse.status);
      // Try without token
      const trimmedUPC = upc.substring(1);
      const searchResponse = await fetch(`https://storeportal.cfgodigital.com/api/products/search?q=${trimmedUPC}`, {
        method: 'GET',
        headers: {
          'Authorization': 'Bearer ' + Buffer.from(`${username}:${password}`).toString('base64'),
          'Content-Type': 'application/json'
        },
        timeout: 10000
      });

      if (!searchResponse.ok) {
        throw new Error('Search API failed');
      }

      const searchData = await searchResponse.json();
      
      if (!searchData.products || searchData.products.length === 0) {
        return res.status(404).json({ error: 'Product not found' });
      }

      const product = searchData.products[0];
      let thawDays = 0;
      if (product.comments) {
        const match = product.comments.match(/(\d+)\s*[-\s]?days?/i);
        if (match) {
          thawDays = parseInt(match[1]);
        }
      }

      return res.json({
        success: true,
        product: {
          name: product.name || 'Product',
          price: product.price || '0.00',
          thawDays: thawDays,
          comments: product.comments || ''
        }
      });
    }

    const authData = await loginResponse.json();
    const token = authData.token;

    // Step 2: Search with token
    const trimmedUPC = upc.substring(1);
    const searchResponse = await fetch(`https://storeportal.cfgodigital.com/api/products/search?q=${trimmedUPC}`, {
      method: 'GET',
      headers: {
        'Authorization': 'Bearer ' + token,
        'Content-Type': 'application/json'
      },
      timeout: 10000
    });

    if (!searchResponse.ok) {
      throw new Error('Search failed');
    }

    const searchData = await searchResponse.json();

    if (!searchData.products || searchData.products.length === 0) {
      return res.status(404).json({ error: 'Product not found' });
    }

    const product = searchData.products[0];
    let thawDays = 0;
    if (product.comments) {
      const match = product.comments.match(/(\d+)\s*[-\s]?days?/i);
      if (match) {
        thawDays = parseInt(match[1]);
      }
    }

    res.json({
      success: true,
      product: {
        name: product.name || 'Product',
        price: product.price || '0.00',
        thawDays: thawDays,
        comments: product.comments || ''
      }
    });

  } catch (error) {
    console.error('Search error:', error.message);
    res.status(500).json({ error: 'Search failed: ' + error.message });
  }
});

// Health check
app.get('/health', (req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

// Root endpoint
app.get('/', (req, res) => {
  res.json({ message: 'Thaw Date Backend is running', version: '1.0.0' });
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`✅ Server running on port ${PORT}`);
  console.log(`📱 Backend ready for Thaw Date Scanner`);
});
