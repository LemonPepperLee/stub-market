import fetch from 'node-fetch';

// ── Config ────────────────────────────────────────────────────────
const CONFIG = {
  DISCORD_WEBHOOK:  'https://discordapp.com/api/webhooks/1485400971486953585/6_3V2G_HIe7dkDLW1W9iTR0UXAP2qVatSgKLCeP-849zI3hOW75jjLDtPj1XuiUT9PDs',
  SCAN_INTERVAL_MS: 15 * 60 * 1000,   // 15 minutes
  MLB_API:          'https://mlb26.theshow.com',

  // Signal thresholds — tuned for early market (loosen as market matures)
  MIN_MARGIN:       500,    // minimum stub profit after tax
  MIN_ROI_PCT:      5,      // minimum ROI % after tax
  MIN_VELOCITY:     1,      // minimum completed orders in last 7 days
  MAX_VOLATILITY:   15000,  // skip cards that swing too wildly (risk filter)

  // What to scan
  RARITIES: ['diamond', 'gold', 'silver'],
  PAGES_PER_RARITY: 5,

  // Anti-pattern: don't alert the same card within this window
  COOLDOWN_MS: 60 * 60 * 1000,  // 1 hour per card
};

const TAX       = 0.10;
const alerted   = new Map(); // uuid → timestamp of last alert
let   scanCount = 0;

// ── Helpers ────────────────────────────────────────────────────────
function netSell(price)     { return price * (1 - TAX); }
function margin(buy, sell)  { return netSell(sell) - buy; }
function roi(buy, sell)     { return (margin(buy, sell) / buy) * 100; }
function fmtK(n) {
  if (Math.abs(n) >= 1000000) return (n / 1000000).toFixed(2) + 'M';
  if (Math.abs(n) >= 1000)    return (n / 1000).toFixed(1) + 'k';
  return Math.round(n).toLocaleString();
}
function trendEmoji(t) {
  return { rising: '↑', falling: '↓', neutral: '→' }[t] || '→';
}
function rarityEmoji(r = '') {
  return { Diamond: '💎', Gold: '🥇', Silver: '🥈', Bronze: '🥉' }[r] || '⚾';
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// ── Fetch listings page ────────────────────────────────────────────
async function fetchListings(rarity, page) {
  const params = new URLSearchParams({
    type: 'mlb_card', rarity, page,
    sort: 'best_sell_price', order: 'asc'
  });
  const res = await fetch(`${CONFIG.MLB_API}/apis/listings.json?${params}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'StubMarketBot/1.0' }
  });
  if (!res.ok) throw new Error(`Listings API ${res.status}`);
  return res.json();
}

// ── Fetch single listing detail ────────────────────────────────────
async function fetchDetail(uuid) {
  const res = await fetch(`${CONFIG.MLB_API}/apis/listing.json?uuid=${uuid}`, {
    headers: { 'Accept': 'application/json', 'User-Agent': 'StubMarketBot/1.0' }
  });
  if (!res.ok) throw new Error(`Listing API ${res.status}`);
  return res.json();
}

// ── Compute analytics from detail ─────────────────────────────────
function analyzeDetail(data) {
  const history = data.price_history    || [];
  const orders  = data.completed_orders || [];

  const recentPrices = history
    .slice(-10)
    .map(h => parseFloat(h.best_sell_price))
    .filter(p => p && !isNaN(p));

  const recentOrders = orders
    .slice(-20)
    .map(o => o.price)
    .filter(p => p && !isNaN(p));

  // Avg completed sale price
  const avgSalePrice = recentOrders.length
    ? Math.round(recentOrders.reduce((a, b) => a + b, 0) / recentOrders.length)
    : null;

  // Floor price
  const floorPrice = recentOrders.length ? Math.min(...recentOrders) : null;

  // Volatility
  let volatility = null;
  if (recentPrices.length >= 2) {
    const mean = recentPrices.reduce((a, b) => a + b, 0) / recentPrices.length;
    const variance = recentPrices.reduce((s, p) => s + Math.pow(p - mean, 2), 0) / recentPrices.length;
    volatility = Math.round(Math.sqrt(variance));
  }

  // Velocity (orders in last 7d)
  const now  = Date.now();
  const week = 7 * 24 * 60 * 60 * 1000;
  const velocity7d = orders.filter(o => o.date && (now - new Date(o.date).getTime()) < week).length;

  // Trend
  let trend = 'neutral';
  if (recentPrices.length >= 4) {
    const half  = Math.floor(recentPrices.length / 2);
    const first = recentPrices.slice(0, half).reduce((a, b) => a + b, 0) / half;
    const last  = recentPrices.slice(half).reduce((a, b) => a + b, 0) / (recentPrices.length - half);
    const chg   = ((last - first) / first) * 100;
    if (chg > 5)       trend = 'rising';
    else if (chg < -5) trend = 'falling';
  }

  return { avgSalePrice, floorPrice, volatility, velocity7d, trend };
}

// ── Score a candidate (higher = better) ───────────────────────────
function scoreCandidate({ marginVal, roiVal, velocity, trend, volatility }) {
  let score = 0;
  score += Math.min(marginVal / 1000, 20);      // up to 20 pts for margin
  score += Math.min(roiVal, 30);                // up to 30 pts for ROI
  score += Math.min(velocity, 10);             // up to 10 pts for velocity
  if (trend === 'rising')  score += 15;
  if (trend === 'neutral') score += 5;
  if (trend === 'falling') score -= 10;
  if (volatility !== null) score -= Math.min(volatility / 2000, 10); // penalise volatility
  return Math.round(score);
}

// ── Send Discord alert ─────────────────────────────────────────────
async function sendDiscordAlert(candidates) {
  // Group by rarity
  const tiers = { Diamond: [], Gold: [], Silver: [] };
  for (const c of candidates) {
    const r = c.rarity || 'Gold';
    if (tiers[r]) tiers[r].push(c);
  }

  const fields = [];

  for (const [tier, cards] of Object.entries(tiers)) {
    if (!cards.length) continue;
    const emoji = rarityEmoji(tier);

    const lines = cards.map((c, i) => {
      const safeM   = c.avgSalePrice ? margin(c.buyN, c.avgSalePrice) : c.marginVal;
      const safeROI = c.avgSalePrice ? roi(c.buyN, c.avgSalePrice)    : c.roiVal;
      const tEmoji  = trendEmoji(c.trend);
      return [
        `**${i + 1}. ${c.name}** · ${c.position || '—'} · OVR ${c.ovr || '—'}`,
        `Buy: ${fmtK(c.buyN)} · Sell: ${fmtK(c.sellN)} · Margin: +${fmtK(safeM)} (+${safeROI.toFixed(1)}%) · ${tEmoji} ${c.trend} · Score ${c.score}`,
        `[Open market page](<https://mlb26.theshow.com/items/${c.uuid}>)`,
      ].join('\n');
    }).join('\n\n');

    fields.push({
      name:   `${emoji} ${tier} — ${cards.length} flip${cards.length !== 1 ? 's' : ''} found`,
      value:  lines,
      inline: false
    });
  }

  const totalCount = candidates.length;
  const body = {
    embeds: [{
      title:       `⚡ Stub Market — ${totalCount} Flip ${totalCount === 1 ? 'Alert' : 'Alerts'}`,
      description: `Scan #${scanCount}  ·  ${new Date().toLocaleTimeString()}  ·  ${CONFIG.RARITIES.map(r => r.charAt(0).toUpperCase() + r.slice(1)).join(', ')}`,
      color:       0xc8f135,
      fields,
      footer: { text: 'Place buy orders in-game · Bot monitors every 15 min' }
    }]
  };

  const res = await fetch(CONFIG.DISCORD_WEBHOOK, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify(body)
  });

  if (!res.ok) {
    const txt = await res.text();
    throw new Error(`Discord webhook failed: ${res.status} — ${txt}`);
  }
}

// ── Send heartbeat (optional — confirms bot is alive) ─────────────
async function sendHeartbeat() {
  const body = {
    embeds: [{
      title:       '🟢 Stub Market Bot — Started',
      description: `Scanning every ${CONFIG.SCAN_INTERVAL_MS / 60000} minutes\nRarities: ${CONFIG.RARITIES.join(', ')} · Min margin: ${fmtK(CONFIG.MIN_MARGIN)} · Min ROI: ${CONFIG.MIN_ROI_PCT}%`,
      color:       0x4da6ff,
      footer: { text: 'Bot will ping here when flip opportunities are found' }
    }]
  };
  await fetch(CONFIG.DISCORD_WEBHOOK, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
}

// ── Main scan loop ─────────────────────────────────────────────────
async function runScan() {
  scanCount++;
  console.log(`\n[${new Date().toLocaleTimeString()}] Scan #${scanCount} starting…`);

  const candidates = [];

  for (const rarity of CONFIG.RARITIES) {
    for (let page = 1; page <= CONFIG.PAGES_PER_RARITY; page++) {
      try {
        process.stdout.write(`  ${rarity} page ${page}… `);
        const data = await fetchListings(rarity, page);

        if (!data.listings?.length) { console.log('empty'); break; }

        for (const listing of data.listings) {
          const buyN  = parseFloat(listing.best_buy_price);
          const sellN = parseFloat(listing.best_sell_price);
          if (!buyN || !sellN || isNaN(buyN) || isNaN(sellN)) continue;

          const m = margin(buyN, sellN);
          const r = roi(buyN, sellN);
          if (m < CONFIG.MIN_MARGIN || r < CONFIG.MIN_ROI_PCT) continue;

          const uuid = listing.item?.uuid;
          if (!uuid) continue;

          // Cooldown check
          const lastAlert = alerted.get(uuid);
          if (lastAlert && (Date.now() - lastAlert) < CONFIG.COOLDOWN_MS) continue;

          candidates.push({
            uuid, buyN, sellN,
            marginVal:  m,
            roiVal:     r,
            name:       listing.listing_name || listing.item?.name || '—',
            rarity:     listing.item?.rarity || rarity,
            position:   listing.item?.display_position,
            team:       listing.item?.team,
            ovr:        listing.item?.ovr,
          });
        }

        console.log(`${data.listings.length} listings`);
        await sleep(300); // be polite to the API
      } catch (err) {
        console.log(`error: ${err.message}`);
      }
    }
  }

  if (candidates.length === 0) {
    console.log('  No candidates found this scan.');
    await fetch(CONFIG.DISCORD_WEBHOOK, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        embeds: [{
          title:       `🔍 Scan #${scanCount} — No opportunities found`,
          description: `Scanned ${CONFIG.RARITIES.join(', ')} · ${CONFIG.PAGES_PER_RARITY} pages each\nNo cards cleared your thresholds (min margin: ${fmtK(CONFIG.MIN_MARGIN)} · min ROI: ${CONFIG.MIN_ROI_PCT}%)`,
          color:       0x444441,
          footer: { text: `Next scan in ${CONFIG.SCAN_INTERVAL_MS / 60000} minutes` }
        }]
      })
    });
    return;
  }

  console.log(`  ${candidates.length} initial candidates — enriching top ${Math.min(candidates.length, 8)}…`);

  // Enrich top candidates with detail data (price history + completed orders)
  const toEnrich = candidates
    .sort((a, b) => b.marginVal - a.marginVal)
    .slice(0, 8);

  for (const c of toEnrich) {
    try {
      const detail   = await fetchDetail(c.uuid);
      const analysis = analyzeDetail(detail);
      Object.assign(c, analysis);
      await sleep(200);
    } catch (err) {
      console.log(`  Skipping ${c.name} detail fetch: ${err.message}`);
      c.trend = 'neutral'; c.velocity7d = 0; c.volatility = null; c.avgSalePrice = null;
    }
  }

  // Apply enriched filters
  const qualified = toEnrich.filter(c => {
    if (c.velocity7d !== undefined && c.velocity7d < CONFIG.MIN_VELOCITY) {
      console.log(`  ✗ ${c.name} — velocity too low (${c.velocity7d} sales/7d, need ${CONFIG.MIN_VELOCITY})`);
      return false;
    }
    if (c.volatility !== null && c.volatility > CONFIG.MAX_VOLATILITY) {
      console.log(`  ✗ ${c.name} — too volatile (±${Math.round(c.volatility)}, max ${CONFIG.MAX_VOLATILITY})`);
      return false;
    }
    if (c.trend === 'falling') {
      console.log(`  ✗ ${c.name} — trend falling`);
      return false;
    }
    console.log(`  ✓ ${c.name} — passed all filters`);
    return true;
  });

  if (qualified.length === 0) {
    console.log('  All candidates filtered out after enrichment.');
    return;
  }

  // Score and sort
  const scored = qualified.map(c => ({
    ...c,
    velocity:  c.velocity7d ?? 0,
    score:     scoreCandidate({
      marginVal:  c.marginVal,
      roiVal:     c.roiVal,
      velocity:   c.velocity7d ?? 0,
      trend:      c.trend,
      volatility: c.volatility
    })
  })).sort((a, b) => b.score - a.score);

  console.log(`  ${scored.length} qualified — sending Discord alert…`);

  // Mark as alerted
  scored.forEach(c => alerted.set(c.uuid, Date.now()));

  await sendDiscordAlert(scored);
  console.log('  Alert sent!');
}

// ── Boot ───────────────────────────────────────────────────────────
async function start() {
  console.log('');
  console.log('  ╔══════════════════════════════════╗');
  console.log('  ║   Stub Market Bot — MLB 26       ║');
  console.log('  ╚══════════════════════════════════╝');
  console.log('');
  console.log(`  Interval:    every ${CONFIG.SCAN_INTERVAL_MS / 60000} minutes`);
  console.log(`  Rarities:    ${CONFIG.RARITIES.join(', ')}`);
  console.log(`  Min margin:  ${fmtK(CONFIG.MIN_MARGIN)} stubs`);
  console.log(`  Min ROI:     ${CONFIG.MIN_ROI_PCT}%`);
  console.log(`  Min velocity: ${CONFIG.MIN_VELOCITY} sales/7d`);
  console.log('');

  if (CONFIG.DISCORD_WEBHOOK === 'YOUR_WEBHOOK_URL_HERE') {
    console.error('  ERROR: Set your DISCORD_WEBHOOK in bot.js before running.');
    process.exit(1);
  }

  await sendHeartbeat();
  console.log('  Heartbeat sent to Discord.');

  // First scan immediately, then on interval
  await runScan();
  setInterval(runScan, CONFIG.SCAN_INTERVAL_MS);
}

start().catch(err => {
  console.error('Fatal error:', err);
  process.exit(1);
});
