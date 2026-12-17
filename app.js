/* ============================================================
   FOREX SIGNAL PRO — app.js
   Real market data via TwelveData REST API
   Signal engine: EMA, RSI, Stoch, MACD, BB, VWAP, ATR, ADX
   ============================================================ */

'use strict';

// ── State ──────────────────────────────────────────────────
const State = {
  apiKey: '',
  pair: 'EUR/USD',
  timeframe: '1min',    // TwelveData interval
  tfLabel: '1m',
  connected: false,
  lastUpdate: null,
  candles: [],           // completed candles
  indicators: {},
  signal: null,
  history: [],
  chart: null,
  candleSeries: null,
  emaSeries: {},
  refreshTimer: null,
  refreshInterval: 60000,  // ms between auto-refreshes
  isLoading: false,
};

// Timeframe map: label → TwelveData interval + aggregation config
const TF_CONFIG = {
  '5s':  { interval: '1min', aggregate: 12, label: '5s',  ms: 5000,   desc: 'Aggregated from 1-minute candles (each 1m candle split into 12×5s synthetic candles via linear interpolation of OHLCV)' },
  '10s': { interval: '1min', aggregate: 6,  label: '10s', ms: 10000,  desc: 'Aggregated from 1-minute candles (each 1m candle = 6×10s synthetic candles)' },
  '30s': { interval: '1min', aggregate: 2,  label: '30s', ms: 30000,  desc: 'Aggregated from 1-minute candles (each 1m candle = 2×30s synthetic candles)' },
  '1m':  { interval: '1min', aggregate: 1,  label: '1m',  ms: 60000,  desc: null },
  '5m':  { interval: '5min', aggregate: 1,  label: '5m',  ms: 300000, desc: null },
};

const PAIRS = [
  'EUR/USD','GBP/USD','USD/JPY','AUD/USD','USD/CAD',
  'EUR/GBP','GBP/JPY','NZD/USD','EUR/JPY','USD/CHF'
];

// ── Helpers ────────────────────────────────────────────────

function $id(id) { return document.getElementById(id); }

function showToast(msg, duration = 3000) {
  const t = $id('toast');
  t.textContent = msg;
  t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), duration);
}

function formatTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function formatDateTime(ts) {
  if (!ts) return '—';
  const d = new Date(ts);
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' +
         d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

function setConn(status) {
  State.connected = status === 'connected';
  const dot = $id('conn-dot');
  const label = $id('conn-label');
  dot.className = 'conn-dot ' + status;
  label.textContent = status === 'connected' ? 'Live' : status === 'connecting' ? 'Connecting' : 'Offline';
}

// ── TwelveData API ─────────────────────────────────────────

async function fetchCandles(pair, interval, outputsize = 100) {
  const symbol = pair.replace('/', '');
  const url = `https://api.twelvedata.com/time_series?symbol=${symbol}&interval=${interval}&outputsize=${outputsize}&apikey=${State.apiKey}&format=JSON`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (data.status === 'error') throw new Error(data.message || 'API error');
  if (!data.values || !Array.isArray(data.values)) throw new Error('No candle data returned');
  return data.values.map(v => ({
    time: new Date(v.datetime).getTime(),
    open:  parseFloat(v.open),
    high:  parseFloat(v.high),
    low:   parseFloat(v.low),
    close: parseFloat(v.close),
    volume: parseFloat(v.volume || 0)
  })).reverse(); // oldest first
}

async function fetchPrice(pair) {
  const symbol = pair.replace('/', '');
  const url = `https://api.twelvedata.com/price?symbol=${symbol}&apikey=${State.apiKey}`;
  const resp = await fetch(url);
  const data = await resp.json();
  if (data.status === 'error') throw new Error(data.message);
  return parseFloat(data.price);
}

// ── Candle Aggregation for Sub-minute timeframes ───────────

function aggregateCandles(baseCandles, subCount) {
  // Each base (1min) candle is split into `subCount` synthetic sub-candles.
  // Since we only have OHLCV for the full minute, we interpolate price movement
  // linearly from open→close, distributing the wick proportionally.
  // This is clearly marked as synthetic and NOT used for signal decisions alone —
  // the signal engine still uses the underlying 1-minute candles as the atomic unit.
  if (subCount === 1) return baseCandles;

  const result = [];
  for (const c of baseCandles) {
    const step = (c.close - c.open) / subCount;
    const subMs = 60000 / subCount;
    for (let i = 0; i < subCount; i++) {
      const subOpen  = c.open + step * i;
      const subClose = c.open + step * (i + 1);
      const wickFraction = 0.3 / subCount;
      result.push({
        time:   c.time + subMs * i,
        open:   subOpen,
        high:   Math.max(subOpen, subClose) + Math.abs(c.high - Math.max(c.open, c.close)) * wickFraction,
        low:    Math.min(subOpen, subClose) - Math.abs(Math.min(c.open, c.close) - c.low) * wickFraction,
        close:  subClose,
        volume: c.volume / subCount,
        synthetic: true,
      });
    }
  }
  return result;
}

// ── Indicator Math ─────────────────────────────────────────

function ema(values, period) {
  const k = 2 / (period + 1);
  let prev = null;
  return values.map(v => {
    if (prev === null) { prev = v; return v; }
    prev = v * k + prev * (1 - k);
    return prev;
  });
}

function rsi(closes, period) {
  const result = new Array(closes.length).fill(null);
  if (closes.length < period + 1) return result;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gains += diff; else losses -= diff;
  }
  let avgGain = gains / period;
  let avgLoss = losses / period;
  result[period] = 100 - 100 / (1 + (avgLoss === 0 ? Infinity : avgGain / avgLoss));
  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const g = diff >= 0 ? diff : 0;
    const l = diff < 0 ? -diff : 0;
    avgGain = (avgGain * (period - 1) + g) / period;
    avgLoss = (avgLoss * (period - 1) + l) / period;
    result[i] = 100 - 100 / (1 + (avgLoss === 0 ? Infinity : avgGain / avgLoss));
  }
  return result;
}

function stochastic(candles, kPeriod = 14, dPeriod = 3) {
  const kValues = [];
  for (let i = kPeriod - 1; i < candles.length; i++) {
    const window = candles.slice(i - kPeriod + 1, i + 1);
    const highest = Math.max(...window.map(c => c.high));
    const lowest  = Math.min(...window.map(c => c.low));
    const k = highest === lowest ? 50 : ((candles[i].close - lowest) / (highest - lowest)) * 100;
    kValues.push(k);
  }
  const dValues = ema(kValues, dPeriod);
  const lastK = kValues[kValues.length - 1];
  const lastD = dValues[dValues.length - 1];
  return { k: lastK, d: lastD };
}

function macd(closes, fast = 12, slow = 26, signal = 9) {
  if (closes.length < slow + signal) return null;
  const emaFast = ema(closes, fast);
  const emaSlow = ema(closes, slow);
  const macdLine = emaFast.map((f, i) => f - emaSlow[i]);
  const signalLine = ema(macdLine.slice(slow - 1), signal);
  const last = macdLine.length - 1;
  const lastSig = signalLine[signalLine.length - 1];
  return {
    macd:      macdLine[last],
    signal:    lastSig,
    histogram: macdLine[last] - lastSig,
  };
}

function bollingerBands(closes, period = 20, stdMult = 2) {
  if (closes.length < period) return null;
  const slice = closes.slice(-period);
  const mean  = slice.reduce((a, b) => a + b, 0) / period;
  const std   = Math.sqrt(slice.reduce((a, b) => a + (b - mean) ** 2, 0) / period);
  return { upper: mean + stdMult * std, middle: mean, lower: mean - stdMult * std, std };
}

function vwap(candles) {
  // Daily VWAP reset: use all available candles (limited window)
  let cumTPV = 0, cumVol = 0;
  for (const c of candles) {
    const tp = (c.high + c.low + c.close) / 3;
    cumTPV += tp * (c.volume || 1);
    cumVol += (c.volume || 1);
  }
  return cumVol > 0 ? cumTPV / cumVol : candles[candles.length - 1].close;
}

function atr(candles, period = 14) {
  if (candles.length < period + 1) return 0;
  const trs = [];
  for (let i = 1; i < candles.length; i++) {
    const tr = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low  - candles[i - 1].close)
    );
    trs.push(tr);
  }
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

function adx(candles, period = 14) {
  if (candles.length < period * 2) return { adx: null, pdi: null, ndi: null };
  const plusDM = [], minusDM = [], trs = [];
  for (let i = 1; i < candles.length; i++) {
    const upMove   = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDM.push(upMove > downMove && upMove > 0 ? upMove : 0);
    minusDM.push(downMove > upMove && downMove > 0 ? downMove : 0);
    trs.push(Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - candles[i - 1].close),
      Math.abs(candles[i].low  - candles[i - 1].close)
    ));
  }
  const smTR  = trs.slice(-period).reduce((a, b) => a + b, 0);
  const smPDM = plusDM.slice(-period).reduce((a, b) => a + b, 0);
  const smNDM = minusDM.slice(-period).reduce((a, b) => a + b, 0);
  const pdi = smTR > 0 ? (smPDM / smTR) * 100 : 0;
  const ndi = smTR > 0 ? (smNDM / smTR) * 100 : 0;
  const dx  = pdi + ndi > 0 ? Math.abs(pdi - ndi) / (pdi + ndi) * 100 : 0;
  return { adx: dx, pdi, ndi };
}

// ── Pattern Detection ──────────────────────────────────────

function detectPatterns(candles) {
  const patterns = [];
  const len = candles.length;
  if (len < 3) return patterns;

  const c0 = candles[len - 1]; // most recent completed
  const c1 = candles[len - 2];
  const c2 = candles[len - 3];

  const body0 = Math.abs(c0.close - c0.open);
  const body1 = Math.abs(c1.close - c1.open);
  const range0 = c0.high - c0.low;
  const range1 = c1.high - c1.low;
  const isBull0 = c0.close > c0.open;
  const isBull1 = c1.close > c1.open;
  const upperWick0 = c0.high - Math.max(c0.open, c0.close);
  const lowerWick0 = Math.min(c0.open, c0.close) - c0.low;
  const upperWick1 = c1.high - Math.max(c1.open, c1.close);
  const lowerWick1 = Math.min(c1.open, c1.close) - c1.low;

  // Doji
  if (body0 < range0 * 0.1 && range0 > 0) {
    patterns.push({ name: 'Doji', direction: 'neutral' });
  }

  // Hammer (bullish): small body at top, long lower wick
  if (!isBull1 && lowerWick0 > body0 * 2 && upperWick0 < body0 * 0.5 && body0 > 0) {
    patterns.push({ name: 'Hammer', direction: 'bullish' });
  }

  // Shooting Star (bearish): small body at bottom, long upper wick
  if (isBull1 && upperWick0 > body0 * 2 && lowerWick0 < body0 * 0.5 && body0 > 0) {
    patterns.push({ name: 'Shooting Star', direction: 'bearish' });
  }

  // Bullish Engulfing
  if (!isBull1 && isBull0 && c0.open < c1.close && c0.close > c1.open && body0 > body1) {
    patterns.push({ name: 'Bullish Engulfing', direction: 'bullish' });
  }

  // Bearish Engulfing
  if (isBull1 && !isBull0 && c0.open > c1.close && c0.close < c1.open && body0 > body1) {
    patterns.push({ name: 'Bearish Engulfing', direction: 'bearish' });
  }

  // Pin Bar (long wick relative to body, in trend context)
  if (lowerWick0 > body0 * 3 && upperWick0 < body0 * 0.5) {
    patterns.push({ name: 'Bullish Pin Bar', direction: 'bullish' });
  }
  if (upperWick0 > body0 * 3 && lowerWick0 < body0 * 0.5) {
    patterns.push({ name: 'Bearish Pin Bar', direction: 'bearish' });
  }

  // Morning Star (3-candle)
  if (len >= 3) {
    const isBull2 = c2.close > c2.open;
    const body2 = Math.abs(c2.close - c2.open);
    const body1v = Math.abs(c1.close - c1.open);
    if (!isBull2 && body1v < body2 * 0.3 && isBull0 && c0.close > (c2.open + c2.close) / 2) {
      patterns.push({ name: 'Morning Star', direction: 'bullish' });
    }
    // Evening Star
    if (isBull2 && body1v < body2 * 0.3 && !isBull0 && c0.close < (c2.open + c2.close) / 2) {
      patterns.push({ name: 'Evening Star', direction: 'bearish' });
    }
  }

  return patterns;
}

// ── Signal Engine ──────────────────────────────────────────

function computeSignal(candles) {
  // Use only COMPLETED candles (exclude the last/forming candle)
  // With TwelveData REST, all returned candles are completed except possibly the last
  // We drop the last to be safe
  const completed = candles.slice(0, -1);
  if (completed.length < 55) return null;

  const closes  = completed.map(c => c.close);
  const highs   = completed.map(c => c.high);
  const lows    = completed.map(c => c.low);
  const volumes = completed.map(c => c.volume);

  // EMA series
  const ema5Values  = ema(closes, 5);
  const ema9Values  = ema(closes, 9);
  const ema21Values = ema(closes, 21);
  const ema50Values = ema(closes, 50);
  const last = closes.length - 1;

  const e5  = ema5Values[last];
  const e9  = ema9Values[last];
  const e21 = ema21Values[last];
  const e50 = ema50Values[last];
  const e5p  = ema5Values[last - 1];
  const e9p  = ema9Values[last - 1];

  // RSI
  const rsi14 = rsi(closes, 14);
  const rsi6  = rsi(closes, 6);
  const r14 = rsi14[last];
  const r6  = rsi6[last];

  // Stochastic
  const stoch = stochastic(completed, 14, 3);

  // MACD
  const macdData = macd(closes, 12, 26, 9);

  // Bollinger Bands
  const bb = bollingerBands(closes, 20, 2);

  // VWAP
  const vwapVal = vwap(completed.slice(-50));

  // ATR
  const atrVal = atr(completed, 14);

  // ADX
  const adxData = adx(completed, 14);

  // Current price (last completed close)
  const price = closes[last];
  const candle = completed[last];

  // Patterns (most recent 3 completed candles)
  const patterns = detectPatterns(completed);

  // ── Scoring ──────────────────────────────────────────────
  let bullScore = 0;
  let bearScore = 0;
  const reasons = [];

  // EMA Stacking (trend)
  if (e5 > e9 && e9 > e21 && e21 > e50) {
    bullScore += 15;
    reasons.push({ text: 'Full EMA stack: bullish (5>9>21>50)', dir: 'bull' });
  } else if (e5 < e9 && e9 < e21 && e21 < e50) {
    bearScore += 15;
    reasons.push({ text: 'Full EMA stack: bearish (5<9<21<50)', dir: 'bear' });
  } else if (e5 > e9 && e9 > e21) {
    bullScore += 8;
    reasons.push({ text: 'EMA 5>9>21 — partial bullish stack', dir: 'bull' });
  } else if (e5 < e9 && e9 < e21) {
    bearScore += 8;
    reasons.push({ text: 'EMA 5<9<21 — partial bearish stack', dir: 'bear' });
  }

  // EMA crossover (5 crossing 9)
  if (e5p < e9p && e5 > e9) {
    bullScore += 12;
    reasons.push({ text: 'EMA 5 crossed above EMA 9 (bullish crossover)', dir: 'bull' });
  } else if (e5p > e9p && e5 < e9) {
    bearScore += 12;
    reasons.push({ text: 'EMA 5 crossed below EMA 9 (bearish crossover)', dir: 'bear' });
  }

  // Price vs VWAP
  if (price > vwapVal) {
    bullScore += 8;
    reasons.push({ text: `Price above VWAP (${vwapVal.toFixed(5)})`, dir: 'bull' });
  } else {
    bearScore += 8;
    reasons.push({ text: `Price below VWAP (${vwapVal.toFixed(5)})`, dir: 'bear' });
  }

  // RSI 14
  if (r14 !== null) {
    if (r14 < 35) { bullScore += 10; reasons.push({ text: `RSI(14) oversold at ${r14.toFixed(1)}`, dir: 'bull' }); }
    else if (r14 > 65) { bearScore += 10; reasons.push({ text: `RSI(14) overbought at ${r14.toFixed(1)}`, dir: 'bear' }); }
    else if (r14 > 50) { bullScore += 3; }
    else { bearScore += 3; }
  }

  // RSI 6 (fast)
  if (r6 !== null) {
    if (r6 < 25) { bullScore += 8; reasons.push({ text: `RSI(6) deeply oversold at ${r6.toFixed(1)}`, dir: 'bull' }); }
    else if (r6 > 75) { bearScore += 8; reasons.push({ text: `RSI(6) deeply overbought at ${r6.toFixed(1)}`, dir: 'bear' }); }
    else if (r6 > 55) { bullScore += 2; }
    else if (r6 < 45) { bearScore += 2; }
  }

  // MACD
  if (macdData) {
    if (macdData.histogram > 0 && macdData.macd > macdData.signal) {
      bullScore += 10;
      reasons.push({ text: `MACD histogram positive (${macdData.histogram.toFixed(6)})`, dir: 'bull' });
    } else if (macdData.histogram < 0 && macdData.macd < macdData.signal) {
      bearScore += 10;
      reasons.push({ text: `MACD histogram negative (${macdData.histogram.toFixed(6)})`, dir: 'bear' });
    }
    if (macdData.macd > 0) { bullScore += 3; } else { bearScore += 3; }
  }

  // Stochastic
  if (stoch.k < 20 && stoch.d < 20) {
    bullScore += 8;
    reasons.push({ text: `Stochastic oversold K:${stoch.k.toFixed(1)} D:${stoch.d.toFixed(1)}`, dir: 'bull' });
  } else if (stoch.k > 80 && stoch.d > 80) {
    bearScore += 8;
    reasons.push({ text: `Stochastic overbought K:${stoch.k.toFixed(1)} D:${stoch.d.toFixed(1)}`, dir: 'bear' });
  } else if (stoch.k > stoch.d) {
    bullScore += 4;
  } else {
    bearScore += 4;
  }

  // Bollinger Bands
  if (bb) {
    if (price < bb.lower) {
      bullScore += 8;
      reasons.push({ text: `Price below BB lower (${bb.lower.toFixed(5)}) — mean reversion`, dir: 'bull' });
    } else if (price > bb.upper) {
      bearScore += 8;
      reasons.push({ text: `Price above BB upper (${bb.upper.toFixed(5)}) — mean reversion`, dir: 'bear' });
    }
    const bandWidth = (bb.upper - bb.lower) / bb.middle;
    if (bandWidth < 0.002) {
      reasons.push({ text: `BB squeeze detected — breakout likely`, dir: 'neutral' });
    }
  }

  // ADX — trend strength filter
  if (adxData.adx !== null) {
    if (adxData.adx > 25) {
      if (adxData.pdi > adxData.ndi) {
        bullScore += 6;
        reasons.push({ text: `Strong trend (ADX ${adxData.adx.toFixed(1)}) +DI>${'('}<DI — bullish`, dir: 'bull' });
      } else {
        bearScore += 6;
        reasons.push({ text: `Strong trend (ADX ${adxData.adx.toFixed(1)}) -DI>+DI — bearish`, dir: 'bear' });
      }
    } else {
      reasons.push({ text: `Weak trend (ADX ${adxData.adx.toFixed(1)}) — ranging market`, dir: 'neutral' });
    }
  }

  // ATR — volatility context
  const atrPct = atrVal / price * 100;
  if (atrPct > 0.08) {
    reasons.push({ text: `High volatility ATR: ${(atrPct).toFixed(3)}% of price`, dir: 'neutral' });
  }

  // Candlestick patterns
  for (const p of patterns) {
    if (p.direction === 'bullish') {
      bullScore += 10;
      reasons.push({ text: `Pattern: ${p.name}`, dir: 'bull' });
    } else if (p.direction === 'bearish') {
      bearScore += 10;
      reasons.push({ text: `Pattern: ${p.name}`, dir: 'bear' });
    } else {
      reasons.push({ text: `Pattern: ${p.name} (indecision)`, dir: 'neutral' });
    }
  }

  // ── Decision ─────────────────────────────────────────────
  const totalScore = bullScore + bearScore;
  const maxScore = 100;
  let direction = 'SKIP';
  let confidence = 50;

  if (totalScore > 0) {
    const bullPct = bullScore / totalScore * 100;
    const bearPct = bearScore / totalScore * 100;
    if (bullPct >= 60) {
      direction = 'BUY';
      confidence = Math.min(95, Math.round(50 + (bullPct - 50) * 1.8));
    } else if (bearPct >= 60) {
      direction = 'SELL';
      confidence = Math.min(95, Math.round(50 + (bearPct - 50) * 1.8));
    } else {
      direction = 'SKIP';
      confidence = Math.round(Math.max(bullPct, bearPct));
    }
  }

  const candleTime = completed[last].time;
  const nextCandleTime = candleTime + (State.tfConfig?.ms || 60000);

  return {
    direction,
    confidence,
    bullScore,
    bearScore,
    reasons,
    patterns,
    indicators: {
      ema5: e5, ema9: e9, ema21: e21, ema50: e50,
      rsi14: r14, rsi6: r6,
      stoch,
      macd: macdData,
      bb,
      vwap: vwapVal,
      atr: atrVal,
      adx: adxData,
    },
    price,
    candleTime,
    signalTime: Date.now(),
    nextCandleTime,
  };
}

// ── Render Functions ───────────────────────────────────────

function renderSignal(sig) {
  if (!sig) {
    $id('signal-area').innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📡</div>
        <p>Waiting for market data…<br>Select a pair and tap Refresh Signal.</p>
      </div>`;
    return;
  }

  const dir = sig.direction.toLowerCase();
  const arrows = { buy: '↑', sell: '↓', skip: '→' };
  const arrow = arrows[dir] || '?';

  $id('signal-area').innerHTML = `
    <div class="signal-card ${dir}">
      <div class="signal-header">
        <div class="signal-direction">
          <div class="signal-arrow ${dir}">${arrow}</div>
          <span class="signal-label ${dir}">${sig.direction}</span>
        </div>
        <div class="signal-confidence">
          <div class="confidence-pct">${sig.confidence}%</div>
          <div class="confidence-label">Confidence</div>
        </div>
      </div>
      <div class="conf-bar-wrap">
        <div class="conf-bar" style="width:${sig.confidence}%"></div>
      </div>
      <div class="scores-row">
        <div class="score-box bull">
          <div class="s-label">Bull Score</div>
          <div class="s-value">+${sig.bullScore}</div>
        </div>
        <div class="score-box bear">
          <div class="s-label">Bear Score</div>
          <div class="s-value">-${sig.bearScore}</div>
        </div>
      </div>
      <div class="reasons-list">
        <div class="reasons-title">Signal Reasons</div>
        ${sig.reasons.map(r => `
          <div class="reason-item">
            <span class="reason-dot ${r.dir === 'bull' ? 'bull' : r.dir === 'bear' ? 'bear' : 'neutral'}"></span>
            ${r.text}
          </div>`).join('')}
      </div>
      <div class="signal-times">
        <div class="time-item">
          <div class="t-label">Signal Time</div>
          <div class="t-value">${formatTime(sig.signalTime)}</div>
        </div>
        <div class="time-item">
          <div class="t-label">Candle Analyzed</div>
          <div class="t-value">${formatTime(sig.candleTime)}</div>
        </div>
        <div class="time-item">
          <div class="t-label">Next Candle At</div>
          <div class="t-value">${formatTime(sig.nextCandleTime)}</div>
        </div>
        <div class="time-item">
          <div class="t-label">Timeframe</div>
          <div class="t-value">${State.tfLabel}</div>
        </div>
      </div>
    </div>`;
}

function renderIndicators(ind) {
  if (!ind) return;

  const classFor = (val, low, high) =>
    val === null ? 'neutral' : val > high ? 'bearish' : val < low ? 'bullish' : 'neutral';

  const emaSignal = () => {
    if (!ind.ema5 || !ind.ema9) return 'neutral';
    return ind.ema5 > ind.ema9 ? 'bullish' : 'bearish';
  };

  const items = [
    { name: 'EMA 5',   val: ind.ema5?.toFixed(5),  cls: emaSignal(), sig: ind.ema5 > ind.ema9 ? 'Bullish' : 'Bearish' },
    { name: 'EMA 9',   val: ind.ema9?.toFixed(5),  cls: ind.ema9 < ind.ema21 ? 'bullish' : 'bearish', sig: ind.ema9 < ind.ema21 ? 'Below 21' : 'Above 21' },
    { name: 'EMA 21',  val: ind.ema21?.toFixed(5), cls: ind.ema21 < ind.ema50 ? 'bullish' : 'bearish', sig: ind.ema21 < ind.ema50 ? 'Below 50' : 'Above 50' },
    { name: 'EMA 50',  val: ind.ema50?.toFixed(5), cls: 'neutral', sig: 'Trend MA' },
    { name: 'RSI 14',  val: ind.rsi14?.toFixed(1), cls: ind.rsi14 < 35 ? 'bullish' : ind.rsi14 > 65 ? 'bearish' : 'neutral',
      sig: ind.rsi14 < 35 ? 'Oversold' : ind.rsi14 > 65 ? 'Overbought' : 'Neutral' },
    { name: 'RSI 6',   val: ind.rsi6?.toFixed(1),  cls: ind.rsi6 < 25 ? 'bullish' : ind.rsi6 > 75 ? 'bearish' : 'neutral',
      sig: ind.rsi6 < 25 ? 'Oversold' : ind.rsi6 > 75 ? 'Overbought' : 'Neutral' },
    { name: 'Stoch %K', val: ind.stoch?.k?.toFixed(1), cls: ind.stoch?.k < 20 ? 'bullish' : ind.stoch?.k > 80 ? 'bearish' : 'neutral',
      sig: ind.stoch?.k < 20 ? 'Oversold' : ind.stoch?.k > 80 ? 'Overbought' : 'Mid' },
    { name: 'Stoch %D', val: ind.stoch?.d?.toFixed(1), cls: ind.stoch?.d < 20 ? 'bullish' : ind.stoch?.d > 80 ? 'bearish' : 'neutral',
      sig: ind.stoch?.k > ind.stoch?.d ? 'K>D Bull' : 'K<D Bear' },
    { name: 'MACD',    val: ind.macd?.macd?.toFixed(6), cls: ind.macd?.histogram > 0 ? 'bullish' : 'bearish',
      sig: ind.macd?.histogram > 0 ? 'Positive' : 'Negative' },
    { name: 'MACD Hist', val: ind.macd?.histogram?.toFixed(6), cls: ind.macd?.histogram > 0 ? 'bullish' : 'bearish',
      sig: ind.macd?.histogram > 0 ? '↑ Bullish' : '↓ Bearish' },
    { name: 'BB Upper', val: ind.bb?.upper?.toFixed(5), cls: 'neutral', sig: 'Resistance' },
    { name: 'BB Lower', val: ind.bb?.lower?.toFixed(5), cls: 'neutral', sig: 'Support' },
    { name: 'VWAP',    val: ind.vwap?.toFixed(5), cls: ind.price > ind.vwap ? 'bullish' : 'bearish',
      sig: ind.price > ind.vwap ? 'Above' : 'Below' },
    { name: 'ATR 14',  val: ind.atr?.toFixed(6), cls: 'neutral', sig: 'Volatility' },
    { name: 'ADX 14',  val: ind.adx?.adx?.toFixed(1), cls: ind.adx?.adx > 25 ? (ind.adx?.pdi > ind.adx?.ndi ? 'bullish' : 'bearish') : 'neutral',
      sig: ind.adx?.adx > 25 ? 'Trending' : 'Ranging' },
    { name: '+DI / -DI', val: ind.adx?.pdi ? `${ind.adx.pdi.toFixed(1)}/${ind.adx.ndi.toFixed(1)}` : '—',
      cls: ind.adx?.pdi > ind.adx?.ndi ? 'bullish' : 'bearish',
      sig: ind.adx?.pdi > ind.adx?.ndi ? 'Bulls' : 'Bears' },
  ];

  $id('indicators-grid').innerHTML = items.map(it => `
    <div class="ind-card ${it.cls}">
      <div class="ind-name">${it.name}</div>
      <div class="ind-value">${it.val ?? '—'}</div>
      <div class="ind-signal ${it.cls}">${it.sig}</div>
    </div>`).join('');
}

function renderPatterns(patterns) {
  if (!patterns || patterns.length === 0) {
    $id('patterns-area').innerHTML = `<div class="no-patterns">No patterns detected in last 3 candles.</div>`;
    return;
  }
  $id('patterns-area').innerHTML = patterns.map(p => `
    <div class="pattern-chip ${p.direction}">
      <span>${p.direction === 'bullish' ? '↑' : p.direction === 'bearish' ? '↓' : '⟷'}</span>
      ${p.name}
    </div>`).join('');
}

function renderPrice(sig) {
  if (!sig) return;
  const el = $id('price-value');
  const pairlabel = $id('price-pair');
  const lastupdate = $id('last-update');
  if (el) el.textContent = sig.price.toFixed(5);
  if (pairlabel) pairlabel.textContent = State.pair;
  if (lastupdate) lastupdate.textContent = 'Updated: ' + formatTime(sig.signalTime);
}

function renderHistory() {
  const wins   = State.history.filter(h => h.result === 'WIN').length;
  const losses = State.history.filter(h => h.result === 'LOSS').length;
  const total  = State.history.length;
  const rate   = total > 0 ? Math.round((wins / total) * 100) : 0;

  $id('hist-total').textContent = total;
  $id('hist-wins').textContent  = wins;
  $id('hist-losses').textContent = losses;
  $id('hist-rate').textContent  = rate + '%';

  if (total === 0) {
    $id('history-list').innerHTML = `
      <div class="empty-state">
        <div class="empty-icon">📋</div>
        <p>No signals yet.<br>Generate your first signal and it'll appear here.</p>
      </div>`;
    return;
  }

  $id('history-list').innerHTML = [...State.history].reverse().map((h, idx) => {
    const realIdx = State.history.length - 1 - idx;
    const dir = h.direction.toLowerCase();
    return `
      <div class="history-item ${dir}">
        <div class="hist-top">
          <span class="hist-pair">${h.pair}</span>
          <div class="hist-sig">
            <span class="sig-badge ${dir}">${h.direction}</span>
            <span class="conf-badge">${h.confidence}%</span>
            <span class="hist-tf-badge">${h.timeframe}</span>
          </div>
        </div>
        <div class="hist-bottom">
          <span class="hist-time">${formatDateTime(h.signalTime)}</span>
          <div class="hist-result-btns">
            <button class="result-btn win-btn ${h.result === 'WIN' ? 'active-win' : ''}"
              onclick="markResult(${realIdx}, 'WIN')">WIN</button>
            <button class="result-btn loss-btn ${h.result === 'LOSS' ? 'active-loss' : ''}"
              onclick="markResult(${realIdx}, 'LOSS')">LOSS</button>
          </div>
        </div>
      </div>`;
  }).join('');
}

function markResult(idx, result) {
  State.history[idx].result = result;
  saveHistory();
  renderHistory();
  showToast(`Marked as ${result}`);
}
window.markResult = markResult;

// ── Chart ──────────────────────────────────────────────────

function initChart() {
  const container = $id('chart-container');
  if (!container || typeof LightweightCharts === 'undefined') return;

  if (State.chart) {
    State.chart.remove();
    State.chart = null;
    State.candleSeries = null;
    State.emaSeries = {};
  }

  State.chart = LightweightCharts.createChart(container, {
    width: container.clientWidth,
    height: container.clientHeight,
    layout: {
      background: { color: '#060912' },
      textColor: '#8899b4',
    },
    grid: {
      vertLines: { color: '#1e2d45' },
      horzLines: { color: '#1e2d45' },
    },
    crosshair: {
      mode: LightweightCharts.CrosshairMode.Normal,
    },
    rightPriceScale: {
      borderColor: '#1e2d45',
      textColor: '#8899b4',
    },
    timeScale: {
      borderColor: '#1e2d45',
      textColor: '#8899b4',
      timeVisible: true,
      secondsVisible: false,
    },
  });

  State.candleSeries = State.chart.addCandlestickSeries({
    upColor:          '#00e676',
    downColor:        '#ff3d6b',
    borderUpColor:    '#00e676',
    borderDownColor:  '#ff3d6b',
    wickUpColor:      '#00e676',
    wickDownColor:    '#ff3d6b',
  });

  // EMA lines
  const emaColors = { ema5: '#00d4ff', ema9: '#9c6bff', ema21: '#ffab00', ema50: '#ff3d6b' };
  for (const [key, color] of Object.entries(emaColors)) {
    State.emaSeries[key] = State.chart.addLineSeries({
      color, lineWidth: 1.5, priceLineVisible: false, lastValueVisible: false,
    });
  }

  // VWAP line
  State.emaSeries.vwap = State.chart.addLineSeries({
    color: '#00ff88', lineWidth: 1.5, lineStyle: LightweightCharts.LineStyle.Dashed,
    priceLineVisible: false, lastValueVisible: false,
  });

  // Handle resize
  const ro = new ResizeObserver(() => {
    if (State.chart) {
      State.chart.resize(container.clientWidth, container.clientHeight);
    }
  });
  ro.observe(container);
}

function updateChart(candles, indicators) {
  if (!State.candleSeries || candles.length === 0) return;

  const chartData = candles.map(c => ({
    time: Math.floor(c.time / 1000),
    open: c.open, high: c.high, low: c.low, close: c.close,
  }));

  State.candleSeries.setData(chartData);

  // EMAs
  const closes = candles.map(c => c.close);
  const emas = {
    ema5:  ema(closes, 5),
    ema9:  ema(closes, 9),
    ema21: ema(closes, 21),
    ema50: ema(closes, 50),
  };

  for (const [key, vals] of Object.entries(emas)) {
    if (State.emaSeries[key]) {
      State.emaSeries[key].setData(
        candles.map((c, i) => ({ time: Math.floor(c.time / 1000), value: vals[i] }))
      );
    }
  }

  // VWAP
  if (State.emaSeries.vwap) {
    let cumTPV = 0, cumVol = 0;
    const vwapLine = candles.map(c => {
      const tp = (c.high + c.low + c.close) / 3;
      cumTPV += tp * (c.volume || 1);
      cumVol += (c.volume || 1);
      return { time: Math.floor(c.time / 1000), value: cumVol > 0 ? cumTPV / cumVol : c.close };
    });
    State.emaSeries.vwap.setData(vwapLine);
  }

  // Signal markers
  if (State.signal && State.candleSeries) {
    const markers = [{
      time: Math.floor(State.signal.candleTime / 1000),
      position: State.signal.direction === 'BUY' ? 'belowBar' : 'aboveBar',
      color: State.signal.direction === 'BUY' ? '#00e676' : State.signal.direction === 'SELL' ? '#ff3d6b' : '#ffab00',
      shape: State.signal.direction === 'BUY' ? 'arrowUp' : State.signal.direction === 'SELL' ? 'arrowDown' : 'circle',
      text: `${State.signal.direction} ${State.signal.confidence}%`,
    }];
    State.candleSeries.setMarkers(markers);
  }
}

// ── Data Refresh ───────────────────────────────────────────

async function refreshData() {
  if (State.isLoading) return;
  State.isLoading = true;

  const btn = $id('btn-refresh');
  if (btn) { btn.classList.add('loading'); btn.disabled = true; }

  setConn('connecting');

  try {
    const tfCfg = State.tfConfig;
    const rawCandles = await fetchCandles(State.pair, tfCfg.interval, 120);

    // Build synthetic sub-candles if needed
    const candles = aggregateCandles(rawCandles, tfCfg.aggregate);
    State.candles = candles;

    // Show aggregation note for sub-minute TFs
    const aggInfo = $id('agg-info');
    if (aggInfo) {
      if (tfCfg.desc) {
        aggInfo.innerHTML = `<strong>ℹ️ Synthetic candles:</strong> ${tfCfg.desc}. Signal engine uses completed 1-minute candles as the atomic analytical unit.`;
        aggInfo.classList.add('visible');
      } else {
        aggInfo.classList.remove('visible');
      }
    }

    // Compute signal on real 1min candles for accuracy
    const sigCandles = tfCfg.aggregate > 1 ? rawCandles : candles;
    const sig = computeSignal(sigCandles);
    State.signal = sig;
    State.lastUpdate = Date.now();

    // Render
    renderSignal(sig);
    if (sig) {
      renderIndicators({ ...sig.indicators, price: sig.price });
      renderPatterns(sig.patterns);
      renderPrice(sig);
      updateChart(candles.slice(-80), sig.indicators);

      // Auto-save to history if new signal
      const lastHist = State.history[State.history.length - 1];
      const isNew = !lastHist ||
        lastHist.candleTime !== sig.candleTime ||
        lastHist.pair !== State.pair ||
        lastHist.timeframe !== State.tfLabel;

      if (isNew && sig.direction !== 'SKIP') {
        State.history.push({
          pair: State.pair,
          timeframe: State.tfLabel,
          direction: sig.direction,
          confidence: sig.confidence,
          signalTime: sig.signalTime,
          candleTime: sig.candleTime,
          result: null,
        });
        saveHistory();
        renderHistory();
      }
    }

    setConn('connected');

  } catch (err) {
    console.error('Fetch error:', err);
    setConn('error');
    showToast('Error: ' + err.message, 5000);
  } finally {
    State.isLoading = false;
    if (btn) { btn.classList.remove('loading'); btn.disabled = false; }
  }
}

// ── Persistence ────────────────────────────────────────────

function saveHistory() {
  try { localStorage.setItem('fsp_history', JSON.stringify(State.history)); } catch (e) {}
}

function loadHistory() {
  try {
    const raw = localStorage.getItem('fsp_history');
    if (raw) State.history = JSON.parse(raw);
  } catch (e) { State.history = []; }
}

function saveApiKey(key) {
  try { localStorage.setItem('fsp_apikey', key); } catch (e) {}
}

function loadApiKey() {
  try { return localStorage.getItem('fsp_apikey') || ''; } catch (e) { return ''; }
}

// ── Tabs ───────────────────────────────────────────────────

function switchTab(tabId) {
  document.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tabId));
  document.querySelectorAll('.tab-pane').forEach(p => p.classList.toggle('active', p.id === 'tab-' + tabId));
  if (tabId === 'chart') {
    setTimeout(() => {
      if (State.chart) State.chart.resize($id('chart-container').clientWidth, $id('chart-container').clientHeight);
      if (State.candles.length > 0) updateChart(State.candles.slice(-80), State.signal?.indicators);
    }, 100);
  }
  if (tabId === 'history') renderHistory();
}

// ── Init ───────────────────────────────────────────────────

function initApp() {
  // Register service worker
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('./service-worker.js').catch(e => console.warn('SW:', e));
  }

  // Load persisted data
  loadHistory();
  State.apiKey = loadApiKey();

  // Populate pair selector
  const pairSel = $id('pair-select');
  if (pairSel) {
    PAIRS.forEach(p => {
      const opt = document.createElement('option');
      opt.value = p; opt.textContent = p;
      if (p === State.pair) opt.selected = true;
      pairSel.appendChild(opt);
    });
    pairSel.addEventListener('change', e => {
      State.pair = e.target.value;
      updateSettingsDisplay();
    });
  }

  // Timeframe selector
  const tfSel = $id('tf-select');
  if (tfSel) {
    tfSel.addEventListener('change', e => {
      State.tfLabel = e.target.value;
      State.tfConfig = TF_CONFIG[e.target.value];
      State.refreshInterval = TF_CONFIG[e.target.value]?.ms || 60000;
      updateSettingsDisplay();
      resetAutoRefresh();
    });
    State.tfLabel = tfSel.value || '1m';
    State.tfConfig = TF_CONFIG[State.tfLabel] || TF_CONFIG['1m'];
  }

  // Tabs
  document.querySelectorAll('.tab-btn').forEach(btn => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Refresh button
  const btnRef = $id('btn-refresh');
  if (btnRef) btnRef.addEventListener('click', refreshData);

  // API gate
  const savedKey = loadApiKey();
  if (savedKey) {
    State.apiKey = savedKey;
    showApp();
  } else {
    $id('api-gate').style.display = 'flex';
  }

  // Gate form submit
  const gateBtn = $id('gate-submit');
  if (gateBtn) {
    gateBtn.addEventListener('click', () => {
      const key = $id('gate-key-input').value.trim();
      if (!key) { showToast('Please enter your API key'); return; }
      State.apiKey = key;
      saveApiKey(key);
      showApp();
    });
  }

  // Settings: change API key
  const changeKeyBtn = $id('change-key-btn');
  if (changeKeyBtn) {
    changeKeyBtn.addEventListener('click', () => {
      State.apiKey = '';
      saveApiKey('');
      $id('app').classList.remove('visible');
      $id('api-gate').style.display = 'flex';
    });
  }

  // Settings: clear history
  const clearBtn = $id('clear-history-btn');
  if (clearBtn) {
    clearBtn.addEventListener('click', () => {
      if (confirm('Clear all signal history?')) {
        State.history = [];
        saveHistory();
        renderHistory();
        showToast('History cleared');
      }
    });
  }

  updateSettingsDisplay();
}

function showApp() {
  $id('api-gate').style.display = 'none';
  $id('app').classList.add('visible');
  setTimeout(() => {
    initChart();
    updateSettingsDisplay();
    refreshData();
    resetAutoRefresh();
    hideLoadingOverlay();
  }, 200);
}

function hideLoadingOverlay() {
  const overlay = $id('loading-overlay');
  if (overlay) {
    overlay.classList.add('hidden');
    setTimeout(() => overlay.remove(), 500);
  }
}

function resetAutoRefresh() {
  if (State.refreshTimer) clearInterval(State.refreshTimer);
  const interval = Math.max(State.refreshInterval || 60000, 10000);
  State.refreshTimer = setInterval(refreshData, interval);
}

function updateSettingsDisplay() {
  const el = $id('settings-api-key');
  if (el) el.textContent = State.apiKey ? '●●●●' + State.apiKey.slice(-4) : 'Not set';
  const pairEl = $id('settings-pair');
  if (pairEl) pairEl.textContent = State.pair;
  const tfEl = $id('settings-tf');
  if (tfEl) tfEl.textContent = State.tfLabel;
  const intEl = $id('settings-interval');
  if (intEl) {
    const s = (State.refreshInterval || 60000) / 1000;
    intEl.textContent = s >= 60 ? (s / 60) + 'min' : s + 's';
  }
}

document.addEventListener('DOMContentLoaded', initApp);
