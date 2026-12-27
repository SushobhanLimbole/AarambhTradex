/**
 * Unified Index List matching the MySQL `indices` table 1-to-1
 * (including F&O, Commodity, Nifty Financial Services, India VIX, Nifty Midcap).
 *
 * Used across Home Page, Stock Analytics, Screener, NewTrendReportPage, and all other Reports.
 */
export const UNIFIED_PRESET_INDICES = [
  { value: "Commodity", label: "COMMODITY (16 stocks)", count: 16 },
  { value: "Crypto", label: "CRYPTO (7 stocks)", count: 7 },
  { value: "F&O", label: "F&O (218 stocks)", count: 218 },
  { value: "India VIX", label: "INDIA VIX (1 stocks)", count: 1 },
  { value: "Metals", label: "METALS (2 stocks)", count: 2 },
  { value: "Nifty 50", label: "NIFTY 50 (51 stocks)", count: 51 },
  { value: "Nifty 500", label: "NIFTY 500 (499 stocks)", count: 499 },
  { value: "Nifty Auto", label: "NIFTY AUTO (16 stocks)", count: 16 },
  { value: "Nifty Bank", label: "NIFTY BANK (15 stocks)", count: 15 },
  { value: "Nifty Consumer Durables", label: "NIFTY CONSUMER DURABLES (13 stocks)", count: 13 },
  { value: "Nifty Energy", label: "NIFTY ENERGY (40 stocks)", count: 40 },
  { value: "Nifty Financial Services", label: "NIFTY FINANCIAL SERVICES (20 stocks)", count: 20 },
  { value: "Nifty FMCG", label: "NIFTY FMCG (15 stocks)", count: 15 },
  { value: "Nifty Healthcare", label: "NIFTY HEALTHCARE (20 stocks)", count: 20 },
  { value: "Nifty India FPI 150", label: "NIFTY INDIA FPI 150 (150 stocks)", count: 150 },
  { value: "Nifty IT", label: "NIFTY IT (11 stocks)", count: 11 },
  { value: "Nifty Media", label: "NIFTY MEDIA (10 stocks)", count: 10 },
  { value: "Nifty Metal", label: "NIFTY METAL (15 stocks)", count: 15 },
  { value: "Nifty Midcap", label: "NIFTY MIDCAP (150 stocks)", count: 150 },
  { value: "Nifty Midcap 50", label: "NIFTY MIDCAP 50 (51 stocks)", count: 51 },
  { value: "Nifty Midcap Select", label: "NIFTY MIDCAP SELECT (25 stocks)", count: 25 },
  { value: "Nifty Next 50", label: "NIFTY NEXT 50 (51 stocks)", count: 51 },
  { value: "Nifty Oil & Gas", label: "NIFTY OIL & GAS (15 stocks)", count: 15 },
  { value: "Nifty Pharma", label: "NIFTY PHARMA (21 stocks)", count: 21 },
  { value: "Nifty Private Bank", label: "NIFTY PRIVATE BANK (10 stocks)", count: 10 },
  { value: "Nifty PSU Bank", label: "NIFTY PSU BANK (12 stocks)", count: 12 },
  { value: "Nifty Realty", label: "NIFTY REALTY (10 stocks)", count: 10 },
  { value: "Other", label: "OTHER (3755 stocks)", count: 3755 },
];

const EXCLUDED_INDEX_KEYS = new Set([
  "DOLLAR",
  "COMMODITY-IND",
  "NIFTY FINANCE SERVICE",
  "NIFTY FINANCE SERVICES",
  "NIFTY INDIA VIX",
  "NIFTY CONSUMER DURABLE",
  "NIFTY REAL ESTATE",
  "NSE-INDICES",
  "TOP 500",
]);

const normalizeKey = (name) =>
  String(name || "")
    .toUpperCase()
    .replace(/\s+/g, " ")
    .trim();

/**
 * Merges live DB index metadata (List A) with the unified preset union (C = A ∪ B)
 * so every page renders the exact same complete set of indices with live counts.
 */
export function buildUnifiedIndexOptions(
  metaData = null,
  { includeAll = false, allValue = "ALL", allLabel = "ALL (All Stocks)" } = {}
) {
  const liveMap = new Map();

  const rawWithCounts = Array.isArray(metaData?.indicesWithCounts)
    ? metaData.indicesWithCounts
    : Array.isArray(metaData)
    ? metaData
    : [];

  rawWithCounts.forEach((item) => {
    if (!item) return;
    const rawName = typeof item === "string" ? item : item.name;
    const key = normalizeKey(rawName);
    if (!key || key === "ALL" || EXCLUDED_INDEX_KEYS.has(key)) return;
    const count = typeof item === "object" && item.count !== undefined ? Number(item.count) : undefined;
    liveMap.set(key, {
      name: rawName,
      count,
      label:
        count !== undefined
          ? `${String(rawName).toUpperCase()} (${count} stocks)`
          : String(rawName).toUpperCase(),
    });
  });

  if (Array.isArray(metaData?.indices)) {
    metaData.indices.forEach((idxName) => {
      const key = normalizeKey(idxName);
      if (!key || key === "ALL" || EXCLUDED_INDEX_KEYS.has(key) || liveMap.has(key)) return;
      liveMap.set(key, {
        name: idxName,
        count: undefined,
        label: String(idxName).toUpperCase(),
      });
    });
  }

  const seenKeys = new Set();
  const merged = [];

  UNIFIED_PRESET_INDICES.forEach((preset) => {
    const key = normalizeKey(preset.value);
    if (!key || seenKeys.has(key)) return;
    seenKeys.add(key);

    if (liveMap.has(key)) {
      const live = liveMap.get(key);
      merged.push({
        value: live.name,
        label: live.label,
        count: live.count ?? preset.count,
      });
    } else {
      merged.push({ ...preset });
    }
  });

  liveMap.forEach((live, key) => {
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    merged.push({
      value: live.name,
      label: live.label,
      count: live.count ?? 0,
    });
  });

  merged.sort((a, b) => a.value.localeCompare(b.value, undefined, { sensitivity: "base" }));

  if (includeAll) {
    return [{ value: allValue, label: allLabel }, ...merged];
  }
  return merged;
}

const GLOBAL_INDEX_EXCHANGE_MAP = {
  crypto: "CRYPTO",
  metals: "METALS",
  commodity: "MCX",
};

/**
 * Keeps Exchange aligned when selecting a global/commodity index (Crypto, Metals, Commodity)
 * or switching back to an Indian equity index from CRYPTO/METALS/MCX.
 */
export function resolveExchangeForIndex(indexName, currentExchange = "ALL", availableExchanges = []) {
  const normIdx = String(indexName || "").trim().toLowerCase();
  const normEx = String(currentExchange || "").trim().toUpperCase();
  const targetEx = GLOBAL_INDEX_EXCHANGE_MAP[normIdx];

  if (targetEx) {
    const hasTarget = Array.isArray(availableExchanges) && availableExchanges.some((ex) => String(ex).toUpperCase() === targetEx);
    return hasTarget ? targetEx : "ALL";
  }

  if (normIdx && normIdx !== "all" && normIdx !== "all indices") {
    if (normEx === "CRYPTO" || normEx === "METALS" || normEx === "MCX" || normEx === "COMMODITY") {
      return "ALL";
    }
  }

  return currentExchange;
}

/**
 * Clears an incompatible global/commodity Index when switching Exchange to NSE/BSE (or mismatching global exchange).
 */
export function resolveIndexForExchange(newExchange, currentIndex = "ALL") {
  const normEx = String(newExchange || "").trim().toUpperCase();
  const normIdx = String(currentIndex || "").trim().toLowerCase();

  if (normEx === "NSE" || normEx === "BSE") {
    if (normIdx in GLOBAL_INDEX_EXCHANGE_MAP) {
      return "ALL";
    }
  } else if (normEx === "CRYPTO" || normEx === "METALS" || normEx === "MCX") {
    const expectedIdx = Object.entries(GLOBAL_INDEX_EXCHANGE_MAP).find(([, ex]) => ex === normEx)?.[0];
    if (normIdx && normIdx !== "all" && normIdx !== "all indices" && normIdx !== expectedIdx) {
      return "ALL";
    }
  }

  return currentIndex;
}
