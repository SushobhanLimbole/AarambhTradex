/**
 * Normalize any timeframe string (e.g. "DAILY", "monthly", "5-YEARLY")
 * to the canonical Title-Case format used by StockAnalytics and backend APIs.
 */
export function normalizeTimeframe(tf) {
  if (!tf) return "Daily";
  const str = String(tf).trim().toLowerCase().replace(/\s+/g, "-");
  if (str === "daily") return "Daily";
  if (str === "weekly") return "Weekly";
  if (str === "monthly") return "Monthly";
  if (str === "quarterly") return "Quarterly";
  if (str === "half-yearly" || str === "halfyearly") return "Half-Yearly";
  if (str === "yearly") return "Yearly";
  if (str === "5-yearly" || str === "5yearly") return "5-Yearly";
  return String(tf).trim();
}

/**
 * Parse a date string in YYYY-MM-DD, DD-MM-YYYY, or standard JS Date format
 * into a local midnight Date object, or null if invalid.
 */
export function parseFlexibleDate(dStr) {
  if (!dStr) return null;
  const s = String(dStr).trim();
  const isoMatch = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) {
    const y = parseInt(isoMatch[1], 10);
    const m = parseInt(isoMatch[2], 10) - 1;
    const d = parseInt(isoMatch[3], 10);
    return new Date(y, m, d);
  }
  const dmyMatch = s.match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (dmyMatch) {
    const d = parseInt(dmyMatch[1], 10);
    const m = parseInt(dmyMatch[2], 10) - 1;
    const y = parseInt(dmyMatch[3], 10);
    return new Date(y, m, d);
  }
  const parsed = new Date(s);
  return isNaN(parsed.getTime()) ? null : parsed;
}

export function formatYMD(d) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/**
 * Navigation utility to open Stock Analytics in a new tab with proper filters and date highlighting.
 */
export function openStockAnalyticsInNewTab({
  symbol,
  exchange = "NSE",
  indice = "ALL",
  timeframe = "Daily",
  date,
  highlightDate,
  fromDate,
  toDate,
}) {
  if (!symbol) return;
  const rawTargetDate = highlightDate || date;
  const normalizedTf = normalizeTimeframe(timeframe || "Daily");

  const today = new Date();
  const parsedTarget = parseFlexibleDate(rawTargetDate);
  const normalizedHighlight = parsedTarget ? formatYMD(parsedTarget) : rawTargetDate;

  const endD = parsedTarget && parsedTarget > today ? new Date(parsedTarget) : new Date(today);
  // Anchor lookback at the earlier of today and targetDate so historical target dates are always included
  const anchorD = parsedTarget && parsedTarget < today ? new Date(parsedTarget) : new Date(endD);

  const startD = new Date(anchorD);
  switch (normalizedTf) {
    case "Weekly":
      startD.setMonth(startD.getMonth() - 18);
      startD.setDate(1);
      break;
    case "Monthly":
      startD.setFullYear(startD.getFullYear() - 3);
      startD.setDate(1);
      break;
    case "Quarterly":
      startD.setFullYear(startD.getFullYear() - 5);
      startD.setMonth(0, 1);
      break;
    case "Half-Yearly":
      startD.setFullYear(startD.getFullYear() - 8);
      startD.setMonth(0, 1);
      break;
    case "Yearly":
      startD.setFullYear(startD.getFullYear() - 15);
      startD.setMonth(0, 1);
      break;
    case "5-Yearly": {
      const startFiveYear = Math.floor((anchorD.getFullYear() - 25) / 5) * 5;
      startD.setFullYear(startFiveYear, 0, 1);
      break;
    }
    default:
      startD.setMonth(startD.getMonth() - 6);
      break;
  }

  const effectiveFrom = fromDate || formatYMD(startD);
  const effectiveTo = toDate || formatYMD(endD);

  const params = new URLSearchParams();
  params.set("tab", "reports");
  params.set("symbol", symbol);
  params.set("exchange", exchange || "ALL");
  params.set("indice", indice || "ALL");
  params.set("timeframe", normalizedTf);
  params.set("fromDate", effectiveFrom);
  params.set("toDate", effectiveTo);
  if (normalizedHighlight) {
    params.set("highlightDate", normalizedHighlight);
  }

  const url = `${window.location.origin}${window.location.pathname}?${params.toString()}#reports`;
  window.open(url, "_blank");
}
