import YahooFinance from "yahoo-finance2";
import { getCandles } from "@mathieuc/tradingview/data";
import pool from "../config/mysql.js";
import { defaultRateLimiter } from "./rateLimiter.js";
import { isIndianMarketHoliday, isMetalsMarketHoliday, isPhantomOrUnopenedCandle } from "../utils/holidayUtils.js";

const yahooFinance = new YahooFinance({
  suppressNotices: ["ripHistorical", "yahooSurvey"],
  validation: {
    logErrors: false,
    logOptionsErrors: false,
  },
});

export const GLOBAL_TARGET_ASSETS = [
  { symbol: "DELTAIN:BTCUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Bitcoin Delta Perpetual" },
  { symbol: "DELTAIN:ETHUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Ethereum Delta Perpetual" },
  { symbol: "DELTAIN:XRPUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "XRP Delta Perpetual" },
  { symbol: "DELTAIN:SOLUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Solana Delta Perpetual" },
  { symbol: "DELTAIN:XAUTUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Gold (XAUT) Delta Perpetual" },
  { symbol: "DELTAIN:PAXGUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Paxos Gold (PAXG) Delta Perpetual" },
  { symbol: "DELTAIN:SLVONUSD.P", exchange: "CRYPTO", indice: "Crypto", name: "Silver (SLVON) Delta Perpetual" },
  { symbol: "OANDA:XAUUSD", exchange: "METALS", indice: "Metals", name: "Gold / US Dollar (OANDA)" },
  { symbol: "OANDA:XAGUSD", exchange: "METALS", indice: "Metals", name: "Silver / US Dollar (OANDA)" },
];

/**
 * Format a Date or date string to YYYY-MM-DD
 */
export function formatDateStr(dateInput) {
  if (!dateInput) {
    return new Date().toISOString().slice(0, 10);
  }
  if (typeof dateInput === "string") {
    return dateInput.slice(0, 10);
  }
  return dateInput.toISOString().slice(0, 10);
}

/**
 * Resolves a symbol into a valid Yahoo Finance ticker symbol
 */
export function resolveYahooSymbol(symbol, exchange) {
  if (!symbol) return "";
  const s = String(symbol).trim().toUpperCase();

  // Spot metals map to Yahoo liquid futures
  if (s === "XAUUSD=X" || s === "XAU-USD") return "GC=F";
  if (s === "XAGUSD=X" || s === "XAG-USD") return "SI=F";

  // Index symbols, currency pairs, or crypto pairs already formatted
  if (s.startsWith("^") || s.includes("=") || s.includes("-")) {
    return s;
  }
  // Already has .NS or .BO suffix
  if (s.endsWith(".NS") || s.endsWith(".BO")) {
    return s;
  }
  // Indian exchange routing
  if (String(exchange).toUpperCase() === "BSE") {
    return `${s}.BO`;
  }
  return `${s}.NS`;
}

/**
 * ============================================================================
 * 1. INDIAN MARKET EOD INGESTION (NSE & BSE)
 * ============================================================================
 * Fetches today's daily candles for active Indian equities and upserts into MySQL.
 */
export async function syncIndianEOD(options = {}) {
  const startTime = Date.now();
  const targetDateStr = formatDateStr(options.date);
  console.log(
    `[EODSync] [${new Date().toISOString()}] Starting Indian Market EOD sync for date: ${targetDateStr}...`
  );

  // Check if target date is an Indian market holiday / weekend closure
  const holidayCheck = isIndianMarketHoliday(targetDateStr);
  if (!options.force && holidayCheck.isHoliday) {
    console.log(
      `[EODSync] [${new Date().toISOString()}] 🏖️ Target date ${targetDateStr} is a market holiday / closed (${holidayCheck.reason}). Skipping Indian EOD sync.`
    );
    return {
      success: true,
      market: "INDIAN",
      targetDate: targetDateStr,
      skipped: true,
      reason: holidayCheck.reason,
      totalSymbols: 0,
      syncedCount: 0,
      failedCount: 0,
      skippedCount: 0,
      recoveredCount: 0,
      retryPassesRun: 0,
      durationMs: Date.now() - startTime,
      failedSymbols: [],
    };
  }

  // 1. Fetch active symbols from symbols table (or historical_candles fallback)
  let symbols = [];
  try {
    const [symbolRows] = await pool.query(
      `SELECT symbol, exchange FROM symbols WHERE exchange IN ('NSE', 'BSE') ORDER BY symbol ASC`
    );
    if (symbolRows && symbolRows.length > 0) {
      symbols = symbolRows;
    } else {
      const [candleSymbols] = await pool.query(
        `SELECT DISTINCT symbol FROM historical_candles ORDER BY symbol ASC`
      );
      symbols = candleSymbols;
    }
  } catch (dbErr) {
    console.error(`[EODSync] Error fetching symbol list from database:`, dbErr.message);
    throw dbErr;
  }

  if (options.limit && !isNaN(Number(options.limit))) {
    symbols = symbols.slice(0, Number(options.limit));
  }

  console.log(
    `[EODSync] [${new Date().toISOString()}] Found ${symbols.length} Indian equity symbols to process.`
  );

  defaultRateLimiter.clearFailedQueue();
  let syncedCount = 0;
  let failedCount = 0;
  let skippedCount = 0;
  const candleBatch = [];
  const batchSize = 100;

  const targetDateObj = new Date(targetDateStr);
  const period1 = new Date(targetDateObj.getTime() - 2 * 86400000); // 2 days buffer
  const period2 = new Date(targetDateObj.getTime() + 1 * 86400000); // next day

  for (let i = 0; i < symbols.length; i++) {
    const symObj = symbols[i];
    const ySymbol = resolveYahooSymbol(symObj.symbol, symObj.exchange);

    try {
      const rawCandles = await defaultRateLimiter.executeWithRetry(async () => {
        return await yahooFinance.historical(ySymbol, {
          period1,
          period2,
          interval: "1d",
        });
      }, ySymbol);

      if (!rawCandles || rawCandles.length === 0) {
        skippedCount++;
        continue;
      }

      // Find the candle matching the targetDateStr or latest available
      let matchedCandle = rawCandles.find(
        (c) => formatDateStr(c.date) === targetDateStr
      );
      if (!matchedCandle) {
        matchedCandle = rawCandles[rawCandles.length - 1];
      }

      // Check if candle is a forward-fill / unopened phantom candle (flat price + 0 volume)
      if (matchedCandle && !isPhantomOrUnopenedCandle(matchedCandle)) {
        candleBatch.push([
          symObj.symbol,
          formatDateStr(matchedCandle.date),
          Number(matchedCandle.open.toFixed(4)),
          Number(matchedCandle.high.toFixed(4)),
          Number(matchedCandle.low.toFixed(4)),
          Number(matchedCandle.close.toFixed(4)),
          matchedCandle.volume !== undefined && matchedCandle.volume !== null && !isNaN(Number(matchedCandle.volume))
            ? Number(matchedCandle.volume)
            : 0,
        ]);
        syncedCount++;
      } else {
        skippedCount++;
      }
    } catch (err) {
      failedCount++;
      // Rate limiter logs error, loop continues without crashing
    }

    // Flush batch to database
    if (candleBatch.length >= batchSize) {
      await bulkUpsertHistoricalCandles(candleBatch.splice(0, candleBatch.length));
    }

    if ((i + 1) % 100 === 0 || i === symbols.length - 1) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(
        `[EODSync] [${new Date().toISOString()}] Progress: ${i + 1}/${symbols.length} processed (${syncedCount} synced, ${failedCount} failed, ${skippedCount} skipped) in ${elapsed}s`
      );
    }
  }

  // Flush remaining batch from Pass 1
  if (candleBatch.length > 0) {
    await bulkUpsertHistoricalCandles(candleBatch.splice(0, candleBatch.length));
  }

  // Multi-pass retry for rate-limited or transiently failed symbols
  const maxRetryPasses = options.maxRetryPasses !== undefined ? options.maxRetryPasses : 2;
  let retryPass = 0;
  let totalRecovered = 0;

  while (retryPass < maxRetryPasses) {
    const retryable = defaultRateLimiter.getRetryableFailedQueue();
    if (!retryable || retryable.length === 0) break;

    retryPass++;
    const cooldownSec = 30 * retryPass;
    console.warn(
      `[EODSync] [${new Date().toISOString()}] ⚠️ Rate limit/network recovery: Found ${retryable.length} retryable failed symbols. Entering ${cooldownSec}s cooldown before Retry Pass ${retryPass}/${maxRetryPasses}...`
    );
    await new Promise((resolve) => setTimeout(resolve, cooldownSec * 1000));

    const retrySymbolSet = new Set(retryable.map((r) => r.identifier));
    const symbolsToRetry = symbols.filter((s) => {
      const ySym = resolveYahooSymbol(s.symbol, s.exchange);
      return retrySymbolSet.has(ySym) || retrySymbolSet.has(s.symbol);
    });

    defaultRateLimiter.clearFailedQueue();
    let recoveredInPass = 0;

    for (let i = 0; i < symbolsToRetry.length; i++) {
      const symObj = symbolsToRetry[i];
      const ySymbol = resolveYahooSymbol(symObj.symbol, symObj.exchange);

      try {
        const rawCandles = await defaultRateLimiter.executeWithRetry(async () => {
          return await yahooFinance.historical(ySymbol, {
            period1,
            period2,
            interval: "1d",
          });
        }, ySymbol);

        if (rawCandles && rawCandles.length > 0) {
          let matchedCandle = rawCandles.find(
            (c) => formatDateStr(c.date) === targetDateStr
          ) || rawCandles[rawCandles.length - 1];

          if (matchedCandle && !isPhantomOrUnopenedCandle(matchedCandle)) {
            candleBatch.push([
              symObj.symbol,
              formatDateStr(matchedCandle.date),
              Number(matchedCandle.open.toFixed(4)),
              Number(matchedCandle.high.toFixed(4)),
              Number(matchedCandle.low.toFixed(4)),
              Number(matchedCandle.close.toFixed(4)),
              matchedCandle.volume !== undefined && matchedCandle.volume !== null && !isNaN(Number(matchedCandle.volume))
                ? Number(matchedCandle.volume)
                : 0,
            ]);
            recoveredInPass++;
            totalRecovered++;
            syncedCount++;
            failedCount = Math.max(0, failedCount - 1);
          }
        }
      } catch (err) {
        // Still failed; logged in rateLimiter.failedQueue for potential next pass
      }

      if (candleBatch.length >= batchSize) {
        await bulkUpsertHistoricalCandles(candleBatch.splice(0, candleBatch.length));
      }
    }

    if (candleBatch.length > 0) {
      await bulkUpsertHistoricalCandles(candleBatch.splice(0, candleBatch.length));
    }

    console.log(
      `[EODSync] [${new Date().toISOString()}] Retry Pass ${retryPass} completed. Recovered ${recoveredInPass}/${symbolsToRetry.length} symbols.`
    );
  }

  const durationMs = Date.now() - startTime;
  const failedQueue = defaultRateLimiter.getFailedQueue();

  console.log(
    `[EODSync] [${new Date().toISOString()}] Finished Indian Market EOD sync in ${(durationMs / 1000).toFixed(1)}s. Total Synced: ${syncedCount} (Recovered: ${totalRecovered}), Failed: ${failedCount}, Skipped: ${skippedCount}.`
  );

  return {
    success: true,
    market: "INDIAN",
    targetDate: targetDateStr,
    totalSymbols: symbols.length,
    syncedCount,
    failedCount,
    skippedCount,
    recoveredCount: totalRecovered,
    retryPassesRun: retryPass,
    durationMs,
    failedSymbols: failedQueue.slice(0, 50),
  };
}

/**
 * Bulk Upsert into historical_candles
 */
async function bulkUpsertHistoricalCandles(records) {
  if (!records || records.length === 0) return;
  const query = `
    INSERT INTO historical_candles (symbol, date, open, high, low, close, volume)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      open = VALUES(open),
      high = VALUES(high),
      low = VALUES(low),
      close = VALUES(close),
      volume = VALUES(volume)
  `;
  await pool.query(query, [records]);
}

const SESSION_CLOSE_BUFFER_MS = 2 * 60 * 1000; // 2-minute safety buffer past session close

const nyDateTimeFormatter = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
  hourCycle: "h23",
});

export function getNewYorkParts(ms) {
  const parts = nyDateTimeFormatter.formatToParts(new Date(ms));
  const map = {};
  for (const p of parts) {
    if (p.type !== "literal") map[p.type] = parseInt(p.value, 10);
  }
  const dateStr = `${String(map.year).padStart(4, "0")}-${String(map.month).padStart(2, "0")}-${String(map.day).padStart(2, "0")}`;
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour,
    minute: map.minute,
    second: map.second,
    dateStr,
  };
}

function addDaysToYmd(ymdStr, deltaDays) {
  const [y, m, d] = ymdStr.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d + deltaDays)).toISOString().slice(0, 10);
}

/**
 * Converts a wall-clock time in America/New_York (handles EST/EDT transitions automatically)
 * to a UTC epoch timestamp in milliseconds.
 */
export function nyDateTimeToUtcMs(ymdStr, hour = 17, minute = 0, second = 0) {
  const [y, m, d] = ymdStr.split("-").map(Number);
  const targetWallMs = Date.UTC(y, m - 1, d, hour, minute, second);
  let utcMs = targetWallMs;

  // Two passes converge exact offset across DST boundary transitions
  for (let i = 0; i < 2; i++) {
    const ny = getNewYorkParts(utcMs);
    const actualWallMs = Date.UTC(ny.year, ny.month - 1, ny.day, ny.hour, ny.minute, ny.second);
    utcMs += targetWallMs - actualWallMs;
  }

  return utcMs;
}

/**
 * Evaluates a raw TradingView daily candle for Crypto (DELTAIN:*.P) or Metals (OANDA:XAUUSD/XAGUSD),
 * determining its canonical trading dateStr, session close UTC ms, and whether it should be persisted.
 */
export function evaluateGlobalCandle(candle, asset, nowMs = Date.now(), bufferMs = SESSION_CLOSE_BUFFER_MS) {
  if (!candle || !candle.time || candle.close === undefined || candle.close === null) {
    return { keep: false, reason: "invalid" };
  }

  const openMs = Number(candle.time) * 1000;
  if (isNaN(openMs)) {
    return { keep: false, reason: "invalid" };
  }
  const openIso = new Date(openMs).toISOString();
  const exchangeUpper = String(asset?.exchange || "").toUpperCase();

  if (exchangeUpper === "METALS") {
    // OANDA daily bars open at 17:00 America/New_York for the next trading day and close at 17:00 NY
    const nyOpen = getNewYorkParts(openMs);
    const dateStr = nyOpen.hour >= 12 ? addDaysToYmd(nyOpen.dateStr, 1) : nyOpen.dateStr;
    const sessionCloseMs = nyDateTimeToUtcMs(dateStr, 17, 0, 0);
    const closeIso = new Date(sessionCloseMs).toISOString();

    const [y, m, d] = dateStr.split("-").map(Number);
    const dow = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
    if (dow === 0 || dow === 6) {
      return { keep: false, reason: "weekend", dateStr, openIso, closeIso };
    }

    if (isMetalsMarketHoliday(dateStr).isHoliday) {
      return { keep: false, reason: "holiday", dateStr, openIso, closeIso };
    }

    if (sessionCloseMs + bufferMs > nowMs) {
      return { keep: false, reason: "unclosed", dateStr, openIso, closeIso };
    }

    return { keep: true, dateStr, openIso, closeIso };
  }

  // Crypto (DELTAIN:*.P) trades 24/7/365 on 00:00 UTC -> 00:00 UTC daily boundaries
  const dateStr = new Date(openMs).toISOString().slice(0, 10);
  const sessionCloseMs = openMs + 24 * 60 * 60 * 1000;
  const closeIso = new Date(sessionCloseMs).toISOString();

  if (sessionCloseMs + bufferMs > nowMs) {
    return { keep: false, reason: "unclosed", dateStr, openIso, closeIso };
  }

  return { keep: true, dateStr, openIso, closeIso };
}

/**
 * ============================================================================
 * 2. GLOBAL ASSETS EOD INGESTION (TRADINGVIEW CRYPTO & METALS)
 * ============================================================================
 * Fetches settled (completed) daily candles for DELTAIN Crypto & OANDA Metals.
 */
export async function syncGlobalEOD(options = {}) {
  const startTime = Date.now();
  const nowMs = options.nowMs ?? Date.now();
  const bufferMs = options.bufferMs ?? SESSION_CLOSE_BUFFER_MS;
  const fetchCandles = options.getCandlesFn || getCandles;
  const dryRun = Boolean(options.dryRun);

  console.log(
    `[EODSync] [${new Date(nowMs).toISOString()}] Starting Global Assets EOD sync (TradingView DELTAIN Crypto & OANDA Metals)...`
  );

  const assets = options.assets || GLOBAL_TARGET_ASSETS;
  const candleBatch = [];
  let syncedCount = 0;
  let failedCount = 0;

  for (const asset of assets) {
    try {
      console.log(`[EODSync] Fetching TradingView data for ${asset.symbol}...`);
      const rawCandles = await fetchCandles({
        symbol: asset.symbol,
        timeframe: "D",
        count: 20,
      });

      const fetchedCount = Array.isArray(rawCandles) ? rawCandles.length : 0;
      let keptCount = 0;
      let skippedUnclosed = 0;
      let skippedWeekend = 0;
      let skippedHoliday = 0;

      if (rawCandles && rawCandles.length > 0) {
        for (const c of rawCandles) {
          const check = evaluateGlobalCandle(c, asset, nowMs, bufferMs);
          if (!check.keep) {
            if (check.reason === "unclosed") {
              skippedUnclosed++;
              console.log(
                `[EODSync] ⏳ Skipped unclosed bar for ${asset.symbol}: date=${check.dateStr}, open=${check.openIso}, close=${check.closeIso}, now=${new Date(nowMs).toISOString()}`
              );
            } else if (check.reason === "weekend") {
              skippedWeekend++;
            } else if (check.reason === "holiday") {
              skippedHoliday++;
            }
            continue;
          }

          const open = Number(Number(c.open).toFixed(4));
          const high = Number(Number(c.high).toFixed(4));
          const low = Number(Number(c.low).toFixed(4));
          const close = Number(Number(c.close).toFixed(4));
          const adjClose = close;
          const volume = Number(c.volume ?? 0);

          candleBatch.push([
            asset.symbol,
            check.dateStr,
            open,
            high,
            low,
            close,
            adjClose,
            volume,
          ]);
          keptCount++;
        }
        syncedCount++;
        console.log(
          `[EODSync] ✓ ${asset.symbol}: fetched=${fetchedCount}, kept=${keptCount}, skippedUnclosed=${skippedUnclosed}, skippedWeekend=${skippedWeekend}, skippedHoliday=${skippedHoliday}`
        );
      }
    } catch (err) {
      failedCount++;
      console.error(
        `[EODSync] [${new Date().toISOString()}] Error fetching TradingView data for ${asset.symbol}:`,
        err.message
      );
    }

    // Small delay between symbol requests
    if (!options.skipDelay) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
  }

  // Bulk Upsert into global_assets
  if (candleBatch.length > 0 && !dryRun) {
    await bulkUpsertGlobalAssets(candleBatch);
  }

  const durationMs = Date.now() - startTime;
  console.log(
    `[EODSync] [${new Date().toISOString()}] Global Assets EOD sync completed. Synced: ${syncedCount}, Failed: ${failedCount}, Records: ${candleBatch.length}, Duration: ${durationMs}ms`
  );

  return {
    success: failedCount === 0,
    syncedCount,
    failedCount,
    recordsInserted: candleBatch.length,
    candleBatch,
    durationMs,
  };
}

/**
 * ============================================================================
 * 3. WEEKLY SPLIT & CORPORATE ACTION RECONCILIATION
 * ============================================================================
 * Pulls past 30 days of data to update adjusted historical prices for stock splits,
 * bonuses, and dividends.
 */
export async function reconcileHistoricalData(options = {}) {
  const startTime = Date.now();
  const days = options.days || 30;
  console.log(
    `[EODSync] [${new Date().toISOString()}] Starting Weekly Corporate Action & Split Reconciliation (Past ${days} days)...`
  );

  // 1. Fetch all symbols from symbols table
  let allSymbols = [];
  try {
    const [rows] = await pool.query(
      `SELECT symbol, exchange FROM symbols ORDER BY symbol ASC`
    );
    allSymbols = rows;
  } catch (dbErr) {
    console.error(`[EODSync] Error fetching symbols for reconciliation:`, dbErr.message);
    throw dbErr;
  }

  if (options.limit && !isNaN(Number(options.limit))) {
    allSymbols = allSymbols.slice(0, Number(options.limit));
  }

  console.log(
    `[EODSync] [${new Date().toISOString()}] Reconciling ${allSymbols.length} total symbols over past ${days} days...`
  );

  const period1 = new Date(Date.now() - (days + 2) * 86400000);
  const period2 = new Date();

  defaultRateLimiter.clearFailedQueue();
  let reconciledCount = 0;
  let failedCount = 0;
  const indianBatch = [];
  const globalBatch = [];
  const batchSize = 100;

  for (let i = 0; i < allSymbols.length; i++) {
    const item = allSymbols[i];
    const isGlobal = item.exchange === "CRYPTO" || item.exchange === "METALS" || item.symbol.startsWith("DELTAIN:") || item.symbol.startsWith("OANDA:");
    if (isGlobal) {
      // Global assets are updated via syncGlobalEOD using TradingView SDK
      continue;
    }
    const ySymbol = resolveYahooSymbol(item.symbol, item.exchange);

    try {
      const rawCandles = await defaultRateLimiter.executeWithRetry(async () => {
        return await yahooFinance.historical(ySymbol, {
          period1,
          period2,
          interval: "1d",
        });
      }, ySymbol);

      if (rawCandles && rawCandles.length > 0) {
        for (const c of rawCandles) {
          if (c && !isPhantomOrUnopenedCandle(c)) {
            if (isGlobal) {
              globalBatch.push([
                item.symbol,
                formatDateStr(c.date),
                Number(c.open.toFixed(4)),
                Number(c.high.toFixed(4)),
                Number(c.low.toFixed(4)),
                Number(c.close.toFixed(4)),
                c.adjClose !== undefined && c.adjClose !== null && !isNaN(Number(c.adjClose)) ? Number(c.adjClose.toFixed(4)) : Number(c.close.toFixed(4)),
                c.volume !== undefined && c.volume !== null && !isNaN(Number(c.volume)) ? Number(c.volume) : 0,
              ]);
            } else {
              indianBatch.push([
                item.symbol,
                formatDateStr(c.date),
                Number(c.open.toFixed(4)),
                Number(c.high.toFixed(4)),
                Number(c.low.toFixed(4)),
                Number(c.close.toFixed(4)),
                c.volume !== undefined && c.volume !== null && !isNaN(Number(c.volume)) ? Number(c.volume) : 0,
              ]);
            }
          }
        }
        reconciledCount++;
      }
    } catch (err) {
      failedCount++;
    }

    if (indianBatch.length >= batchSize) {
      await bulkUpsertHistoricalCandles(indianBatch.splice(0, indianBatch.length));
    }
    if (globalBatch.length >= batchSize) {
      await bulkUpsertGlobalAssets(globalBatch.splice(0, globalBatch.length));
    }

    if ((i + 1) % 100 === 0 || i === allSymbols.length - 1) {
      const elapsed = ((Date.now() - startTime) / 1000).toFixed(1);
      console.log(
        `[EODSync] [${new Date().toISOString()}] Reconciliation Progress: ${i + 1}/${allSymbols.length} (${reconciledCount} reconciled, ${failedCount} failed) in ${elapsed}s`
      );
    }
  }

  // Flush remaining Pass 1
  if (indianBatch.length > 0) await bulkUpsertHistoricalCandles(indianBatch.splice(0, indianBatch.length));
  if (globalBatch.length > 0) await bulkUpsertGlobalAssets(globalBatch.splice(0, globalBatch.length));

  // Multi-pass retry for reconciliation
  const maxRetryPasses = options.maxRetryPasses !== undefined ? options.maxRetryPasses : 2;
  let retryPass = 0;
  let totalRecovered = 0;

  while (retryPass < maxRetryPasses) {
    const retryable = defaultRateLimiter.getRetryableFailedQueue();
    if (!retryable || retryable.length === 0) break;

    retryPass++;
    const cooldownSec = 30 * retryPass;
    console.warn(
      `[EODSync] [${new Date().toISOString()}] ⚠️ Found ${retryable.length} failed reconciliation symbols. Waiting ${cooldownSec}s cooldown before Retry Pass ${retryPass}...`
    );
    await new Promise((resolve) => setTimeout(resolve, cooldownSec * 1000));

    const retrySet = new Set(retryable.map((r) => r.identifier));
    const symbolsToRetry = allSymbols.filter((s) => {
      const isGlobal = s.exchange === "CRYPTO" || s.exchange === "METALS";
      const ySym = isGlobal ? s.symbol : resolveYahooSymbol(s.symbol, s.exchange);
      return retrySet.has(ySym) || retrySet.has(s.symbol);
    });

    defaultRateLimiter.clearFailedQueue();
    let recoveredInPass = 0;

    for (let i = 0; i < symbolsToRetry.length; i++) {
      const item = symbolsToRetry[i];
      const isGlobal = item.exchange === "CRYPTO" || item.exchange === "METALS";
      const ySymbol = isGlobal ? item.symbol : resolveYahooSymbol(item.symbol, item.exchange);

      try {
        const rawCandles = await defaultRateLimiter.executeWithRetry(async () => {
          return await yahooFinance.historical(ySymbol, {
            period1,
            period2,
            interval: "1d",
          });
        }, ySymbol);

        if (rawCandles && rawCandles.length > 0) {
          for (const c of rawCandles) {
            if (c && !isPhantomOrUnopenedCandle(c)) {
              if (isGlobal) {
                globalBatch.push([
                  item.symbol,
                  formatDateStr(c.date),
                  Number(c.open.toFixed(4)),
                  Number(c.high.toFixed(4)),
                  Number(c.low.toFixed(4)),
                  Number(c.close.toFixed(4)),
                  c.adjClose !== undefined && c.adjClose !== null && !isNaN(Number(c.adjClose)) ? Number(c.adjClose.toFixed(4)) : Number(c.close.toFixed(4)),
                  c.volume !== undefined && c.volume !== null && !isNaN(Number(c.volume)) ? Number(c.volume) : 0,
                ]);
              } else {
                indianBatch.push([
                  item.symbol,
                  formatDateStr(c.date),
                  Number(c.open.toFixed(4)),
                  Number(c.high.toFixed(4)),
                  Number(c.low.toFixed(4)),
                  Number(c.close.toFixed(4)),
                  c.volume !== undefined && c.volume !== null && !isNaN(Number(c.volume)) ? Number(c.volume) : 0,
                ]);
              }
            }
          }
          recoveredInPass++;
          totalRecovered++;
          reconciledCount++;
          failedCount = Math.max(0, failedCount - 1);
        }
      } catch (err) {
        // Still failed
      }

      if (indianBatch.length >= batchSize) {
        await bulkUpsertHistoricalCandles(indianBatch.splice(0, indianBatch.length));
      }
      if (globalBatch.length >= batchSize) {
        await bulkUpsertGlobalAssets(globalBatch.splice(0, globalBatch.length));
      }
    }

    if (indianBatch.length > 0) await bulkUpsertHistoricalCandles(indianBatch.splice(0, indianBatch.length));
    if (globalBatch.length > 0) await bulkUpsertGlobalAssets(globalBatch.splice(0, globalBatch.length));

    console.log(
      `[EODSync] [${new Date().toISOString()}] Reconciliation Retry Pass ${retryPass} completed. Recovered ${recoveredInPass}/${symbolsToRetry.length} symbols.`
    );
  }

  const durationMs = Date.now() - startTime;
  console.log(
    `[EODSync] [${new Date().toISOString()}] Finished 30-day Reconciliation in ${(durationMs / 1000).toFixed(1)}s. Reconciled: ${reconciledCount} (Recovered: ${totalRecovered}), Failed: ${failedCount}.`
  );

  return {
    success: true,
    totalSymbols: allSymbols.length,
    reconciledCount,
    failedCount,
    recoveredCount: totalRecovered,
    retryPassesRun: retryPass,
    durationMs,
  };
}

async function bulkUpsertGlobalAssets(records) {
  if (!records || records.length === 0) return;
  const query = `
    INSERT INTO global_assets (symbol, date, open, high, low, close, adj_close, volume)
    VALUES ?
    ON DUPLICATE KEY UPDATE
      open = VALUES(open),
      high = VALUES(high),
      low = VALUES(low),
      close = VALUES(close),
      adj_close = VALUES(adj_close),
      volume = VALUES(volume)
  `;
  await pool.query(query, [records]);
}

