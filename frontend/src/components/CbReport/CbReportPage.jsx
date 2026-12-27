import React, { useState, useEffect, useCallback, useMemo, useRef } from "react";
import "./CbReportPage.css";
import cbReportService from "../../services/cbReportService.js";
import stockService from "../../services/stockService.js";
import { stripSymbolSuffix } from "../../utils/symbolUtils.js";
import { openStockAnalyticsInNewTab } from "../../utils/navigationUtils.js";
import { getConditionalActionDate } from "../../utils/dateUtils.js";
import { buildUnifiedIndexOptions, resolveExchangeForIndex, resolveIndexForExchange } from "../../utils/indexOptions.js";

const TIMEFRAMES = ["Daily", "Weekly", "Monthly", "Quarterly", "Half-Yearly", "Yearly", "5-Yearly"];

export default function CbReportPage({ onOpenStrategy, onOpenPointer, onOpenStockAnalytics, onBack }) {
  const [exchange, setExchange] = useState("NSE");
  const [indexVal, setIndexVal] = useState("ALL");
  const [timeframe, setTimeframe] = useState("Daily");
  const [actionDate, setActionDate] = useState(() => getConditionalActionDate());
  const [searchQuery, setSearchQuery] = useState("");
  const [sortBy, setSortBy] = useState("date"); // 'sr' | 'date' | 'ticker'
  const [sortOrder, setSortOrder] = useState("desc");

  const [availableExchanges, setAvailableExchanges] = useState(["NSE", "BSE"]);
  const [indexOptions, setIndexOptions] = useState(() => buildUnifiedIndexOptions(null, { includeAll: true }));

  const [reportData, setReportData] = useState([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [isTimeoutError, setIsTimeoutError] = useState(false);
  const [scanSeconds, setScanSeconds] = useState(0);

  const abortControllerRef = useRef(null);
  const clientCacheRef = useRef(new Map());

  // 1. Fetch metadata on mount
  useEffect(() => {
    async function loadMeta() {
      try {
        const res = await stockService.getSymbolsMeta();
        if (res?.data) {
          if (Array.isArray(res.data.exchanges) && res.data.exchanges.length > 0) {
            setAvailableExchanges(res.data.exchanges);
          }
          setIndexOptions(buildUnifiedIndexOptions(res.data, { includeAll: true }));
        }
      } catch (e) {
        console.warn("Meta load error in CbReportPage:", e);
      }
    }
    loadMeta();

    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  // 2. Fetch Report with client caching, timer, and cancellation
  const handleFetchReport = useCallback(async (forceRefresh = false) => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
    const controller = new AbortController();
    abortControllerRef.current = controller;

    const cacheKey = `${exchange}_${indexVal}_${timeframe}_${actionDate || "latest"}`;
    if (!forceRefresh && clientCacheRef.current.has(cacheKey)) {
      const cached = clientCacheRef.current.get(cacheKey);
      setReportData(cached.data);
      if (cached.rawActionDate && !actionDate) {
        setActionDate(cached.rawActionDate);
      }
      setError("");
      setIsTimeoutError(false);
      setLoading(false);
      return;
    }

    setLoading(true);
    setScanSeconds(0);
    setError("");
    setIsTimeoutError(false);

    const timer = setInterval(() => {
      setScanSeconds((s) => s + 1);
    }, 1000);

    try {
      const res = await cbReportService.getCbReport({
        exchange,
        indice: indexVal,
        timeframe,
        actionDate: actionDate || undefined,
        filterType: "ALL",
      }, {
        signal: controller.signal,
      });

      clearInterval(timer);

      if (res?.data && Array.isArray(res.data)) {
        setReportData(res.data);
        clientCacheRef.current.set(cacheKey, {
          data: res.data,
          rawActionDate: res.rawActionDate,
        });
        if (res.rawActionDate && !actionDate) {
          setActionDate(res.rawActionDate);
        }
      } else {
        setReportData([]);
      }
    } catch (err) {
      clearInterval(timer);
      if (err.name === "AbortError") {
        return;
      }
      console.error("CB Report Error:", err);
      const is504 = err.status === 504 || (err.message && (err.message.includes("504") || err.message.toLowerCase().includes("timed out")));
      setIsTimeoutError(is504);
      if (is504) {
        setError("Gateway Timeout (504): Scanning 2,300+ stocks took longer than the server limit. Click retry below, or select a focused index for instant results.");
      } else {
        setError(err.message || "Failed to load Comparative Study report.");
      }
      setReportData([]);
    } finally {
      clearInterval(timer);
      setLoading(false);
    }
  }, [exchange, indexVal, timeframe, actionDate]);

  useEffect(() => {
    handleFetchReport();
  }, [handleFetchReport]);

  // Handle header sort
  const handleHeaderSort = (columnKey) => {
    if (sortBy === columnKey) {
      setSortOrder((prev) => (prev === "asc" ? "desc" : "asc"));
    } else {
      setSortBy(columnKey);
      setSortOrder(columnKey === "date" ? "desc" : "asc");
    }
  };

  // Filter and sort data
  const processedData = useMemo(() => {
    let list = [...reportData];

    if (searchQuery.trim()) {
      const q = searchQuery.toLowerCase().trim();
      list = list.filter((row) => {
        const sym = stripSymbolSuffix(row.symbol).toLowerCase();
        const dt = String(row.date || "").toLowerCase();
        return sym.includes(q) || dt.includes(q);
      });
    }

    list.sort((a, b) => {
      let comp = 0;
      if (sortBy === "date") {
        const tA = a.rawDate ? new Date(a.rawDate).getTime() : 0;
        const tB = b.rawDate ? new Date(b.rawDate).getTime() : 0;
        comp = tB - tA;
        if (comp === 0) comp = a.symbol.localeCompare(b.symbol);
        return sortOrder === "asc" ? -comp : comp;
      } else if (sortBy === "ticker") {
        comp = a.symbol.localeCompare(b.symbol);
      }
      return sortOrder === "asc" ? comp : -comp;
    });

    return list;
  }, [reportData, searchQuery, sortBy, sortOrder]);

  // Click on stock routes directly to Data Summary / Analytics page on a new tab with date highlighting
  const handleStockClick = (row) => {
    openStockAnalyticsInNewTab({
      symbol: row.symbol,
      exchange: row.exchange || exchange || "NSE",
      indice: indexVal || "ALL",
      timeframe: timeframe || "Daily",
      highlightDate: row.rawDate || row.date || row.cbDate || actionDate,
    });
  };

  return (
    <div className="cb-report-wrapper">
      {/* 1. TITLE & CONTEXT BANNER */}
      <div className="cb-page-header-card">
        <div className="cb-title-block">
          <div className="cb-badge-pill">REPORT CARD 4</div>
          <h1 className="cb-page-title">Comparative Study</h1>
          <p className="cb-page-subtitle">
            Includes <strong>Type 1 (Ordinary CB)</strong> and <strong>Type 2 (Advanced CB)</strong>
          </p>
        </div>
      </div>

      {/* 2. FILTER CONTROLS TOOLBAR */}
      <div className="cb-toolbar">
        {onBack && (
          <button
            type="button"
            className="cb-back-btn"
            onClick={onBack}
            title="Return to Report Cards Hub"
          >
            ← Back to Report Cards
          </button>
        )}

        {/* Exchange */}
        <div className="cb-control-group">
          <label className="cb-label">Exchange</label>
          <select
            className="cb-select"
            value={exchange}
            onChange={(e) => {
              const nextEx = e.target.value;
              setExchange(nextEx);
              setIndexVal((prevIdx) => resolveIndexForExchange(nextEx, prevIdx));
            }}
          >
            <option value="ALL">ALL</option>
            {availableExchanges.map((ex) => (
              <option key={ex} value={ex}>
                {ex}
              </option>
            ))}
          </select>
        </div>

        {/* Index */}
        <div className="cb-control-group cb-wide">
          <label className="cb-label">Index</label>
          <select
            className="cb-select"
            value={indexVal}
            onChange={(e) => {
              const nextIdx = e.target.value;
              setIndexVal(nextIdx);
              setExchange((prevEx) => resolveExchangeForIndex(nextIdx, prevEx, availableExchanges));
            }}
          >
            {indexOptions.map((opt) => (
              <option key={opt.value} value={opt.value}>
                {opt.label}
              </option>
            ))}
          </select>
        </div>

        {/* Timeframe */}
        <div className="cb-control-group">
          <label className="cb-label">Timeframe</label>
          <select
            className="cb-select"
            value={timeframe}
            onChange={(e) => setTimeframe(e.target.value)}
          >
            {TIMEFRAMES.map((tf) => (
              <option key={tf} value={tf}>
                {tf}
              </option>
            ))}
          </select>
        </div>

        {/* Action Date */}
        <div className="cb-control-group">
          <label className="cb-label">Action Date</label>
          <input
            type="date"
            className="cb-input"
            value={actionDate}
            onChange={(e) => setActionDate(e.target.value)}
          />
        </div>

        {/* Run Scan Button */}
        <button
          type="button"
          className="cb-run-btn"
          onClick={() => handleFetchReport(true)}
          disabled={loading}
        >
          {loading ? `Scanning... (${scanSeconds}s)` : "RUN SCANNER"}
        </button>
      </div>

      {/* Error Banner with 504 Recovery Actions */}
      {error && (
        <div className={`cb-error-banner ${isTimeoutError ? "cb-timeout-banner" : ""}`}>
          <div className="cb-error-content">
            <span className="cb-error-icon">⚠️</span>
            <div className="cb-error-text">
              <strong>{isTimeoutError ? "Gateway Timeout (Status 504)" : "Notice"}</strong>
              <p>{error}</p>
            </div>
          </div>
          {isTimeoutError && (
            <div className="cb-error-actions">
              <button
                type="button"
                className="cb-retry-btn"
                onClick={() => handleFetchReport(true)}
                disabled={loading}
              >
                ↻ Retry Scanner
              </button>
              <span className="cb-switch-label">Or choose a faster index:</span>
              <button
                type="button"
                className="cb-quick-filter-btn"
                onClick={() => {
                  setIndexVal("Nifty 50");
                  setExchange((prevEx) => resolveExchangeForIndex("Nifty 50", prevEx, availableExchanges));
                }}
              >
                NIFTY 50 (51 stocks)
              </button>
              <button
                type="button"
                className="cb-quick-filter-btn"
                onClick={() => {
                  setIndexVal("F&O");
                  setExchange((prevEx) => resolveExchangeForIndex("F&O", prevEx, availableExchanges));
                }}
              >
                F&amp;O (218 stocks)
              </button>
              <button
                type="button"
                className="cb-quick-filter-btn"
                onClick={() => {
                  setIndexVal("Nifty 500");
                  setExchange((prevEx) => resolveExchangeForIndex("Nifty 500", prevEx, availableExchanges));
                }}
              >
                NIFTY 500
              </button>
            </div>
          )}
        </div>
      )}

      {/* 3. SEARCH & TABLE STATS */}
      <div className="cb-search-bar-row">
        <div className="cb-search-box">
          <span className="search-icon">🔍</span>
          <input
            type="text"
            placeholder="Search ticker symbol (e.g. RELIANCE, TCS, INFY)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="cb-search-input"
          />
          {searchQuery && (
            <button className="clear-btn" onClick={() => setSearchQuery("")}>
              ✕
            </button>
          )}
        </div>

        <div className="cb-table-counts">
          <span>Showing <strong>{processedData.length}</strong> of <strong>{reportData.length}</strong> breakout stocks</span>
        </div>
      </div>

      {/* 4. COMPARATIVE STUDY TABLE WITH NESTED SUB-COLUMNS */}
      <div className="cb-table-card">
        <div className="cb-table-scroll">
          <table className="cb-table">
            <thead>
              {/* Row 1: Main Headers */}
              <tr>
                <th rowSpan={2} className="th-sr">Sr</th>
                <th
                  rowSpan={2}
                  className="th-date sortable-th"
                  onClick={() => handleHeaderSort("date")}
                  title="Click to sort by date"
                >
                  Date {sortBy === "date" && (sortOrder === "desc" ? "▼" : "▲")}
                </th>
                <th
                  rowSpan={2}
                  className="th-ticker sortable-th"
                  onClick={() => handleHeaderSort("ticker")}
                  title="Click to sort by ticker"
                >
                  Ticker {sortBy === "ticker" && (sortOrder === "asc" ? "▲" : "▼")}
                </th>
                <th colSpan={2} className="th-group-bullish">
                  🟢 Bullish
                </th>
                <th colSpan={2} className="th-group-bearish">
                  🔴 Bearish
                </th>
              </tr>
              {/* Row 2: Sub-Columns */}
              <tr>
                <th className="th-sub sub-bullish" title="Ordinary Bullish CB: Day 1 & Day 2 under HLC Higher; Day 1 Close > Avg & Day 2 Close > Day 1 High">
                  Ordinary
                </th>
                <th className="th-sub sub-bullish" title="Advanced Bullish CB: Day 1 under HLC Lower & Day 2 forms HLC Higher; Day 1 Close > Avg & Day 2 Close > Day 1 High">
                  Advanced CB
                </th>
                <th className="th-sub sub-bearish" title="Ordinary Bearish CB: Day 1 & Day 2 under HLC Lower; Day 1 Close < Avg & Day 2 Close < Day 1 Low">
                  Ordinary
                </th>
                <th className="th-sub sub-bearish" title="Advanced Bearish CB: Day 1 under HLC Higher & Day 2 forms HLC Lower; Day 1 Close < Avg & Day 2 Close < Day 1 Low">
                  Advanced CB
                </th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={7} className="cb-empty-cell">
                    <div className="cb-loading-box">
                      <span className="cb-spinner">⏳</span>
                      <span>
                        Calculating Comparative Study (Ordinary &amp; Advanced CB) Matrices...
                        {scanSeconds > 0 && ` (${scanSeconds}s elapsed)`}
                      </span>
                    </div>
                  </td>
                </tr>
              ) : isTimeoutError ? (
                <tr>
                  <td colSpan={7} className="cb-empty-cell">
                    <div className="cb-loading-box cb-timeout-box">
                      <span className="cb-spinner">⚠️</span>
                      <strong style={{ fontSize: "15px", color: "#b91c1c" }}>
                        Scanning Timed Out (Status 504)
                      </strong>
                      <p style={{ margin: "6px 0 14px", color: "#64748b", maxWidth: "480px" }}>
                        The server gateway timed out while processing 2,300+ stocks. Click retry below, or choose a focused index for instant results.
                      </p>
                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                        <button
                          type="button"
                          className="cb-run-btn"
                          style={{ margin: 0, padding: "0 16px", height: "36px" }}
                          onClick={() => handleFetchReport(true)}
                        >
                          ↻ Retry Scanner
                        </button>
                        <button
                          type="button"
                          className="cb-back-btn"
                          style={{ margin: 0, padding: "0 14px", height: "36px" }}
                          onClick={() => {
                            setIndexVal("Nifty 50");
                            setExchange((prevEx) => resolveExchangeForIndex("Nifty 50", prevEx, availableExchanges));
                          }}
                        >
                          Scan NIFTY 50
                        </button>
                        <button
                          type="button"
                          className="cb-back-btn"
                          style={{ margin: 0, padding: "0 14px", height: "36px" }}
                          onClick={() => {
                            setIndexVal("F&O");
                            setExchange((prevEx) => resolveExchangeForIndex("F&O", prevEx, availableExchanges));
                          }}
                        >
                          Scan F&amp;O (218)
                        </button>
                      </div>
                    </div>
                  </td>
                </tr>
              ) : processedData.length === 0 ? (
                <tr>
                  <td colSpan={7} className="cb-empty-cell">
                    <div className="cb-loading-box">
                      <span className="cb-spinner">📊</span>
                      <span>No stocks matched the Comparative Study criteria for the selected date.</span>
                    </div>
                  </td>
                </tr>
              ) : (
                processedData.map((row, idx) => {
                  const cleanSym = stripSymbolSuffix(row.symbol);
                  // Strict 1-of-4 classification
                  const isAdvBull = Boolean(row.isAdvancedBullish || row.isBullishCbWithStatus);
                  const isOrdBull = !isAdvBull && Boolean(row.isOrdinaryBullish || (row.isBullish && !row.isBearish));

                  const isAdvBear = Boolean(row.isAdvancedBearish || row.isBearishCbWithStatus);
                  const isOrdBear = !isAdvBear && Boolean(row.isOrdinaryBearish || (row.isBearish && !row.isBullish));

                  return (
                    <tr key={row.symbol || idx} className="cb-row">
                      {/* 1. Sr */}
                      <td className="td-sr">{idx + 1}</td>

                      {/* 2. Date */}
                      <td className="td-date">{row.date || "—"}</td>

                      {/* 3. Ticker */}
                      <td className="td-ticker">
                        <span
                          className="ticker-badge-link"
                          onClick={() => handleStockClick(row)}
                          title={`Click to open ${cleanSym} Data Summary & Analytics`}
                        >
                          {cleanSym}
                        </span>
                      </td>

                      {/* 4. Bullish -> Ordinary */}
                      <td className="td-signal td-bull-cell">
                        {isOrdBull ? (
                          <span
                            className="cb-signal-pill pill-bullish-ord"
                            title={`Ordinary Bullish CB: Day 1 & 2 under HLC Higher (Day 1 Close ₹${row.prevClose} > Avg ₹${row.prevAvg} & Day 2 Close ₹${row.price} > Prev High ₹${row.prevHigh})`}
                          >
                             Ordinary
                          </span>
                        ) : (
                          <span className="cb-muted">—</span>
                        )}
                      </td>

                      {/* 5. Bullish -> Advanced CB */}
                      <td className="td-signal td-bull-cell">
                        {isAdvBull ? (
                          <span
                            className="cb-signal-pill pill-bullish-adv"
                            title={`Advanced Bullish CB: Day 1 under HLC Lower & Day 2 forms HLC Higher (Day 1 Close ₹${row.prevClose} > Avg ₹${row.prevAvg} & Day 2 Close ₹${row.price} > Prev High ₹${row.prevHigh})`}
                          >
                             Advanced CB
                          </span>
                        ) : (
                          <span className="cb-muted">—</span>
                        )}
                      </td>

                      {/* 6. Bearish -> Ordinary */}
                      <td className="td-signal td-bear-cell">
                        {isOrdBear ? (
                          <span
                            className="cb-signal-pill pill-bearish-ord"
                            title={`Ordinary Bearish CB: Day 1 & 2 under HLC Lower (Day 1 Close ₹${row.prevClose} < Avg ₹${row.prevAvg} & Day 2 Close ₹${row.price} < Prev Low ₹${row.prevLow})`}
                          >
                             Ordinary
                          </span>
                        ) : (
                          <span className="cb-muted">—</span>
                        )}
                      </td>

                      {/* 7. Bearish -> Advanced CB */}
                      <td className="td-signal td-bear-cell">
                        {isAdvBear ? (
                          <span
                            className="cb-signal-pill pill-bearish-adv"
                            title={`Advanced Bearish CB: Day 1 under HLC Higher & Day 2 forms HLC Lower (Day 1 Close ₹${row.prevClose} < Avg ₹${row.prevAvg} & Day 2 Close ₹${row.price} < Prev Low ₹${row.prevLow})`}
                          >
                             Advanced CB
                          </span>
                        ) : (
                          <span className="cb-muted">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
