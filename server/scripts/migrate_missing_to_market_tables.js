import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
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

async function migrateMissingToMarketTables() {
  console.log("=== MIGRATING `missing` TABLE TO `symbols`, `historical_candles`, & `global_assets` ===");

  // 1. Ensure all symbols from `missing` are registered in `symbols`
  const [symbolRows] = await pool.query(`
    SELECT DISTINCT symbol, company_name, exchange, target_table
    FROM \`missing\`
    ORDER BY symbol ASC
  `);

  if (symbolRows.length === 0) {
    console.log("No rows found in `missing` table. Nothing to migrate.");
    process.exit(0);
  }

  for (const s of symbolRows) {
    await pool.query(
      `INSERT INTO \`symbols\` (symbol, company_name, exchange)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE
         company_name = COALESCE(NULLIF(NULLIF(VALUES(company_name), ''), VALUES(symbol)), company_name),
         exchange = VALUES(exchange)`,
      [s.symbol, s.company_name || s.symbol, s.exchange || "NSE"]
    );
  }
  console.log(`✓ Registered/verified ${symbolRows.length} symbol(s) in \`symbols\``);

  // 2. Migrate historical_candles rows
  const [hcResult] = await pool.query(`
    INSERT INTO \`historical_candles\` (symbol, date, open, high, low, close, volume)
    SELECT symbol, date, open, high, low, close, volume
    FROM \`missing\`
    WHERE target_table = 'historical_candles'
    ON DUPLICATE KEY UPDATE
      open = VALUES(open),
      high = VALUES(high),
      low = VALUES(low),
      close = VALUES(close),
      volume = VALUES(volume)
  `);
  console.log(`✓ Migrated rows to \`historical_candles\` (affectedRows=${hcResult.affectedRows || 0})`);

  // 3. Migrate global_assets rows
  const [gaResult] = await pool.query(`
    INSERT INTO \`global_assets\` (symbol, date, open, high, low, close, adj_close, volume)
    SELECT symbol, date, open, high, low, close, COALESCE(adj_close, close), volume
    FROM \`missing\`
    WHERE target_table = 'global_assets'
    ON DUPLICATE KEY UPDATE
      open = VALUES(open),
      high = VALUES(high),
      low = VALUES(low),
      close = VALUES(close),
      adj_close = VALUES(adj_close),
      volume = VALUES(volume)
  `);
  console.log(`✓ Migrated rows to \`global_assets\` (affectedRows=${gaResult.affectedRows || 0})`);

  // 4. Summary per symbol
  const [summary] = await pool.query(`
    SELECT symbol, target_table, exchange, COUNT(*) AS rows_in_missing, MIN(date) AS min_date, MAX(date) AS max_date
    FROM \`missing\`
    GROUP BY symbol, target_table, exchange
    ORDER BY symbol ASC
  `);
  console.table(summary);

  process.exit(0);
}

migrateMissingToMarketTables().catch((err) => {
  console.error("Migration failed:", err);
  process.exit(1);
});
