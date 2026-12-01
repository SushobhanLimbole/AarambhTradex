import pool from "../config/mysql.js";
import { StockDataModel } from "../models/stockData.model.js";
import { getFilteredSymbols, resolveMarketTable } from "../utils/marketFilter.js";
import { calculateStrategyData } from "../services/strategyFormula.service.js";

/**
 * Controller for New Trend Report (Trend Scanner)
 * Computes:
 * - Current Trend (UP-TREND / DOWN-TREND) based on HLC HIGHER / LOWER
 * - Trend Date (When current trend was established)
 * - Monthly Pointer (Previous Month's Pointer Type, e.g., for Sep 2026 record, August 2026 pointer)
 * - YGR Comparison (Comparison of monthly timeframe Y, G, R levels against today's closing price)
 * - Area (GREEN / RED)
 * - Slot (HIGHER / LOWER)
 * - Power (HIGH / LOW)
 * - HTR / LTR (Higher Trend Reference / Lower Trend Reference)
 * - HTF Trend (Higher Timeframe Trend: UP-TREND / DOWN-TREND)
 * - HTF Trend Date
 * - HTF Area (GREEN / RED)
 */

const getNextHigherTimeframe = (tf) => {
  const norm = String(tf || "Daily").trim().toLowerCase();
  if (norm === "daily") return "Weekly";
  if (norm === "weekly") return "Monthly";
  if (norm === "monthly") return "Quarterly";
  if (norm === "quarterly") return "Half-Yearly";
  if (norm === "half-yearly" || norm === "halfyearly") return "Yearly";
  if (norm === "yearly") return "5-Yearly";
  if (norm === "5-yearly" || norm === "5yearly") return "5-Yearly";
  return "Weekly";
};

const getPointerTimeframe = (tf) => {
  const norm = String(tf || "Daily").trim().toLowerCase();
  if (norm === "daily") return "Monthly";
  if (norm === "weekly") return "Monthly";
  if (norm === "monthly") return "Yearly";
  if (norm === "quarterly") return "Half-Yearly";
  if (norm === "half-yearly" || norm === "halfyearly") return "Yearly";
  if (norm === "yearly") return "5-Yearly";
  if (norm === "5-yearly" || norm === "5yearly") return "5-Yearly";
  return "Monthly";
};

const getPeriodBucketLabel = (dateStr, tf) => {
  if (!dateStr) return "";
  const [yearStr, monthStr] = String(dateStr).slice(0, 10).split("-");
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10);
  switch (tf) {
    case "Monthly":
      return `${yearStr}-${String(month).padStart(2, "0")}`;
    case "Quarterly": {
      const q = Math.floor((month - 1) / 3) + 1;
      return `${yearStr} Q${q}`;
    }
    case "Half-Yearly":
      return `${yearStr} ${month <= 6 ? "H1" : "H2"}`;
    case "Yearly":
      return `${yearStr}`;
    case "5-Yearly": {
      const startFive = Math.floor(year / 5) * 5;
      return `${startFive}-${startFive + 4}`;
    }
    default:
      return String(dateStr).slice(0, 7);
  }
};

// In-memory cache for trend report responses (3 min TTL)
const trendCache = new Map();
const TREND_CACHE_TTL_MS = 3 * 60 * 1000;

const formatDateOutput = (dStr) => {
  if (!dStr) return "—";
  try {
    const d = new Date(dStr);
    if (isNaN(d.getTime())) return String(dStr);
    const day = String(d.getDate()).padStart(2, "0");
    const month = String(d.getMonth() + 1).padStart(2, "0");
    const year = d.getFullYear();
    return `${day}-${month}-${year}`;
  } catch {
    return String(dStr);
  }
};

/**
 * Map pointer scenario to corresponding Y, G, R trigger codes and levels:
 * - Table Top        -> Y1, G1, R1
 * - Table Tennis     -> Y2, G2, R2
 * - Rising Jack      -> Y3, G3, R3
 * - Falling Duck     -> Y5, Y2, R3
 * - Upward Rotation  -> Y1, R2, R5
 */
function getYgrTriggersForScenario(scenario, triggers) {
  const norm = String(scenario || "").trim().toUpperCase();
  const yList = triggers?.yellow || {};
  const gList = triggers?.green || {};
  const rList = triggers?.red || {};

  let t1 = { trigger: "Y1", triggerPrice: Number(yList.Y1) || 0, colorKey: "yellow" };
  let t2 = { trigger: "G1", triggerPrice: Number(gList.G1) || 0, colorKey: "green" };
  let t3 = { trigger: "R1", triggerPrice: Number(rList.R1) || 0, colorKey: "red" };

  if (norm === "TABLE TOP" || norm.includes("TABLE TOP")) {
    t1 = { trigger: "Y1", triggerPrice: Number(yList.Y1) || 0, colorKey: "yellow" };
    t2 = { trigger: "G1", triggerPrice: Number(gList.G1) || 0, colorKey: "green" };
    t3 = { trigger: "R1", triggerPrice: Number(rList.R1) || 0, colorKey: "red" };
  } else if (norm === "TABLE TENNIS") {
    t1 = { trigger: "Y2", triggerPrice: Number(yList.Y2) || 0, colorKey: "yellow" };
    t2 = { trigger: "G2", triggerPrice: Number(gList.G2) || 0, colorKey: "green" };
    t3 = { trigger: "R2", triggerPrice: Number(rList.R2) || 0, colorKey: "red" };
  } else if (norm === "RISING JACK" || norm === "BUYING POINTER") {
    t1 = { trigger: "Y3", triggerPrice: Number(yList.Y3) || 0, colorKey: "yellow" };
    t2 = { trigger: "G3", triggerPrice: Number(gList.G3) || 0, colorKey: "green" };
    t3 = { trigger: "R3", triggerPrice: Number(rList.R3) || 0, colorKey: "red" };
  } else if (norm === "FALLING DUCK" || norm === "SELLING POINTER") {
    t1 = { trigger: "Y5", triggerPrice: Number(yList.Y5 || yList.Y1) || 0, colorKey: "yellow" };
    t2 = { trigger: "Y2", triggerPrice: Number(yList.Y2 || yList.Y1) || 0, colorKey: "yellow" };
    t3 = { trigger: "R3", triggerPrice: Number(rList.R3 || rList.R1) || 0, colorKey: "red" };
  } else if (norm === "UPWARD ROTATION" || norm.includes("UPWARD") || norm.includes("BREAKOUT") || norm.includes("RISING - FALLING")) {
    t1 = { trigger: "Y1", triggerPrice: Number(yList.Y1) || 0, colorKey: "yellow" };
    t2 = { trigger: "R2", triggerPrice: Number(rList.R2 || rList.R1) || 0, colorKey: "red" };
    t3 = { trigger: "R5", triggerPrice: Number(rList.R5 || rList.R1) || 0, colorKey: "red" };
  } else {
    // Default fallback
    t1 = { trigger: "Y1", triggerPrice: Number(yList.Y1) || 0, colorKey: "yellow" };
    t2 = { trigger: "G1", triggerPrice: Number(gList.G1) || 0, colorKey: "green" };
    t3 = { trigger: "R1", triggerPrice: Number(rList.R1) || 0, colorKey: "red" };
  }

  return [t1, t2, t3];
}

/**
 * Evaluates HLC trend sequence on an array of ascending candles
 */
function evaluateTrendSequence(candles) {
  if (!candles || candles.length === 0) {
    return {
      trend: "—",
      trendDate: "—",
      rawTrendDate: null,
      area: "",
      slot: "",
      power: "",
      htr: null,
      ltr: null,
      lastCandle: null,
      prevCandle: null,
    };
  }

  let currentTrend = "UP-TREND"; // default initial
  let trendDate = candles[0].date;
  let htrLevel = null;
  let ltrLevel = null;

  for (let i = 1; i < candles.length; i++) {
    const curr = candles[i];
    const prev = candles[i - 1];

    const cHigh = Number(curr.high) || 0;
    const cLow = Number(curr.low) || 0;
    const cClose = Number(curr.close) || 0;

    const pHigh = Number(prev.high) || 0;
    const pLow = Number(prev.low) || 0;
    const pClose = Number(prev.close) || 0;

    // HLC HIGHER: High > Prev High && Low > Prev Low && Close > Prev Close && Close > Prev High
    const isHlcHigher = cHigh > pHigh && cLow > pLow && cClose > pClose && cClose > pHigh;

    // HLC LOWER: High < Prev High && Low < Prev Low && Close < Prev Close && Close < Prev Low
    const isHlcLower = cHigh < pHigh && cLow < pLow && cClose < pClose && cClose < pLow;

    if (isHlcHigher) {
      if (currentTrend !== "UP-TREND") {
        currentTrend = "UP-TREND";
        trendDate = curr.date;
      }
      htrLevel = cHigh;
    } else if (isHlcLower) {
      if (currentTrend !== "DOWN-TREND") {
        currentTrend = "DOWN-TREND";
        trendDate = curr.date;
      }
      ltrLevel = cLow;
    } else {
      if (cHigh > (htrLevel || 0)) htrLevel = cHigh;
      if (ltrLevel === null || (cLow > 0 && cLow < ltrLevel)) ltrLevel = cLow;
    }
  }

  const lastCandle = candles[candles.length - 1];
  const prevCandle = candles.length > 1 ? candles[candles.length - 2] : null;

  let area = "";
  let slot = "";
  let power = "";

  if (lastCandle && prevCandle) {
    const lClose = Number(lastCandle.close) || 0;
    const lHigh = Number(lastCandle.high) || 0;
    const lLow = Number(lastCandle.low) || 0;

    const pClose = Number(prevCandle.close) || 0;
    const pHigh = Number(prevCandle.high) || 0;
    const pLow = Number(prevCandle.low) || 0;
    const pAvg = (pHigh + pLow + pClose) / 3;

    // Area: GREEN if Close > Prev Close & Close > Prev Avg | RED if Close < Prev Close & Close < Prev Avg
    if (lClose > pClose && lClose > pAvg) {
      area = "GREEN";
    } else if (lClose < pClose && lClose < pAvg) {
      area = "RED";
    }

    // Slot: HIGHER if Low > Prev Avg | LOWER if High < Prev Avg
    if (lLow > pAvg) {
      slot = "HIGHER";
    } else if (lHigh < pAvg) {
      slot = "LOWER";
    }

    // Power: Range expansion > 14.6% or strong upper/lower close
    const range = Math.max(0, lHigh - lLow);
    const prevRange = Math.max(0, pHigh - pLow);
    if (range > prevRange * 1.146 || lClose > pHigh) {
      power = "HIGH";
    } else if (lClose < pLow || (range > prevRange && area === "RED")) {
      power = "LOW";
    }
  }

  return {
    trend: currentTrend,
    trendDate: formatDateOutput(trendDate),
    rawTrendDate: trendDate,
    area,
    slot,
    power,
    htr: htrLevel,
    ltr: ltrLevel,
    lastCandle,
    prevCandle,
  };
}

/**
 * Format HTR / LTR string like "HTR- 2861.72" or "LTR- 273.32" or "HTR- 1916.1 LTR- 1899.5"
 */
function formatHtrLtr(htr, ltr, trend) {
  if (htr && ltr) {
    return `HTR- ${Number(htr).toFixed(2)} LTR- ${Number(ltr).toFixed(2)}`;
  }
  if (htr && (trend === "UP-TREND" || !ltr)) {
    return `HTR- ${Number(htr).toFixed(2)}`;
  }
  if (ltr) {
    return `LTR- ${Number(ltr).toFixed(2)}`;
  }
  return "—";
}

/**
 * GET /api/trend-report
 * Run the New Trend Scanner across stocks
 */
export const getNewTrendReport = async (req, res, next) => {
  try {
    const {
      exchange = "NSE",
      indice = "ALL",
      timeframe = "Daily",
      actionDate,
      mode = "set1", // 'set1' (All / RUN) or 'set2' (Advanced / ADV)
      limit = "all",
    } = req.query;

    const tableName = resolveMarketTable(exchange, indice);

    // 1. Resolve date ceiling
    let targetDate = actionDate;
    if (!targetDate) {
      const [maxRes] = await pool.query(`SELECT MAX(\`date\`) as maxDate FROM \`${tableName}\``);
      targetDate = maxRes[0]?.maxDate;
    }
    const targetDateStr = targetDate ? (typeof targetDate === "string" ? targetDate.slice(0, 10) : new Date(targetDate).toISOString().slice(0, 10)) : null;

    // Check response cache
    const cacheKey = `${exchange}_${indice}_${timeframe}_${targetDateStr || "latest"}_${mode}_${limit}`;
    const cached = trendCache.get(cacheKey);
    if (cached && Date.now() - cached.timestamp < TREND_CACHE_TTL_MS) {
      return res.status(200).json(cached.payload);
    }

    // 2. Fetch distinct symbols matching exchange & index
    const symbolRows = await getFilteredSymbols({ exchange, indice });

    if (!symbolRows || symbolRows.length === 0) {
      return res.status(200).json({
        success: true,
        count: 0,
        actionDate: targetDateStr,
        timeframe,
        pointerTimeframe: getPointerTimeframe(timeframe),
        data: [],
      });
    }

    const matchedSymbols = symbolRows.map((r) => r.symbol);
    const matchedSymbolsSet = new Set(matchedSymbols);
    const symbolExchangeMap = new Map();
    symbolRows.forEach((r) => {
      symbolExchangeMap.set(r.symbol, r.exchange || exchange || "NSE");
    });

    // 3. Query historical records for matched symbols with timeframe-appropriate lookback
    const tfNorm = String(timeframe || "Daily").trim().toLowerCase();
    let intervalSql = "INTERVAL 400 DAY";
    if (tfNorm === "weekly") intervalSql = "INTERVAL 2 YEAR";
    else if (tfNorm === "monthly") intervalSql = "INTERVAL 6 YEAR";
    else if (tfNorm === "quarterly") intervalSql = "INTERVAL 6 YEAR";
    else if (tfNorm === "half-yearly" || tfNorm === "halfyearly") intervalSql = "INTERVAL 10 YEAR";
    else if (tfNorm === "yearly") intervalSql = "INTERVAL 25 YEAR";
    else if (tfNorm === "5-yearly" || tfNorm === "5yearly") intervalSql = "INTERVAL 35 YEAR";

    const isFilteredSubset = matchedSymbols.length < 1500;
    const queryParams = [];
    const whereParts = [];

    if (isFilteredSubset) {
      whereParts.push(`\`symbol\` IN (${matchedSymbols.map(() => "?").join(",")})`);
      queryParams.push(...matchedSymbols);
    }

    if (targetDateStr) {
      whereParts.push(`\`date\` >= DATE_SUB(?, ${intervalSql}) AND \`date\` <= ?`);
      queryParams.push(targetDateStr, targetDateStr);
    }

    const candlesQuery = `
      SELECT \`id\`, \`symbol\`, \`date\`, \`open\`, \`high\`, \`low\`, \`close\`, \`volume\`
      FROM \`${tableName}\`
      ${whereParts.length > 0 ? `WHERE ${whereParts.join(" AND ")}` : ""}
      ORDER BY \`symbol\` ASC, \`date\` ASC
    `;

    const [allCandleRows] = await pool.query(candlesQuery, queryParams);

    // Group rows by symbol
    const candlesBySymbol = new Map();
    for (const row of allCandleRows) {
      if (!matchedSymbolsSet.has(row.symbol)) continue;
      if (!candlesBySymbol.has(row.symbol)) {
        candlesBySymbol.set(row.symbol, []);
      }
      candlesBySymbol.get(row.symbol).push(row);
    }

    const htfTimeframe = getNextHigherTimeframe(timeframe);
    const pointerTf = getPointerTimeframe(timeframe);
    const results = [];

    for (const sym of matchedSymbols) {
      const symDaily = candlesBySymbol.get(sym);
      if (!symDaily || symDaily.length < 2) continue;

      const lastDaily = symDaily[symDaily.length - 1];
      const lastDailyClose = Number(lastDaily.close) || 0;
      const lastDateStr = typeof lastDaily.date === "string" ? lastDaily.date.slice(0, 10) : new Date(lastDaily.date).toISOString().slice(0, 10);

      // Resample for Current Timeframe
      let currCandles = symDaily;
      if (String(timeframe).toLowerCase() !== "daily") {
        currCandles = StockDataModel.resampleCandles(symDaily, timeframe);
      }

      // Resample for Higher Timeframe (HTF)
      const htfCandles = StockDataModel.resampleCandles(symDaily, htfTimeframe);

      if (currCandles.length < 2) continue;

      // Evaluate Current Timeframe Trend Sequence
      const currEval = evaluateTrendSequence(currCandles);

      // Evaluate Higher Timeframe (HTF) Trend Sequence
      const htfEval = evaluateTrendSequence(htfCandles);

      const htrLtrStr = formatHtrLtr(currEval.htr, currEval.ltr, currEval.trend);

      // Filter for ADV / SET #2 mode if requested
      if (mode === "set2" && currEval.trend !== htfEval.trend && !currEval.power) {
        continue;
      }

      // -------------------------------------------------------------
      // Calculate Pointer & YGR Comparison for Previous Completed Period of pointerTf:
      // Daily -> Monthly, Weekly -> Monthly, Monthly -> Yearly,
      // Quarterly -> Half-Yearly, Half-Yearly -> Yearly, Yearly -> 5-Yearly
      // -------------------------------------------------------------
      const pointerCandles = StockDataModel.resampleCandles(symDaily, pointerTf);
      let prevPointerCandle = null;
      if (pointerCandles && pointerCandles.length > 0) {
        const lastBucket = pointerCandles[pointerCandles.length - 1].period;
        const currentBucket = getPeriodBucketLabel(lastDateStr, pointerTf);
        if (lastBucket === currentBucket && pointerCandles.length >= 2) {
          prevPointerCandle = pointerCandles[pointerCandles.length - 2];
        } else if (lastBucket !== currentBucket) {
          prevPointerCandle = pointerCandles[pointerCandles.length - 1];
        } else {
          prevPointerCandle = pointerCandles[0];
        }
      }

      let pointer = "—";
      let pointerDate = "—";
      let ygr = [];

      if (prevPointerCandle) {
        const pointerStrategyData = calculateStrategyData(prevPointerCandle);
        const scenario = pointerStrategyData.conditions?.scenario;
        if (scenario && scenario !== "FALSE") {
          pointer = scenario;
        }
        pointerDate = formatDateOutput(prevPointerCandle.date || prevPointerCandle.endDate);

        // Calculate YGR comparison: Compare today's CMP close against previous period's YGR triggers
        const ygrTriggers = getYgrTriggersForScenario(pointer, pointerStrategyData.triggers);
        ygr = ygrTriggers.map((t) => {
          const triggerPrice = Number(t.triggerPrice) || 0;
          const diffPct = triggerPrice > 0
            ? Number((((lastDailyClose - triggerPrice) / triggerPrice) * 100).toFixed(2))
            : 0;
          return {
            trigger: t.trigger,
            triggerPrice,
            diffPct,
            colorKey: t.colorKey,
          };
        });
      }

      results.push({
        symbol: sym,
        exchange: symbolExchangeMap.get(sym) || exchange || "NSE",
        currTrend: currEval.trend,
        trendDate: currEval.trendDate,
        rawTrendDate: currEval.rawTrendDate,
        pointer,
        pointerDate,
        rawPointerDate: prevPointerCandle ? (prevPointerCandle.date || prevPointerCandle.endDate) : null,
        pointerTimeframe: pointerTf,
        monthlyPointer: pointer,
        monthlyPointerDate: pointerDate,
        ygr,
        area: currEval.area,
        slot: currEval.slot,
        power: currEval.power,
        htrLtr: htrLtrStr,
        htfTrend: htfEval.trend,
        htfTrendDate: htfEval.trendDate,
        rawHtfTrendDate: htfEval.rawTrendDate,
        htfArea: htfEval.area,
        price: lastDailyClose,
      });
    }

    // Default Sorting: Filter stocks by date, ordering newest first
    results.sort((a, b) => {
      const timeA = a.rawTrendDate ? new Date(a.rawTrendDate).getTime() : 0;
      const timeB = b.rawTrendDate ? new Date(b.rawTrendDate).getTime() : 0;
      if (timeB !== timeA) {
        return timeB - timeA; // Newest first
      }
      return a.symbol.localeCompare(b.symbol);
    });

    const payload = {
      success: true,
      count: results.length,
      actionDate: formatDateOutput(targetDateStr),
      rawActionDate: targetDateStr,
      timeframe,
      higherTimeframe: htfTimeframe,
      pointerTimeframe: pointerTf,
      mode,
      data: results,
    };

    trendCache.set(cacheKey, { payload, timestamp: Date.now() });
    if (trendCache.size > 50) {
      const oldestKey = trendCache.keys().next().value;
      trendCache.delete(oldestKey);
    }

    return res.status(200).json(payload);
  } catch (error) {
    next(error);
  }
};
