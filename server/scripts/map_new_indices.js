import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import ExcelJS from "exceljs";
import dotenv from "dotenv";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Load server/.env before importing mysql pool
const envPath = path.resolve(__dirname, "../.env");
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
} else {
  dotenv.config();
}

const { default: pool } = await import("../src/config/mysql.js");
const { GLOBAL_TARGET_ASSETS } = await import("../src/services/eodSync.service.js");

const EXCEL_PATH = path.resolve(__dirname, "../../new_indices.xlsx");
const MISSING_CSV_PATH = path.resolve(__dirname, "../../missing.csv");

const SHEET_TO_INDEX = {
  "FNO STOCKS": "F&O",
  COMODITY: "Commodity",
  "NIFTY FINANCE SERVICES": "Nifty Financial Services",
  "INDIA VIX": "India VIX",
  "MIDCAPS 150": "Nifty Midcap",
};

const SYMBOL_COMPANY_NAMES = {
  "MCX:GOLD1!": "Gold Futures (MCX)",
  "MCX:GOLDM1!": "Gold Mini Futures (MCX)",
  "MCX:GOLDGUINEA1!": "Gold Guinea Futures (MCX)",
  "MCX:GOLDPETAL1!": "Gold Petal Futures (MCX)",
  "MCX:SILVER1!": "Silver Futures (MCX)",
  "MCX:SILVERM1!": "Silver Mini Futures (MCX)",
  "MCX:SILVERMIC1!": "Silver Micro Futures (MCX)",
  "MCX:COPPER1!": "Copper Futures (MCX)",
  "MCX:ALUMINIUM1!": "Aluminium Futures (MCX)",
  "MCX:ALUMINI1!": "Aluminium Mini Futures (MCX)",
  "MCX:ZINC1!": "Zinc Futures (MCX)",
  "MCX:ZINCMINI1!": "Zinc Mini Futures (MCX)",
  "MCX:LEAD1!": "Lead Futures (MCX)",
  "MCX:LEADMINI1!": "Lead Mini Futures (MCX)",
  "MCX:NICKEL1!": "Nickel Futures (MCX)",
  "MCX:CRUDEOIL1!": "Crude Oil Futures (MCX)",
  "MCX:CRUDEOILM1!": "Crude Oil Mini Futures (MCX)",
  "MCX:NATURALGAS1!": "Natural Gas Futures (MCX)",
  "MCX:NATGASMINI1!": "Natural Gas Mini Futures (MCX)",
  "^INDIAVIX": "India VIX",
  "EMBASSY": "Embassy Office Parks REIT",
  "EMBASSY.NS": "Embassy Office Parks REIT",
  "ICICILIFE": "ICICI Prudential Life Insurance Company Limited",
  "ICICILIFE.NS": "ICICI Prudential Life Insurance Company Limited",
};

function escapeCsvCell(value) {
  const str = String(value ?? "").replace(/\r?\n/g, " ").trim();
  if (str.includes(",") || str.includes('"')) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function getCellText(cellValue) {
  if (cellValue === null || cellValue === undefined) return "";
  if (typeof cellValue === "object") {
    if (cellValue.text) return String(cellValue.text).trim();
    if (Array.isArray(cellValue.richText)) {
      return cellValue.richText.map((r) => r.text || "").join("").trim();
    }
    if (cellValue.result !== undefined) return String(cellValue.result).trim();
  }
  return String(cellValue).trim();
}

async function ensureIndex(indexName) {
  const [existing] = await pool.query(
    `SELECT index_id, index_name FROM indices WHERE LOWER(index_name) = LOWER(?) LIMIT 1`,
    [indexName]
  );
  if (existing.length > 0) {
    return existing[0].index_id;
  }
  const [insertRes] = await pool.query(
    `INSERT INTO indices (index_name) VALUES (?)`,
    [indexName]
  );
  return insertRes.insertId;
}

async function mapNewIndices() {
  if (!fs.existsSync(EXCEL_PATH)) {
    throw new Error(`Excel file not found at ${EXCEL_PATH}`);
  }

  console.log(`Reading workbook: ${EXCEL_PATH}`);
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.readFile(EXCEL_PATH);

  // Load all symbols from DB into lookup maps
  const [symbolRows] = await pool.query(
    `SELECT symbol, company_name, exchange FROM symbols`
  );
  const exactSymbolMap = new Map();
  const baseSymbolMap = new Map();

  for (const row of symbolRows) {
    const upperSym = String(row.symbol).trim().toUpperCase();
    exactSymbolMap.set(upperSym, row);

    const stripped = upperSym.replace(/\.(NS|BO)$/i, "");
    // Prefer NSE over BSE if both exist for the same base symbol
    if (!baseSymbolMap.has(stripped) || String(row.exchange).toUpperCase() === "NSE") {
      baseSymbolMap.set(stripped, row);
    }
  }

  // Remove duplicate or deprecated indices if present (to keep DB `indices` synced across local & VPS)
  const [finSvcDupes] = await pool.query(
    `SELECT index_id, index_name FROM indices WHERE LOWER(index_name) IN ('nifty finance services', 'nifty finance service')`
  );
  if (finSvcDupes.length > 0) {
    const finCanonicalId = await ensureIndex("Nifty Financial Services");
    for (const dupe of finSvcDupes) {
      await pool.query(
        `INSERT IGNORE INTO index_constituents (symbol, index_id)
         SELECT symbol, ? FROM index_constituents WHERE index_id = ?`,
        [finCanonicalId, dupe.index_id]
      );
      await pool.query(`DELETE FROM indices WHERE index_id = ?`, [dupe.index_id]);
      console.log(`✓ Merged duplicate index "${dupe.index_name}" (id=${dupe.index_id}) into "Nifty Financial Services" (id=${finCanonicalId})`);
    }
  }

  // If `missing` table exists on this DB (e.g. imported/fetched on VPS), ensure its symbols are registered in `symbols` too
  const [missingTableExists] = await pool.query(`SHOW TABLES LIKE 'missing'`);
  if (missingTableExists.length > 0) {
    const [missingSymbols] = await pool.query(
      `SELECT DISTINCT symbol, company_name, exchange FROM \`missing\``
    );
    for (const ms of missingSymbols) {
      const cleanCompanyName =
        SYMBOL_COMPANY_NAMES[String(ms.symbol).toUpperCase()] ||
        (ms.company_name && ms.company_name !== ms.symbol ? ms.company_name : null) ||
        ms.symbol;
      await pool.query(
        `INSERT INTO \`symbols\` (symbol, company_name, exchange)
         VALUES (?, ?, ?)
         ON DUPLICATE KEY UPDATE
           company_name = COALESCE(NULLIF(VALUES(company_name), ''), company_name),
           exchange = VALUES(exchange)`,
        [ms.symbol, cleanCompanyName, ms.exchange || "NSE"]
      );
    }
    // Also backfill clean company names on existing MCX / ^INDIAVIX / EMBASSY.NS / ICICILIFE.NS rows
    for (const [sym, cname] of Object.entries(SYMBOL_COMPANY_NAMES)) {
      await pool.query(
        `UPDATE \`symbols\` SET company_name = ? WHERE UPPER(symbol) = UPPER(?) AND (company_name IS NULL OR company_name = '' OR company_name = symbol)`,
        [cname, sym]
      );
    }
    if (missingSymbols.length > 0) {
      console.log(`✓ Synced ${missingSymbols.length} symbol(s) from \`missing\` table into \`symbols\``);
    }
  }

  // Reload symbols map after syncing `missing`
  const [refreshedSymbols] = await pool.query(
    `SELECT symbol, company_name, exchange FROM symbols`
  );
  exactSymbolMap.clear();
  baseSymbolMap.clear();
  for (const row of refreshedSymbols) {
    const upperSym = String(row.symbol).trim().toUpperCase();
    exactSymbolMap.set(upperSym, row);
    const stripped = upperSym.replace(/\.(NS|BO)$/i, "");
    if (!baseSymbolMap.has(stripped) || String(row.exchange).toUpperCase() === "NSE") {
      baseSymbolMap.set(stripped, row);
    }
  }

  const indexIdMap = new Map();
  for (const targetIndexName of Object.values(SHEET_TO_INDEX)) {
    const idxId = await ensureIndex(targetIndexName);
    indexIdMap.set(targetIndexName, idxId);
    console.log(`✓ Index ensured: "${targetIndexName}" (index_id=${idxId})`);
  }

  // Ensure Crypto & Metals indices, symbols, and constituents (matches GLOBAL_TARGET_ASSETS)
  const cryptoIndexId = await ensureIndex("Crypto");
  const metalsIndexId = await ensureIndex("Metals");
  indexIdMap.set("Crypto", cryptoIndexId);
  indexIdMap.set("Metals", metalsIndexId);

  await pool.query(
    `DELETE ic FROM index_constituents ic
     JOIN indices i ON ic.index_id = i.index_id
     WHERE LOWER(i.index_name) = 'metals' AND ic.symbol LIKE 'DELTAIN:%'`
  );

  let globalMappedCount = 0;
  for (const asset of GLOBAL_TARGET_ASSETS) {
    await pool.query(
      `INSERT INTO \`symbols\` (symbol, company_name, exchange)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         company_name = COALESCE(NULLIF(VALUES(company_name), ''), company_name),
         exchange = VALUES(exchange)`,
      [asset.symbol, asset.name || asset.symbol, asset.exchange]
    );
    const targetGlobalIdxId =
      String(asset.indice).toLowerCase() === "metals" ? metalsIndexId : cryptoIndexId;
    const [res] = await pool.query(
      `INSERT IGNORE INTO index_constituents (symbol, index_id) VALUES (?, ?)`,
      [asset.symbol, targetGlobalIdxId]
    );
    globalMappedCount += res.affectedRows || 0;
  }
  console.log(
    `✓ Global indices ensured: "Crypto" (index_id=${cryptoIndexId}), "Metals" (index_id=${metalsIndexId}), newly mapped=${globalMappedCount}`
  );

  // Copy any existing COMMODITY-IND constituents to Commodity, then remove COMMODITY-IND & DOLLAR if present
  const commodityIndexIdPre = indexIdMap.get("Commodity");
  const [oldCommodityInd] = await pool.query(
    `SELECT ic.symbol
     FROM index_constituents ic
     JOIN indices i ON ic.index_id = i.index_id
     WHERE UPPER(i.index_name) = 'COMMODITY-IND'`
  );
  for (const r of oldCommodityInd) {
    await pool.query(
      `INSERT IGNORE INTO index_constituents (symbol, index_id) VALUES (?, ?)`,
      [r.symbol, commodityIndexIdPre]
    );
  }
  await pool.query(
    `DELETE FROM indices WHERE UPPER(index_name) IN ('DOLLAR', 'COMMODITY-IND', 'NIFTY INDIA VIX', 'NSE-INDICES', 'TOP 500')`
  );

  const missingRows = [];
  const summary = [];
  const knownCompanyNameBySymbol = new Map();

  // Pre-collect stock names from FNO STOCKS sheet so missing entries across sheets also get full company names
  const fnoSheet = workbook.getWorksheet("FNO STOCKS");
  if (fnoSheet) {
    fnoSheet.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const stockName = getCellText(row.getCell(2).value);
      const rawSymbol = getCellText(row.getCell(3).value);
      if (stockName && rawSymbol) {
        knownCompanyNameBySymbol.set(rawSymbol.toUpperCase(), stockName);
      }
    });
  }

  for (const worksheet of workbook.worksheets) {
    const targetIndexName = SHEET_TO_INDEX[worksheet.name];
    if (!targetIndexName) {
      console.warn(`Skipping unrecognized sheet: "${worksheet.name}"`);
      continue;
    }

    const indexId = indexIdMap.get(targetIndexName);
    const entries = [];

    worksheet.eachRow((row, rowNumber) => {
      if (worksheet.name === "INDIA VIX") {
        // India VIX sheet only contains header; the India VIX symbol itself belongs under India VIX index
        if (rowNumber === 1) {
          entries.push({
            stockName: "India VIX",
            rawSymbol: "^INDIAVIX",
            aliases: ["^INDIAVIX", "INDIAVIX", "INDIAVIX.NS", "INDIA VIX"],
          });
        }
        return;
      }

      if (rowNumber === 1) return; // Header row in all other sheets

      if (worksheet.name === "FNO STOCKS") {
        const stockName = getCellText(row.getCell(2).value);
        const rawSymbol = getCellText(row.getCell(3).value);
        if (!rawSymbol) return;
        entries.push({ stockName, rawSymbol });
      } else {
        const rawCell = getCellText(row.getCell(1).value);
        if (!rawCell) return;
        // Skip numbered section subheaders in COMODITY sheet (e.g., "1. Gold & Silver – Bullion")
        if (/^\d+\.\s/.test(rawCell)) return;
        entries.push({ stockName: rawCell, rawSymbol: rawCell });
      }
    });

    let matchedCount = 0;
    let insertedCount = 0;
    let missingCount = 0;

    for (const item of entries) {
      const candidates = item.aliases || [item.rawSymbol];
      let matched = null;
      for (const cand of candidates) {
        const upper = cand.toUpperCase();
        matched =
          exactSymbolMap.get(upper) ||
          exactSymbolMap.get(`${upper}.NS`) ||
          baseSymbolMap.get(upper);
        if (matched) break;
      }

      if (matched) {
        matchedCount++;
        const [res] = await pool.query(
          `INSERT IGNORE INTO index_constituents (symbol, index_id) VALUES (?, ?)`,
          [matched.symbol, indexId]
        );
        insertedCount += res.affectedRows || 0;
      } else {
        missingCount++;
        const upper = item.rawSymbol.toUpperCase();
        const resolvedName =
          SYMBOL_COMPANY_NAMES[upper] ||
          (item.stockName !== item.rawSymbol ? item.stockName : null) ||
          knownCompanyNameBySymbol.get(upper) ||
          item.rawSymbol;
        missingRows.push({
          stock: resolvedName,
          symbol: item.rawSymbol,
          index: targetIndexName,
        });
      }
    }

    summary.push({
      sheet: worksheet.name,
      index: targetIndexName,
      index_id: indexId,
      totalRows: entries.length,
      matchedInDb: matchedCount,
      newlyMapped: insertedCount,
      missing: missingCount,
    });
  }

  // Requirement 2: Map COMMODITY-IND stocks to the new Commodity index (if present in DB)
  const commodityIndexId = indexIdMap.get("Commodity");
  const [commodityIndRows] = await pool.query(
    `SELECT ic.symbol
     FROM index_constituents ic
     JOIN indices i ON ic.index_id = i.index_id
     WHERE UPPER(i.index_name) = 'COMMODITY-IND'`
  );

  let commodityIndCopied = 0;
  for (const r of commodityIndRows) {
    const [res] = await pool.query(
      `INSERT IGNORE INTO index_constituents (symbol, index_id) VALUES (?, ?)`,
      [r.symbol, commodityIndexId]
    );
    commodityIndCopied += res.affectedRows || 0;
  }

  // Write missing.csv
  const csvLines = ["stock,symbol,index"];
  for (const m of missingRows) {
    csvLines.push(
      `${escapeCsvCell(m.stock)},${escapeCsvCell(m.symbol)},${escapeCsvCell(m.index)}`
    );
  }
  fs.writeFileSync(MISSING_CSV_PATH, `${csvLines.join("\n")}\n`, "utf8");

  console.log("\n=== MAPPING SUMMARY ===");
  console.table(summary);
  console.log(
    `COMMODITY-IND constituents found in DB: ${commodityIndRows.length}, newly copied to "Commodity": ${commodityIndCopied}`
  );
  console.log(
    `✓ Wrote ${missingRows.length} missing stock record(s) to ${MISSING_CSV_PATH}`
  );

  process.exit(0);
}

mapNewIndices().catch((err) => {
  console.error("Error mapping new indices:", err);
  process.exit(1);
});
