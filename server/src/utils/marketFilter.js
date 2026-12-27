import pool from "../config/mysql.js";

export function normalizeIndiceFilter(indice) {
  const norm = indice ? String(indice).trim() : "ALL";
  if (norm.toUpperCase() === "TOP 500") return "Nifty 500";
  return norm;
}

/**
 * Get distinct symbols matching exchange and/or indice filters
 * Sourced directly from normalized relational tables: symbols, index_constituents, indices
 *
 * @param {Object} options - { exchange, indice }
 * @returns {Promise<Array<{ symbol: string, exchange: string }>>}
 */
export async function getFilteredSymbols({ exchange, indice } = {}) {
  const normExch = exchange ? String(exchange).trim().toUpperCase() : "ALL";
  const normInd = normalizeIndiceFilter(indice);

  let query = `
    SELECT 
      s.symbol, 
      s.company_name, 
      s.exchange, 
      GROUP_CONCAT(DISTINCT i.index_name ORDER BY i.index_name SEPARATOR ', ') as indice
    FROM symbols s
    LEFT JOIN index_constituents ic ON s.symbol = ic.symbol
    LEFT JOIN indices i ON ic.index_id = i.index_id
  `;
  const params = [];
  const conditions = [];

  const hasExchangeFilter = normExch !== "ALL" && normExch !== "ALL EXCHANGES" && normExch !== "";
  const hasIndiceFilter = normInd !== "ALL" && normInd !== "ALL INDICES" && normInd !== "";
  const isGlobalIndice = ["crypto", "metals", "commodity"].includes(normInd.toLowerCase());

  if (hasExchangeFilter && !(isGlobalIndice && (normExch === "NSE" || normExch === "BSE"))) {
    conditions.push("s.exchange = ?");
    params.push(normExch);
  }

  if (hasIndiceFilter) {
    conditions.push("LOWER(i.index_name) = LOWER(?)");
    params.push(normInd);
  }

  if (conditions.length > 0) {
    query += ` WHERE ${conditions.join(" AND ")}`;
  }

  query += " GROUP BY s.symbol, s.company_name, s.exchange ORDER BY s.symbol ASC";

  const [rows] = await pool.query(query, params);
  return rows;
}

/**
 * Determine the target candle table based on exchange or indice filter
 */
export function resolveMarketTable(exchange, indice) {
  const normExch = String(exchange || "").toUpperCase();
  const normInd = normalizeIndiceFilter(indice).toLowerCase();
  if (
    normExch === "CRYPTO" ||
    normExch === "METALS" ||
    normExch === "COMMODITY" ||
    normExch === "MCX" ||
    normInd === "crypto" ||
    normInd === "metals" ||
    normInd === "commodity"
  ) {
    return "global_assets";
  }
  return process.env.MYSQL_HISTORICAL_TABLE || process.env.MYSQL_STOCK_TABLE || "historical_candles";
}

/**
 * Resolve the latest meaningful trading date for a target table and symbol list.
 * Prevents isolated outlier symbols (e.g. a newly backfilled stock or weekend Crypto bar
 * sharing global_assets with Metals/MCX) from skewing the default report action date.
 */
export async function resolveLatestTradingDate(tableName, matchedSymbols = []) {
  const formatD = (d) =>
    !d ? null : typeof d === "string" ? d.slice(0, 10) : new Date(d).toISOString().slice(0, 10);

  if (!Array.isArray(matchedSymbols) || matchedSymbols.length === 0) {
    const [maxRes] = await pool.query(`SELECT MAX(\`date\`) as maxDate FROM \`${tableName}\``);
    return formatD(maxRes[0]?.maxDate);
  }

  const minRequired = matchedSymbols.length >= 5 ? Math.max(2, Math.floor(matchedSymbols.length * 0.25)) : 1;

  if (matchedSymbols.length <= 1500) {
    const [maxSymRow] = await pool.query(
      `SELECT MAX(\`date\`) as maxDate FROM \`${tableName}\` WHERE \`symbol\` IN (?)`,
      [matchedSymbols]
    );
    const maxDateStr = formatD(maxSymRow[0]?.maxDate);
    if (!maxDateStr) return null;
    if (minRequired <= 1) return maxDateStr;

    const [distRows] = await pool.query(
      `SELECT \`date\`, COUNT(DISTINCT \`symbol\`) AS cnt
       FROM \`${tableName}\`
       WHERE \`symbol\` IN (?) AND \`date\` >= DATE_SUB(?, INTERVAL 365 DAY) AND \`date\` <= ?
       GROUP BY \`date\`
       HAVING cnt >= ?
       ORDER BY \`date\` DESC
       LIMIT 1`,
      [matchedSymbols, maxDateStr, maxDateStr, minRequired]
    );
    if (distRows && distRows.length > 0) return formatD(distRows[0].date);
    return maxDateStr;
  } else {
    const [maxAllRow] = await pool.query(`SELECT MAX(\`date\`) as maxDate FROM \`${tableName}\``);
    const maxDateStr = formatD(maxAllRow[0]?.maxDate);
    if (!maxDateStr) return null;

    const [distRows] = await pool.query(
      `SELECT \`date\`, COUNT(*) AS cnt
       FROM \`${tableName}\`
       WHERE \`date\` >= DATE_SUB(?, INTERVAL 365 DAY) AND \`date\` <= ?
       GROUP BY \`date\`
       HAVING cnt >= ?
       ORDER BY \`date\` DESC
       LIMIT 1`,
      [maxDateStr, maxDateStr, minRequired]
    );
    if (distRows && distRows.length > 0) return formatD(distRows[0].date);
    return maxDateStr;
  }
}

export default {
  normalizeIndiceFilter,
  getFilteredSymbols,
  resolveMarketTable,
  resolveLatestTradingDate,
};
