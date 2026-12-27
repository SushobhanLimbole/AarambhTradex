import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import YahooFinance from "yahoo-finance2";
import { getCandles } from "@mathieuc/tradingview/data";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const envPath = path.resolve(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

const { default: pool } = await import("../src/config/mysql.js");

const MISSING_CSV_PATH = path.resolve(__dirname, "../../missing.csv");

const yf = new YahooFinance({
  suppressNotices: ["ripHistorical", "yahooSurvey"],
  validation: { logErrors: false, logOptionsErrors: false },
});

function formatDate(d) {
  if (!d) return null;
  const dt = new Date(d);
  if (isNaN(dt.getTime())) return null;
  const y = dt.getUTCFullYear();
  const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const day = String(dt.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function parseCsvLine(line) {
  const result = [];
  let current = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      result.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  result.push(current.trim());
  return result;
}

function parseMissingCsv(csvPath) {
  if (!fs.existsSync(csvPath)) {
    throw new Error(`missing.csv not found at ${csvPath}`);
  }
  const content = fs.readFileSync(csvPath, "utf8");
  const lines = content
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const bySymbol = new Map();
  for (let i = 1; i < lines.length; i++) {
    const [stock, symbol, index] = parseCsvLine(lines[i]);
    if (!symbol) continue;
    const key = symbol.toUpperCase();
    if (!bySymbol.has(key)) {
      bySymbol.set(key, {
        sourceSymbol: symbol,
        companyName: stock || symbol,
        indices: new Set(index ? [index] : []),
      });
    } else if (index) {
      bySymbol.get(key).indices.add(index);
    }
  }

  return Array.from(bySymbol.values()).map((item) => ({
    ...item,
    indice: Array.from(item.indices).join(", "),
  }));
}

async function ensureMissingTable() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS \`missing\` (
      \`id\` INT NOT NULL AUTO_INCREMENT,
      \`symbol\` VARCHAR(50) NOT NULL,
      \`source_symbol\` VARCHAR(50) NOT NULL,
      \`company_name\` VARCHAR(255) DEFAULT NULL,
      \`indice\` VARCHAR(100) DEFAULT NULL,
      \`date\` DATE NOT NULL,
      \`open\` DECIMAL(15,4) DEFAULT NULL,
      \`high\` DECIMAL(15,4) DEFAULT NULL,
      \`low\` DECIMAL(15,4) DEFAULT NULL,
      \`close\` DECIMAL(15,4) DEFAULT NULL,
      \`adj_close\` DECIMAL(15,4) DEFAULT NULL,
      \`volume\` BIGINT DEFAULT NULL,
      \`exchange\` VARCHAR(20) NOT NULL DEFAULT 'NSE',
      \`target_table\` ENUM('historical_candles', 'global_assets') NOT NULL DEFAULT 'historical_candles',
      PRIMARY KEY (\`id\`),
      UNIQUE KEY \`uniq_missing_sym_date\` (\`symbol\`, \`date\`),
      INDEX \`idx_missing_sym\` (\`symbol\`),
      INDEX \`idx_missing_target\` (\`target_table\`)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
  `);
}

const MCX_TO_YAHOO = {
  "MCX:GOLD1!": ["GC=F"],
  "MCX:GOLDM1!": ["MGC=F", "GC=F"],
  "MCX:GOLDGUINEA1!": ["MGC=F", "GC=F"],
  "MCX:GOLDPETAL1!": ["MGC=F", "GC=F"],
  "MCX:SILVER1!": ["SI=F"],
  "MCX:SILVERM1!": ["SIL=F", "SI=F"],
  "MCX:SILVERMIC1!": ["SIL=F", "SI=F"],
  "MCX:COPPER1!": ["HG=F"],
  "MCX:ALUMINIUM1!": ["ALI=F"],
  "MCX:ALUMINI1!": ["ALI=F"],
  "MCX:ZINC1!": ["ZNC=F"],
  "MCX:ZINCMINI1!": ["ZNC=F"],
  "MCX:LEAD1!": ["PB=F", "LD=F"],
  "MCX:LEADMINI1!": ["PB=F", "LD=F"],
  "MCX:NICKEL1!": ["NI=F", "NIK=F"],
  "MCX:CRUDEOIL1!": ["CL=F"],
  "MCX:CRUDEOILM1!": ["QM=F", "CL=F"],
  "MCX:NATURALGAS1!": ["NG=F"],
  "MCX:NATGASMINI1!": ["QG=F", "NG=F"],
};

async function fetchYahooCandles(yfTicker) {
  const results = await yf.historical(yfTicker, {
    period1: "1970-01-01",
    period2: new Date(),
    interval: "1d",
  });
  return (results || [])
    .map((c) => ({
      date: formatDate(c.date),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      adjClose: c.adjClose ?? c.close,
      volume: c.volume ? Math.round(c.volume) : 0,
    }))
    .filter((r) => r.date && r.close !== null && !isNaN(r.close));
}

async function fetchSymbolHistory(item) {
  const rawSym = item.sourceSymbol.trim();
  const upper = rawSym.toUpperCase();

  // 1. MCX Commodity futures via yahoo-finance2 -> global_assets
  if (upper.startsWith("MCX:")) {
    const yahooCandidates = MCX_TO_YAHOO[upper] || [];
    for (const yfTicker of yahooCandidates) {
      try {
        const rows = await fetchYahooCandles(yfTicker);
        if (rows.length > 0) {
          return {
            dbSymbol: rawSym,
            exchange: "MCX",
            targetTable: "global_assets",
            rows,
            via: yfTicker,
          };
        }
      } catch {
        // Try next candidate
      }
    }
    throw new Error(`No yahoo-finance2 historical data found for ${rawSym} (tried ${yahooCandidates.join(", ") || "none"})`);
  }

  // 2. DELTAIN / OANDA global contracts -> global_assets
  if (upper.startsWith("DELTAIN:") || upper.startsWith("OANDA:")) {
    const credentials =
      process.env.TV_SESSION
        ? { session: process.env.TV_SESSION, signature: process.env.TV_SIGNATURE }
        : undefined;

    const candles = await getCandles({
      symbol: rawSym,
      timeframe: "D",
      count: 50000,
      ...(credentials ? { credentials } : {}),
    });

    const rows = (candles || [])
      .filter((c) => c && c.time && c.close !== undefined)
      .map((c) => ({
        date: new Date(c.time * 1000).toISOString().slice(0, 10),
        open: Number(c.open),
        high: Number(c.high),
        low: Number(c.low),
        close: Number(c.close),
        adjClose: Number(c.close),
        volume: Number(c.volume ?? 0),
      }));

    return {
      dbSymbol: rawSym,
      exchange: upper.startsWith("DELTAIN:") ? "CRYPTO" : "METALS",
      targetTable: "global_assets",
      rows,
    };
  }

  // 3. Index symbols (e.g. ^INDIAVIX) -> historical_candles
  if (upper.startsWith("^")) {
    const rows = await fetchYahooCandles(rawSym);
    return {
      dbSymbol: rawSym,
      exchange: "NSE",
      targetTable: "historical_candles",
      rows,
    };
  }

  // 3. Indian equity / REIT symbols -> try .NS then .BO -> historical_candles
  const candidates = [
    { ticker: `${rawSym}.NS`, exchange: "NSE" },
    { ticker: `${rawSym}.BO`, exchange: "BSE" },
  ];

  for (const cand of candidates) {
    try {
      const results = await yf.historical(cand.ticker, {
        period1: "1970-01-01",
        period2: new Date(),
        interval: "1d",
      });

      if (results && results.length > 0) {
        const rows = results
          .map((c) => ({
            date: formatDate(c.date),
            open: c.open,
            high: c.high,
            low: c.low,
            close: c.close,
            adjClose: c.adjClose ?? c.close,
            volume: c.volume ? Math.round(c.volume) : 0,
          }))
          .filter((r) => r.date && r.close !== null && !isNaN(r.close));

        return {
          dbSymbol: cand.ticker,
          exchange: cand.exchange,
          targetTable: "historical_candles",
          rows,
        };
      }
    } catch {
      // Try next exchange suffix
    }
  }

  throw new Error(`No historical data found for ${rawSym}`);
}

async function bulkInsertIntoMissing(item, fetched) {
  const { dbSymbol, exchange, targetTable, rows } = fetched;
  if (!rows || rows.length === 0) return 0;

  const CHUNK_SIZE = 500;
  let total = 0;

  for (let i = 0; i < rows.length; i += CHUNK_SIZE) {
    const chunk = rows.slice(i, i + CHUNK_SIZE);
    const values = chunk.map((r) => [
      dbSymbol,
      item.sourceSymbol,
      item.companyName,
      item.indice,
      r.date,
      r.open !== null && !isNaN(r.open) ? Number(Number(r.open).toFixed(4)) : null,
      r.high !== null && !isNaN(r.high) ? Number(Number(r.high).toFixed(4)) : null,
      r.low !== null && !isNaN(r.low) ? Number(Number(r.low).toFixed(4)) : null,
      r.close !== null && !isNaN(r.close) ? Number(Number(r.close).toFixed(4)) : null,
      r.adjClose !== null && !isNaN(r.adjClose) ? Number(Number(r.adjClose).toFixed(4)) : null,
      r.volume ?? 0,
      exchange,
      targetTable,
    ]);

    await pool.query(
      `INSERT INTO \`missing\`
        (symbol, source_symbol, company_name, indice, date, open, high, low, close, adj_close, volume, exchange, target_table)
       VALUES ?
       ON DUPLICATE KEY UPDATE
         company_name = VALUES(company_name),
         indice = VALUES(indice),
         open = VALUES(open),
         high = VALUES(high),
         low = VALUES(low),
         close = VALUES(close),
         adj_close = VALUES(adj_close),
         volume = VALUES(volume),
         exchange = VALUES(exchange),
         target_table = VALUES(target_table)`,
      [values]
    );
    total += chunk.length;
  }

  return total;
}

async function run() {
  await ensureMissingTable();
  const items = parseMissingCsv(MISSING_CSV_PATH);
  console.log(`Loaded ${items.length} unique symbol(s) from ${MISSING_CSV_PATH}`);

  let successCount = 0;
  let failCount = 0;
  let totalCandles = 0;
  const failures = [];

  for (const item of items) {
    try {
      const fetched = await fetchSymbolHistory(item);
      const count = await bulkInsertIntoMissing(item, fetched);
      successCount++;
      totalCandles += count;
      console.log(
        `✓ ${item.sourceSymbol} -> ${fetched.dbSymbol} (${fetched.targetTable}, ${fetched.exchange}): ${count} rows stored in \`missing\``
      );
    } catch (err) {
      failCount++;
      failures.push({ symbol: item.sourceSymbol, reason: err.message });
      console.warn(`✗ ${item.sourceSymbol}: ${err.message}`);
    }
  }

  console.log("\n=== FETCH INTO `missing` COMPLETE ===");
  console.log(`Succeeded: ${successCount} | Failed: ${failCount} | Total Rows Stored: ${totalCandles}`);
  if (failures.length > 0) {
    console.table(failures);
  }
  process.exit(0);
}

run().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
