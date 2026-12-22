const YAHOO = "https://query1.finance.yahoo.com/v8/finance/chart";

const TIMEFRAMES = {
  "5M":  { interval: "5m",  range: "5d" },
  "15M": { interval: "15m", range: "10d" },
  "30M": { interval: "30m", range: "10d" },
  "1H":  { interval: "1h",  range: "1mo" },
  "2H":  { interval: "1h",  range: "1mo" },
  "4H":  { interval: "1h",  range: "3mo" },
  "1D":  { interval: "1d",  range: "1y" }
};

const CRYPTO = new Set([
  "BTC","ETH","SOL","XRP","DOGE","ADA","BNB",
  "LTC","BCH","AVAX","LINK","DOT","TRX","MATIC","SHIB"
]);

function normalizeSymbol(symbol) {
  return String(symbol || "").trim().toUpperCase();
}

function toYahooSymbol(symbol) {
  const s = normalizeSymbol(symbol);

  if (CRYPTO.has(s)) {
    return `${s}-USD`;
  }

  if (/^[A-Z]{6}$/.test(s)) {
    return `${s}=X`;
  }

  return s;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function timeframeSeconds(timeframe) {
  return {
    "5M": 300,
    "15M": 900,
    "30M": 1800,
    "1H": 3600,
    "2H": 7200,
    "4H": 14400,
    "1D": 86400
  }[timeframe];
}

function resampleCandles(candles, seconds) {
  if (!candles.length) return [];

  const groups = new Map();

  for (const candle of candles) {
    const bucket = Math.floor(candle.time / seconds) * seconds;

    if (!groups.has(bucket)) {
      groups.set(bucket, []);
    }

    groups.get(bucket).push(candle);
  }

  const result = [];

  for (const [time, group] of groups) {
    if (!group.length) continue;

    result.push({
      time,
      open: group[0].open,
      high: Math.max(...group.map(c => c.high)),
      low: Math.min(...group.map(c => c.low)),
      close: group[group.length - 1].close,
      volume: group.reduce((sum, c) => sum + (c.volume || 0), 0)
    });
  }

  return result.sort((a, b) => a.time - b.time);
}

async function getCandles(symbol, timeframe) {
  const config = TIMEFRAMES[timeframe];

  if (!config) {
    throw new Error(`Unsupported timeframe: ${timeframe}`);
  }

  const yahooSymbol = toYahooSymbol(symbol);

  const url =
    `${YAHOO}/${encodeURIComponent(yahooSymbol)}` +
    `?interval=${config.interval}&range=${config.range}`;

  let response = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "application/json,text/plain,*/*"
    }
  });

  if (response.status === 429) {
    await sleep(1500);

    response = await fetch(url, {
      headers: {
        "User-Agent": "Mozilla/5.0",
        "Accept": "application/json,text/plain,*/*"
      }
    });
  }

  if (!response.ok) {
    throw new Error(`Yahoo HTTP ${response.status} for ${yahooSymbol}`);
  }

  const data = await response.json();
  const result = data?.chart?.result?.[0];

  if (!result) {
    throw new Error(`No Yahoo data for ${symbol}`);
  }

  const timestamps = result.timestamp || [];
  const quote = result.indicators?.quote?.[0];

  if (!quote) {
    throw new Error(`No quote data for ${symbol}`);
  }

  let candles = timestamps.map((time, i) => ({
    time,
    open: quote.open?.[i],
    high: quote.high?.[i],
    low: quote.low?.[i],
    close: quote.close?.[i],
    volume: quote.volume?.[i] || 0
  })).filter(c =>
    Number.isFinite(c.open) &&
    Number.isFinite(c.high) &&
    Number.isFinite(c.low) &&
    Number.isFinite(c.close)
  );

  const now = Math.floor(Date.now() / 1000);
  const seconds = timeframeSeconds(timeframe);

  candles = candles.filter(c =>
    c.time + seconds <= now
  );

  if (timeframe === "2H") {
    candles = resampleCandles(candles, 7200);
  }

  if (timeframe === "4H") {
    candles = resampleCandles(candles, 14400);
  }

  return candles;
}

function parabolicSAR(candles, step = 0.02, maximum = 0.2) {
  if (!candles || candles.length < 3) {
    return [];
  }

  const sar = new Array(candles.length).fill(null);
  const direction = new Array(candles.length).fill(null);

  let bullish = candles[1].close >= candles[0].close;

  let currentSAR = bullish
    ? candles[0].low
    : candles[0].high;

  let extremePoint = bullish
    ? candles[1].high
    : candles[1].low;

  let acceleration = step;

  sar[1] = currentSAR;
  direction[1] = bullish ? 1 : -1;

  for (let i = 2; i < candles.length; i++) {
    let nextSAR = currentSAR +
      acceleration * (extremePoint - currentSAR);

    if (bullish) {
      nextSAR = Math.min(
        nextSAR,
        candles[i - 1].low,
        candles[i - 2].low
      );

      if (candles[i].low < nextSAR) {
        bullish = false;
        nextSAR = extremePoint;
        extremePoint = candles[i].low;
        acceleration = step;
      } else {
        if (candles[i].high > extremePoint) {
          extremePoint = candles[i].high;
          acceleration = Math.min(
            acceleration + step,
            maximum
          );
        }
      }
    } else {
      nextSAR = Math.max(
        nextSAR,
        candles[i - 1].high,
        candles[i - 2].high
      );

      if (candles[i].high > nextSAR) {
        bullish = true;
        nextSAR = extremePoint;
        extremePoint = candles[i].high;
        acceleration = step;
      } else {
        if (candles[i].low < extremePoint) {
          extremePoint = candles[i].low;
          acceleration = Math.min(
            acceleration + step,
            maximum
          );
        }
      }
    }

    currentSAR = nextSAR;
    sar[i] = currentSAR;
    direction[i] = bullish ? 1 : -1;
  }

  return { sar, direction };
}

function calculateSignal(candles, symbol, timeframe) {
  if (!candles || candles.length < 20) {
    return {
      symbol,
      timeframe,
      signal: null,
      message: "Not enough candle data."
    };
  }

  const psar = parabolicSAR(candles, 0.02, 0.2);

  const i = candles.length - 1;
  const previous = i - 1;

  const currentDirection = psar.direction[i];
  const previousDirection = psar.direction[previous];

  let signal = null;

  if (previousDirection === -1 && currentDirection === 1) {
    signal = "BUY";
  }

  if (previousDirection === 1 && currentDirection === -1) {
    signal = "SELL";
  }

  const price = candles[i].close;
  const sar = psar.sar[i];

  return {
    symbol,
    timeframe,
    signal,
    price,
    sar,
    candleTime: candles[i].time,
    previousDirection,
    currentDirection
  };
}

function formatPrice(price) {
  if (!Number.isFinite(price)) return "N/A";

  return price >= 100
    ? price.toFixed(2)
    : price >= 1
      ? price.toFixed(5)
      : price.toFixed(8);
}

function alertText(result) {
  const isBuy = result.signal === "BUY";

  return `${isBuy ? "🟢 BUY SIGNAL" : "🔴 SELL SIGNAL"}

Asset: ${result.symbol}
Timeframe: ${result.timeframe}
Price: ${formatPrice(result.price)}

Parabolic SAR: ${formatPrice(result.sar)}

New PSAR reversal dot printed ${isBuy ? "BELOW" : "ABOVE"} the candle.

PSAR Settings:
Step: 0.020
Maximum: 0.200`;
}

async function sendTelegram(env, chatId, text) {
  if (!env.TELEGRAM_BOT_TOKEN) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN");
  }

  const url =
    `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`;

  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      chat_id: chatId,
      text
    })
  });

  if (!response.ok) {
    throw new Error(`Telegram HTTP ${response.status}`);
  }
}

async function ensureDatabase(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS watches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      symbol TEXT NOT NULL,
      timeframe TEXT NOT NULL,
      last_alert_candle INTEGER,
      last_signal TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(chat_id, symbol, timeframe)
    )
  `).run();
}

async function scanWatches(env) {
  const result = await env.DB.prepare(`
    SELECT
      id,
      chat_id,
      symbol,
      timeframe,
      last_alert_candle,
      last_signal
    FROM watches
  `).all();

  for (const watch of result.results || []) {
    try {
      const candles = await getCandles(
        watch.symbol,
        watch.timeframe
      );

      const signal = calculateSignal(
        candles,
        watch.symbol,
        watch.timeframe
      );

      if (!signal.signal) continue;

      if (
        watch.last_alert_candle === signal.candleTime &&
        watch.last_signal === signal.signal
      ) {
        continue;
      }

      await sendTelegram(
        env,
        watch.chat_id,
        alertText(signal)
      );

      await env.DB.prepare(`
        UPDATE watches
        SET
          last_alert_candle = ?,
          last_signal = ?
        WHERE id = ?
      `).bind(
        signal.candleTime,
        signal.signal,
        watch.id
      ).run();

    } catch (error) {
      console.error(
        `Watch error ${watch.symbol} ${watch.timeframe}:`,
        error
      );
    }
  }
}

async function handleTelegram(env, update) {
  const message = update?.message;

  if (!message?.chat?.id || !message.text) {
    return;
  }

  const chatId = message.chat.id;
  const text = message.text.trim();
  const parts = text.split(/\s+/);
  const command = parts[0].toLowerCase();

  await ensureDatabase(env);

  if (command === "/start" || command === "/help") {
    await sendTelegram(
      env,
      chatId,
      `🤖 ReversalStrategyparabot

Strategy: Parabolic SAR
Step: 0.020
Maximum: 0.200

🟢 BUY = new PSAR dot prints below the candle.
🔴 SELL = new PSAR dot prints above the candle.

Commands:
/signal EURUSD 1H
/watch EURUSD 1H
/watchlist
/stop EURUSD 1H
/stop

Supported timeframes:
5M, 15M, 30M, 1H, 2H, 4H, 1D`
    );
    return;
  }

  if (command === "/signal") {
    const symbol = normalizeSymbol(parts[1]);
    const timeframe = String(parts[2] || "").toUpperCase();

    if (!symbol || !TIMEFRAMES[timeframe]) {
      await sendTelegram(
        env,
        chatId,
        "Usage: /signal EURUSD 1H\n\nSupported: 5M, 15M, 30M, 1H, 2H, 4H, 1D"
      );
      return;
    }

    const candles = await getCandles(
      symbol,
      timeframe
    );

    const result = calculateSignal(
      candles,
      symbol,
      timeframe
    );

    await env.DB.prepare(`
      INSERT OR IGNORE INTO watches
        (
          chat_id,
          symbol,
          timeframe,
          last_alert_candle,
          last_signal,
          created_at
        )
      VALUES (?, ?, ?, NULL, NULL, ?)
    `).bind(
      String(chatId),
      symbol,
      timeframe,
      Math.floor(Date.now() / 1000)
    ).run();

    if (result.signal) {
      await sendTelegram(
        env,
        chatId,
        alertText(result)
      );
    } else {
      await sendTelegram(
        env,
        chatId,
        `⚪ NO SIGNAL

Asset: ${symbol}
Timeframe: ${timeframe}
Price: ${formatPrice(result.price)}

No new Parabolic SAR reversal dot on the latest completed candle.

PSAR: ${formatPrice(result.sar)}
Previous direction: ${result.previousDirection}
Current direction: ${result.currentDirection}`
      );
    }

    return;
  }

  if (command === "/watch") {
    const symbol = normalizeSymbol(parts[1]);
    const timeframe = String(parts[2] || "").toUpperCase();

    if (!symbol || !TIMEFRAMES[timeframe]) {
      await sendTelegram(
        env,
        chatId,
        "Usage: /watch EURUSD 1H\n\nSupported: 5M, 15M, 30M, 1H, 2H, 4H, 1D"
      );
      return;
    }

    await env.DB.prepare(`
      INSERT OR IGNORE INTO watches
        (
          chat_id,
          symbol,
          timeframe,
          last_alert_candle,
          last_signal,
          created_at
        )
      VALUES (?, ?, ?, NULL, NULL, ?)
    `).bind(
      String(chatId),
      symbol,
      timeframe,
      Math.floor(Date.now() / 1000)
    ).run();

    await sendTelegram(
      env,
      chatId,
      `👁️ MONITORING STARTED

Asset: ${symbol}
Timeframe: ${timeframe}

Strategy: Parabolic SAR
Step: 0.020
Maximum: 0.200

Waiting for a new reversal dot on a completed candle.`
    );

    return;
  }

  if (command === "/watchlist") {
    const result = await env.DB.prepare(`
      SELECT symbol, timeframe
      FROM watches
      WHERE chat_id = ?
      ORDER BY symbol, timeframe
    `).bind(String(chatId)).all();

    if (!result.results?.length) {
      await sendTelegram(
        env,
        chatId,
        "No active watches."
      );
      return;
    }

    const lines = result.results.map(
      (row, index) =>
        `${index + 1}. ${row.symbol} — ${row.timeframe}`
    );

    await sendTelegram(
      env,
      chatId,
      `👁️ ACTIVE WATCHES\n\n${lines.join("\n")}`
    );

    return;
  }

  if (command === "/stop") {
    const symbol = normalizeSymbol(parts[1]);
    const timeframe = String(parts[2] || "").toUpperCase();

    if (symbol && timeframe) {
      await env.DB.prepare(`
        DELETE FROM watches
        WHERE chat_id = ?
          AND symbol = ?
          AND timeframe = ?
      `).bind(
        String(chatId),
        symbol,
        timeframe
      ).run();

      await sendTelegram(
        env,
        chatId,
        `🛑 Monitoring stopped\n\n${symbol} — ${timeframe}`
      );

      return;
    }

    await env.DB.prepare(`
      DELETE FROM watches
      WHERE chat_id = ?
    `).bind(String(chatId)).run();

    await sendTelegram(
      env,
      chatId,
      "🛑 All monitoring stopped."
    );

    return;
  }

  if (command === "/psartest") {
    const symbol = normalizeSymbol(parts[1]);
    const timeframe = String(parts[2] || "").toUpperCase();

    if (!symbol || !TIMEFRAMES[timeframe]) {
      await sendTelegram(
        env,
        chatId,
        "Usage: /psartest EURUSD 1H"
      );
      return;
    }

    const candles = await getCandles(symbol, timeframe);
    const psar = parabolicSAR(candles, 0.02, 0.2);

    let reversals = 0;
    let buys = 0;
    let sells = 0;

    for (let i = 2; i < psar.direction.length; i++) {
      const prev = psar.direction[i - 1];
      const curr = psar.direction[i];

      if (prev === -1 && curr === 1) {
        reversals++;
        buys++;
      }

      if (prev === 1 && curr === -1) {
        reversals++;
        sells++;
      }
    }

    await sendTelegram(
      env,
      chatId,
      `🔎 PSAR TEST

Asset: ${symbol}
Timeframe: ${timeframe}
Candles: ${candles.length}

PSAR reversals found: ${reversals}
BUY reversals: ${buys}
SELL reversals: ${sells}`
    );

    return;
  }

  await sendTelegram(
    env,
    chatId,
    "Unknown command. Send /help for available commands."
  );
}

export default {
  async fetch(request, env) {
    try {
      await ensureDatabase(env);

      if (request.method === "POST") {
        const update = await request.json();

        await handleTelegram(
          env,
          update
        );

        return new Response("OK");
      }

      return new Response(
        "ReversalStrategyparabot is running."
      );
    } catch (error) {
      console.error(error);

      return new Response(
        "Internal error",
        { status: 500 }
      );
    }
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      scanWatches(env)
    );
  }
};
