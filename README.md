# Stub Market — MLB The Show Trading Dashboard

A local trading dashboard that connects to the official MLB The Show listings API.

## Setup (one time)

```bash
# 1. Install dependencies
npm install

# 2. Start the server
node server.js
```

Then open **http://localhost:3000** in your browser.

---

## Features

### Live Market tab
- Browse real listings from the MLB The Show marketplace
- Filter by rarity, position, name, price range
- Spread and flip margin calculated live (accounts for 10% tax)
- Cards with positive flip margin are highlighted in green
- Click **+ Log** on any card to instantly add it to your Trade Log

### Flip Scanner tab
- Scans multiple pages of the market automatically
- Set minimum margin and minimum ROI thresholds
- Returns a ranked list of the best flip opportunities
- Sorted by highest margin first

### Trade Log tab
- Manual trade entry with buy/sell prices
- 10% tax auto-calculated on all sell prices
- Cumulative P&L chart
- Win rate ring
- Flip analyzer calculator

---

## API Notes

The proxy at `/api/listings` forwards all requests to:
`https://mlb26.theshow.com/apis/listings.json`

All query parameters from the official API are supported — see the full list at the top of `server.js`.
