import express from 'express';
import fetch from 'node-fetch';
import cors from 'cors';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

const MLB_API_BASE = 'https://mlb26.theshow.com';

app.use(cors());
app.use(express.static(__dirname));

// ── Proxy: listings ───────────────────────────────────────────────
app.get('/api/listings', async (req, res) => {
  try {
    const params = new URLSearchParams();

    // Forward all supported query params
    const allowed = [
      'type','page','sort','rarity','order','name',
      'min_best_sell_price','max_best_sell_price',
      'min_best_buy_price','max_best_buy_price',
      'min_rank','max_rank','display_position','team',
      'set','series_id','brand_id','slot_type_id'
    ];

    for (const key of allowed) {
      if (req.query[key] !== undefined) params.set(key, req.query[key]);
    }

    const url = `${MLB_API_BASE}/apis/listings.json?${params}`;
    console.log(`[proxy] → ${url}`);

    const response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; StubMarket/1.0)'
      }
    });

    if (!response.ok) {
      return res.status(response.status).json({ error: `API returned ${response.status}` });
    }

    const data = await response.json();
    res.json(data);
  } catch (err) {
    console.error('[proxy] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Proxy: single listing (price history + completed orders) ──────
app.get('/api/listing', async (req, res) => {
  const { uuid } = req.query;
  if (!uuid) return res.status(400).json({ error: 'uuid required' });

  try {
    const url = `${MLB_API_BASE}/apis/listing.json?uuid=${uuid}`;
    console.log(`[proxy] → ${url}`);

    const response = await fetch(url, {
      headers: {
        'Accept': 'application/json',
        'User-Agent': 'Mozilla/5.0 (compatible; StubMarket/1.0)'
      }
    });

    if (!response.ok) {
      return res.status(response.status).json({ error: `API returned ${response.status}` });
    }

    const data = await response.json();

    // ── Enrich with derived analytics ────────────────────────────
    const history  = data.price_history    || [];
    const orders   = data.completed_orders || [];

    // Price trend: last 10 history points
    const recentPrices = history.slice(-10).map(h => h.best_sell_price).filter(p => p && p !== '-');

    // Volatility: std dev of recent sell prices
    let volatility = null;
    if (recentPrices.length >= 2) {
      const mean = recentPrices.reduce((a,b)=>a+b,0) / recentPrices.length;
      const variance = recentPrices.reduce((s,p)=>s+Math.pow(p-mean,2),0) / recentPrices.length;
      volatility = Math.round(Math.sqrt(variance));
    }

    // Avg completed order price (last 20)
    const recentOrders = orders.slice(-20).map(o => o.price).filter(p => p && p !== '-');
    const avgSalePrice = recentOrders.length
      ? Math.round(recentOrders.reduce((a,b)=>a+b,0) / recentOrders.length)
      : null;

    // Sales velocity: orders in last 30 min and 24h
    const now    = Date.now();
    let velocity30m = null;
    let velocity24h = null;
    const min30 = 30 * 60 * 1000;
    const day   = 24 * 60 * 60 * 1000;
    const recentOrders30m = orders.filter(o => o.date && (now - new Date(o.date).getTime()) < min30);
    const recentOrders24h = orders.filter(o => o.date && (now - new Date(o.date).getTime()) < day);
    if (recentOrders30m.length > 0 || orders.length > 0) velocity30m = recentOrders30m.length;
    if (recentOrders24h.length > 0 || orders.length > 0) velocity24h = recentOrders24h.length;

    // Floor price: lowest completed order in last 20
    const floorPrice = recentOrders.length ? Math.min(...recentOrders) : null;

    // Trend direction: compare first half vs second half of recent prices
    let trend = 'neutral';
    if (recentPrices.length >= 4) {
      const half = Math.floor(recentPrices.length / 2);
      const firstHalf  = recentPrices.slice(0, half).reduce((a,b)=>a+b,0) / half;
      const secondHalf = recentPrices.slice(half).reduce((a,b)=>a+b,0) / (recentPrices.length - half);
      const changePct  = ((secondHalf - firstHalf) / firstHalf) * 100;
      if (changePct > 5)  trend = 'rising';
      else if (changePct < -5) trend = 'falling';
    }

    res.json({
      ...data,
      _analytics: {
        avgSalePrice,
        floorPrice,
        volatility,
        velocity30m,
        velocity24h,
        trend,
        sampleSize: recentOrders.length
      }
    });

  } catch (err) {
    console.error('[proxy] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Proxy: place buy order (human-paced, requires session cookie) ─
app.post('/api/place_order', express.json(), async (req, res) => {
  const { uuid, price, type, session_cookie } = req.body;
  if (!uuid || !price || !type || !session_cookie) {
    return res.status(400).json({ error: 'uuid, price, type, session_cookie required' });
  }
  if (!['create_buy_order','create_sell_order'].includes(type)) {
    return res.status(400).json({ error: 'type must be create_buy_order or create_sell_order' });
  }

  try {
    // Step 1: Fetch the item page to get a fresh CSRF token
    const pageRes = await fetch(`${MLB_API_BASE}/items/${uuid}`, {
      headers: {
        'Cookie':     session_cookie,
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Accept':     'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        'Accept-Language': 'en-US,en;q=0.9',
      },
      redirect: 'follow'
    });

    // If redirected to login, session cookie is invalid
    if (pageRes.url.includes('sign_in') || pageRes.url.includes('login')) {
      return res.status(401).json({ error: 'Session expired — re-copy your _theshow_session cookie' });
    }

    if (!pageRes.ok) return res.status(pageRes.status).json({ error: `Page fetch failed: ${pageRes.status}` });

    const html  = await pageRes.text();

    // Try multiple patterns — attribute order varies across pages
    let csrfToken =
      html.match(/<meta[^>]+name="csrf-token"[^>]+content="([^"]+)"/)?.[1] ||
      html.match(/<meta[^>]+content="([^"]+)"[^>]+name="csrf-token"/)?.[1] ||
      html.match(/name="authenticity_token"[^>]+value="([^"]+)"/)?.[1]     ||
      html.match(/value="([^"]+)"[^>]+name="authenticity_token"/)?.[1]     ||
      html.match(/authenticity_token[^>]+value="([^"]+)"/)?.[1];

    if (!csrfToken) {
      console.error('[order] CSRF debug — snippet:', html.match(/.{0,120}authenticity_token.{0,120}/)?.[0]);
      return res.status(500).json({ error: 'Could not extract CSRF token from page' });
    }

    // Step 2: Submit the order
    const body = new URLSearchParams({ authenticity_token: csrfToken, price: String(price) });
    const orderRes = await fetch(`${MLB_API_BASE}/items/${uuid}/${type}`, {
      method:  'POST',
      headers: {
        'Cookie':       session_cookie,
        'User-Agent':   'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Referer':      `${MLB_API_BASE}/items/${uuid}`,
        'Origin':       MLB_API_BASE,
      },
      body,
      redirect: 'manual'
    });

    // Rails redirects on success (302), errors stay on page (200/422)
    if (orderRes.status === 302 || orderRes.status === 200) {
      console.log(`[order] ${type} placed for ${uuid} @ ${price}`);
      res.json({ success: true, status: orderRes.status });
    } else {
      res.status(orderRes.status).json({ error: `Order failed with status ${orderRes.status}` });
    }
  } catch (err) {
    console.error('[order] error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

// ── Health check (for UptimeRobot keep-alive pings) ──────────────
app.get('/health', (req, res) => {
  res.json({ status: 'ok', ts: new Date().toISOString() });
});

// ── Serve dashboard ───────────────────────────────────────────────
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'dashboard.html'));
});

app.listen(PORT, () => {
  console.log(`\n  Stub Market running at http://localhost:${PORT}\n`);
});
