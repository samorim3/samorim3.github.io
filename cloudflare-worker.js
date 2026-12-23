/**
 * Cloudflare Worker: Yahoo Finance Live Market & Fundamental API Gateway
 * Proxies live stock charts, price history, dividend distributions, institutional fundamental ratios,
 * ROIC (Return on Invested Capital), and 5-Year Share Count Evolution (Buybacks / Dilution).
 */

let cachedCookie = null;
let cachedCrumb = null;
let cachedCrumbTime = 0;

let cachedSecTickers = null;
let cachedSecTickersTime = 0;

const USER_AGENT = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";
const SEC_USER_AGENT = "PortfolioDGIApp samuel.amorim@gmail.com";

export default {
  async fetch(request, env, ctx) {
    const corsHeaders = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, HEAD, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type",
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);
    const rawInput = (url.searchParams.get("ticker") || url.searchParams.get("symbol") || url.searchParams.get("q") || url.searchParams.get("search") || "").trim();

    if (!rawInput) {
      return new Response(JSON.stringify({ error: "Parâmetro 'ticker' ou 'q' em falta. Exemplo: /?ticker=AAPL ou /?q=Palantir" }), {
        status: 400,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Dedicated search autocomplete endpoint
    if (url.searchParams.has("search") || url.pathname === "/search") {
      const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(rawInput)}&quotesCount=6&newsCount=0`;
      try {
        const sRes = await fetch(searchUrl, { headers: { "User-Agent": USER_AGENT } });
        if (sRes.ok) {
          const sJson = await sRes.json();
          return new Response(JSON.stringify(sJson), {
            status: 200,
            headers: { ...corsHeaders, "Content-Type": "application/json", "Cache-Control": "public, max-age=300" }
          });
        }
      } catch (err) {
        console.warn("Search Fetch Error:", err);
      }
    }

    // Helper to fetch chart
    async function fetchChart(sym) {
      const chartUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?interval=1mo&range=5y&events=div,split`;
      const chartRes = await fetch(chartUrl, { headers: { "User-Agent": USER_AGENT } });
      if (chartRes.ok) {
        const json = await chartRes.json();
        const res = json?.chart?.result?.[0];
        if (res && res.meta && res.meta.regularMarketPrice > 0) {
          return { json, res };
        }
      }
      return null;
    }

    // Helper: search online for symbol
    async function searchOnlineSymbol(query) {
      const searchUrl = `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=6&newsCount=0`;
      try {
        const sRes = await fetch(searchUrl, { headers: { "User-Agent": USER_AGENT } });
        if (sRes.ok) {
          const sJson = await sRes.json();
          const quotes = sJson?.quotes || [];
          const best = quotes.find(q => q.quoteType === "EQUITY" || q.quoteType === "ETF") || quotes[0];
          if (best && best.symbol) {
            return {
              symbol: best.symbol.toUpperCase(),
              name: best.shortname || best.longname || best.symbol,
              exchange: best.exchDisp || best.exchange || "",
              type: best.quoteType || "EQUITY"
            };
          }
        }
      } catch (e) {
        console.warn("Search Resolution Error:", e);
      }
      return null;
    }

    let targetTicker = rawInput.toUpperCase();
    let resolvedMeta = null;
    let chartResult = null;
    let chartJson = null;

    // 1. Try direct chart fetch if input doesn't contain spaces and is <= 10 characters
    if (!rawInput.includes(" ") && targetTicker.length <= 10) {
      try {
        const direct = await fetchChart(targetTicker);
        if (direct) {
          chartJson = direct.json;
          chartResult = direct.res;
        }
      } catch (err) {
        console.warn("Direct Chart Error:", err);
      }
    }

    // 2. If direct chart failed or input is a company name, resolve via Yahoo Online Search!
    if (!chartResult) {
      const found = await searchOnlineSymbol(rawInput);
      if (found && found.symbol) {
        resolvedMeta = {
          searchedQuery: rawInput,
          resolvedSymbol: found.symbol,
          companyName: found.name,
          exchange: found.exchange
        };
        targetTicker = found.symbol;
        const searched = await fetchChart(targetTicker);
        if (searched) {
          chartJson = searched.json;
          chartResult = searched.res;
        }
      }
    }

    // 3. Fetch Fundamentals & Timeseries in parallel via Yahoo Finance + SEC EDGAR (for US stocks)
    let fundamentals = null;
    try {
      const secTask = (async () => {
        try {
          const cik = await getSecCik(targetTicker);
          if (!cik) return null;
          return await fetchSecFundamentals(cik);
        } catch (e) {
          console.warn("SEC EDGAR Fetch Error:", e);
          return null;
        }
      })();

      const yahooTask = (async () => {
        const crumbInfo = await getCrumb();
        if (!crumbInfo || !crumbInfo.crumb || !crumbInfo.cookie) return null;
        const modules = "financialData,defaultKeyStatistics,summaryDetail,incomeStatementHistory,calendarEvents";
        const qsUrl = `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(targetTicker)}?modules=${modules}&crumb=${encodeURIComponent(crumbInfo.crumb)}`;
        
        const nowSec = Math.floor(Date.now() / 1000);
        const fiveYearsAgoSec = nowSec - (5 * 365 * 86400);
        const tsUrl = `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(targetTicker)}?symbol=${encodeURIComponent(targetTicker)}&type=annualInvestedCapital,annualOperatingIncome,annualDilutedAverageShares,annualBasicAverageShares,shares_out&period1=${fiveYearsAgoSec}&period2=${nowSec}&crumb=${encodeURIComponent(crumbInfo.crumb)}`;

        const [qsRes, tsRes] = await Promise.all([
          fetch(qsUrl, { headers: { "User-Agent": USER_AGENT, "Cookie": crumbInfo.cookie } }).catch(() => null),
          fetch(tsUrl, { headers: { "User-Agent": USER_AGENT, "Cookie": crumbInfo.cookie } }).catch(() => null)
        ]);

        let qsResult = null;
        if (qsRes && qsRes.ok) {
          const qsData = await qsRes.json();
          qsResult = qsData?.quoteSummary?.result?.[0];
        }

        let tsResult = null;
        if (tsRes && tsRes.ok) {
          const tsData = await tsRes.json();
          tsResult = tsData?.timeseries?.result;
        }

        return qsResult ? { qsResult, tsResult } : null;
      })();

      const [yahooData, secData] = await Promise.all([yahooTask, secTask]);
      if (yahooData?.qsResult) {
        fundamentals = parseFundamentals(yahooData.qsResult, yahooData.tsResult, secData);
      } else if (secData) {
        fundamentals = parseFundamentals({}, null, secData);
      }
    } catch (err) {
      console.warn("Fundamentals Fetch Error:", err);
    }

    if (!chartResult && !fundamentals) {
      return new Response(JSON.stringify({ error: `Ticker ou empresa "${rawInput}" não encontrado nos mercados globais.` }), {
        status: 404,
        headers: { ...corsHeaders, "Content-Type": "application/json" }
      });
    }

    // Attach fundamentals directly into the chart result object for seamless integration
    if (chartJson && chartJson.chart && chartJson.chart.result && chartJson.chart.result[0]) {
      chartJson.chart.result[0].fundamentals = fundamentals;
      if (resolvedMeta) {
        chartJson.chart.result[0].resolvedMeta = resolvedMeta;
      }
      return new Response(JSON.stringify(chartJson), {
        status: 200,
        headers: {
          ...corsHeaders,
          "Content-Type": "application/json",
          "Cache-Control": "public, max-age=120"
        }
      });
    }

    return new Response(JSON.stringify({ chart: chartJson, fundamentals: fundamentals, resolvedMeta: resolvedMeta }), {
      status: 200,
      headers: {
        ...corsHeaders,
        "Content-Type": "application/json",
        "Cache-Control": "public, max-age=120"
      }
    });
  }
};

/**
 * Retrieves valid session cookie and crumb from Yahoo Finance.
 * Caches in memory for 1 hour to maximize speed.
 */
async function getCrumb() {
  const now = Date.now();
  if (cachedCrumb && cachedCookie && (now - cachedCrumbTime) < 3600000) {
    return { cookie: cachedCookie, crumb: cachedCrumb };
  }

  try {
    const cookieRes = await fetch("https://fc.yahoo.com", {
      headers: { "User-Agent": USER_AGENT },
      redirect: "manual"
    });

    let setCookie = cookieRes.headers.get("set-cookie") || "";
    if (!setCookie) {
      const cookieResFollow = await fetch("https://fc.yahoo.com", {
        headers: { "User-Agent": USER_AGENT }
      });
      setCookie = cookieResFollow.headers.get("set-cookie") || "";
    }

    if (!setCookie) return null;

    const crumbRes = await fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {
      headers: {
        "User-Agent": USER_AGENT,
        "Cookie": setCookie
      }
    });

    if (crumbRes.ok) {
      const crumbText = (await crumbRes.text()).trim();
      if (crumbText && !crumbText.includes("<") && crumbText.length < 50) {
        cachedCookie = setCookie;
        cachedCrumb = crumbText;
        cachedCrumbTime = now;
        return { cookie: setCookie, crumb: crumbText };
      }
    }
  } catch (e) {
    console.warn("getCrumb Error:", e);
  }
  return null;
}

/**
 * Parses raw Yahoo Finance modules + optional SEC EDGAR 10-K data into clean institutional fundamental ratios
 */
function parseFundamentals(qs, tsResult, secData = null) {
  const fd = qs.financialData || {};
  const ks = qs.defaultKeyStatistics || {};
  const sd = qs.summaryDetail || {};
  const cal = qs.calendarEvents || {};
  const inc = qs.incomeStatementHistory?.incomeStatementHistory || [];

  const raw = (obj) => (obj && typeof obj.raw === 'number') ? obj.raw : null;

  // Next / Upcoming Ex-Dividend Date
  const rawExDiv = raw(cal.exDividendDate) || raw(sd.exDividendDate);
  const exDividendDate = cal.exDividendDate?.fmt || sd.exDividendDate?.fmt || (rawExDiv ? new Date(rawExDiv * 1000).toISOString().split('T')[0] : null);

  // 1. Valuation & Profitability
  const pe = raw(sd.trailingPE) || raw(ks.trailingPE) || raw(sd.forwardPE) || raw(ks.forwardPE);
  const forwardPe = raw(sd.forwardPE) || raw(ks.forwardPE);
  const roe = raw(fd.returnOnEquity) != null ? +(raw(fd.returnOnEquity) * 100).toFixed(2) : null;
  const margin = raw(fd.operatingMargins) != null ? +(raw(fd.operatingMargins) * 100).toFixed(2) : null;

  // 2. Solvency & Balance Sheet (Net Debt / EBITDA)
  const totalDebt = raw(fd.totalDebt);
  const totalCash = raw(fd.totalCash);
  const ebitda = raw(fd.ebitda);
  let netDebt = null;
  if (totalDebt != null && totalCash != null) {
    netDebt = totalDebt - totalCash;
  }
  let netDebtEbitda = null;
  if (ebitda != null && ebitda > 0 && netDebt != null) {
    netDebtEbitda = +(netDebt / ebitda).toFixed(2);
  } else if (netDebt != null && netDebt <= 0) {
    netDebtEbitda = 0.0; // Net cash company
  }

  // 3. Dividends (Ordinary vs Extraordinary Breakdown)
  const ordDivRate = raw(sd.dividendRate);
  const ordDivYield = raw(sd.dividendYield) != null ? +(raw(sd.dividendYield) * 100).toFixed(2) : null;
  const ltmTotalDivRate = raw(sd.trailingAnnualDividendRate);
  const ltmTotalDivYield = raw(sd.trailingAnnualDividendYield) != null ? +(raw(sd.trailingAnnualDividendYield) * 100).toFixed(2) : null;

  let extraDivRate = 0;
  let extraDivYield = 0;
  if (ltmTotalDivRate != null && ordDivRate != null && ltmTotalDivRate > (ordDivRate + 0.005)) {
    extraDivRate = +(ltmTotalDivRate - ordDivRate).toFixed(2);
    if (ltmTotalDivYield != null && ordDivYield != null) {
      extraDivYield = +(ltmTotalDivYield - ordDivYield).toFixed(2);
    }
  }

  // 4. Free Cash Flow & Payout (Ordinary vs Total)
  const fcf = raw(fd.freeCashflow);
  const shares = raw(ks.sharesOutstanding) || raw(ks.impliedSharesOutstanding);
  let fcfPayout = null; // Ordinary FCF Payout (Primary DGI metric)
  let fcfPayoutTotal = null; // Total FCF Payout (including extraordinary distributions)

  const activeOrdRate = ordDivRate || ltmTotalDivRate;
  if (fcf != null && fcf > 0 && shares != null && activeOrdRate != null && activeOrdRate > 0) {
    fcfPayout = +(((shares * activeOrdRate) / fcf) * 100).toFixed(1);
  } else if (raw(sd.payoutRatio) != null && raw(sd.payoutRatio) > 0) {
    fcfPayout = +(raw(sd.payoutRatio) * 100).toFixed(1);
  }

  if (fcf != null && fcf > 0 && shares != null && ltmTotalDivRate != null && ltmTotalDivRate > 0) {
    fcfPayoutTotal = +(((shares * ltmTotalDivRate) / fcf) * 100).toFixed(1);
  } else {
    fcfPayoutTotal = fcfPayout;
  }

  const epsPayout = raw(sd.payoutRatio) != null ? +(raw(sd.payoutRatio) * 100).toFixed(1) : null;

  // 4. Revenue & Net Income CAGR (Croissance CA)
  let revCagr5y = null;
  let niCagr5y = null;

  if (inc.length >= 2) {
    const recent = inc[0];
    const oldest = inc[inc.length - 1];
    const years = inc.length - 1;

    const rRecent = raw(recent.totalRevenue);
    const rOld = raw(oldest.totalRevenue);
    if (rRecent != null && rOld != null && rRecent > 0 && rOld > 0 && years > 0) {
      revCagr5y = +((Math.pow(rRecent / rOld, 1 / years) - 1) * 100).toFixed(1);
    }

    const niRecent = raw(recent.netIncome);
    const niOld = raw(oldest.netIncome);
    if (niRecent != null && niOld != null && niRecent > 0 && niOld > 0 && years > 0) {
      niCagr5y = +((Math.pow(niRecent / niOld, 1 / years) - 1) * 100).toFixed(1);
    }
  }

  // 5. ROIC (Return on Invested Capital: NOPAT / Invested Capital)
  let roic = null;
  let annualOpInc = null;
  let annualInvCap = null;
  let annualDilutedSharesArr = null;
  let annualBasicSharesArr = null;
  let sharesArr = null;

  if (Array.isArray(tsResult)) {
    for (const item of tsResult) {
      if (item.annualOperatingIncome && Array.isArray(item.annualOperatingIncome) && item.annualOperatingIncome.length > 0) {
        annualOpInc = item.annualOperatingIncome[item.annualOperatingIncome.length - 1]?.reportedValue?.raw;
      }
      if (item.annualInvestedCapital && Array.isArray(item.annualInvestedCapital) && item.annualInvestedCapital.length > 0) {
        annualInvCap = item.annualInvestedCapital[item.annualInvestedCapital.length - 1]?.reportedValue?.raw;
      }
      if (item.annualDilutedAverageShares && Array.isArray(item.annualDilutedAverageShares) && item.annualDilutedAverageShares.length >= 2) {
        annualDilutedSharesArr = item.annualDilutedAverageShares;
      }
      if (item.annualBasicAverageShares && Array.isArray(item.annualBasicAverageShares) && item.annualBasicAverageShares.length >= 2) {
        annualBasicSharesArr = item.annualBasicAverageShares;
      }
      if (item.shares_out && Array.isArray(item.shares_out)) {
        sharesArr = item.shares_out;
      }
    }
  }

  let taxRate = 0.21;
  if (inc.length > 0) {
    const incTax = raw(inc[0].incomeTaxExpense);
    const incPreTax = raw(inc[0].incomeBeforeTax);
    if (incTax != null && incPreTax != null && incPreTax > 0) {
      const calculatedRate = incTax / incPreTax;
      if (calculatedRate >= 0 && calculatedRate <= 0.45) {
        taxRate = calculatedRate;
      }
    }
  }

  const opIncome = annualOpInc || (inc.length > 0 ? raw(inc[0].operatingIncome) : null);
  if (opIncome != null && annualInvCap != null && annualInvCap > 0) {
    const nopat = opIncome * (1 - taxRate);
    roic = +((nopat / annualInvCap) * 100).toFixed(1);
  }

  // 6. Share Count Evolution (5Y Share buybacks / Dilution)
  // Split-adjusted so stock splits (e.g. NVDA 10:1 in 2024 and 4:1 in 2021) do not cause false dilution!
  let sharesChange5y = null;
  let sharesCagr5y = null;

  // Primary: annualDilutedAverageShares or annualBasicAverageShares (officially split-adjusted by Yahoo)
  const annualShares = annualDilutedSharesArr || annualBasicSharesArr;
  if (annualShares && annualShares.length >= 2) {
    const validShares = annualShares
      .map(entry => entry?.reportedValue?.raw)
      .filter(v => v != null && v > 0);
    
    if (validShares.length >= 2) {
      const first = validShares[0];
      const last = validShares[validShares.length - 1];
      const periods = Math.max(1, validShares.length - 1);
      sharesChange5y = +(((last - first) / first) * 100).toFixed(1);
      sharesCagr5y = +((Math.pow(last / first, 1 / periods) - 1) * 100).toFixed(1);
    }
  }

  // Fallback: sharesArr (raw point-in-time shares_out) with split-adjustment
  if (sharesChange5y == null && sharesArr && sharesArr.length >= 2) {
    const adjusted = sharesArr.slice().map(v => Number(v)).filter(v => !isNaN(v) && v > 0);
    if (adjusted.length >= 2) {
      // Detect splits across consecutive reports
      for (let i = 1; i < adjusted.length; i++) {
        const prev = adjusted[i - 1];
        const curr = adjusted[i];
        const ratio = curr / prev;

        for (const split of [50, 20, 15, 10, 9, 8, 7, 6, 5, 4, 3, 2]) {
          if (Math.abs(ratio - split) / split < 0.08) {
            for (let j = 0; j < i; j++) adjusted[j] *= split;
            break;
          }
          if (Math.abs(ratio - (1 / split)) / (1 / split) < 0.08) {
            for (let j = 0; j < i; j++) adjusted[j] /= split;
            break;
          }
        }
      }

      const first = adjusted[0];
      const last = adjusted[adjusted.length - 1];
      if (first > 0 && last > 0) {
        sharesChange5y = +(((last - first) / first) * 100).toFixed(1);
        sharesCagr5y = +((Math.pow(last / first, 1 / 5) - 1) * 100).toFixed(1);
      }
    }
  }

  // 7. Market Cap
  let mcap = null;
  const mcapRaw = raw(sd.marketCap);
  if (mcapRaw) {
    if (mcapRaw >= 1e12) mcap = (mcapRaw / 1e12).toFixed(2) + "T";
    else if (mcapRaw >= 1e9) mcap = (mcapRaw / 1e9).toFixed(2) + "B";
    else if (mcapRaw >= 1e6) mcap = (mcapRaw / 1e6).toFixed(2) + "M";
  }

  // 8. Hybrid Validation / Override with Official SEC EDGAR 10-K Data (for US stocks)
  let dataSource = "Yahoo Finance";
  if (secData) {
    dataSource = "SEC EDGAR (10-K) + Yahoo Finance";
    if (secData.revCagr5y != null) revCagr5y = secData.revCagr5y;
    if (secData.niCagr5y != null) niCagr5y = secData.niCagr5y;
    if (secData.margin != null) margin = secData.margin;
    if (secData.roe != null) roe = secData.roe;
    if (secData.roic != null) roic = secData.roic;
    if (secData.fcf != null) {
      fcf = secData.fcf;
      if (fcf > 0 && shares != null && activeOrdRate != null && activeOrdRate > 0) {
        fcfPayout = +(((shares * activeOrdRate) / fcf) * 100).toFixed(1);
      }
      if (fcf > 0 && shares != null && ltmTotalDivRate != null && ltmTotalDivRate > 0) {
        fcfPayoutTotal = +(((shares * ltmTotalDivRate) / fcf) * 100).toFixed(1);
      }
    }
    if (secData.sharesChange5y != null) {
      sharesChange5y = secData.sharesChange5y;
      sharesCagr5y = secData.sharesCagr5y;
    }
  }

  return {
    dataSource,
    pe,
    forwardPe,
    roe,
    roic,
    margin,
    totalDebt,
    totalCash,
    netDebt,
    ebitda,
    netDebtEbitda,
    fcf,
    fcfPayout,
    fcfPayoutTotal,
    epsPayout,
    ordDivRate,
    ordDivYield,
    ltmTotalDivRate,
    ltmTotalDivYield,
    extraDivRate,
    extraDivYield,
    revCagr5y,
    niCagr5y,
    sharesChange5y,
    sharesCagr5y,
    exDividendDate,
    mcap
  };
}

/**
 * Resolves a US stock ticker to its 10-digit SEC CIK (cached for 24 hours).
 * Returns null immediately for international tickers with exchange suffixes (e.g. .AS, .LS, .L).
 */
async function getSecCik(ticker) {
  if (!ticker) return null;
  const upper = ticker.toUpperCase();
  // Skip international exchange suffixes (.AS, .LS, .MC, .DE, .SW, .L, .PA, etc.)
  if (upper.includes(".") && !/\.(A|B|C)$/.test(upper)) {
    return null;
  }

  const now = Date.now();
  if (!cachedSecTickers || (now - cachedSecTickersTime) > 86400000) {
    const res = await fetch("https://www.sec.gov/files/company_tickers.json", {
      headers: { "User-Agent": SEC_USER_AGENT }
    });
    if (!res.ok) return null;
    const rawMap = await res.json();
    const map = {};
    for (const key in rawMap) {
      const entry = rawMap[key];
      if (entry && entry.ticker && entry.cik_str != null) {
        map[entry.ticker.toUpperCase()] = String(entry.cik_str).padStart(10, "0");
      }
    }
    cachedSecTickers = map;
    cachedSecTickersTime = now;
  }

  return cachedSecTickers[upper] || cachedSecTickers[upper.replace(".", "-")] || cachedSecTickers[upper.replace("-", ".")] || null;
}

/**
 * Extracts a deduplicated annual (10-K) XBRL series keyed by period end year,
 * keeping the most recently filed (restated / split-adjusted) figure for each year.
 */
function extractSecAnnualSeries(usGaap, tags, unit = "USD", isInstant = false) {
  const byYear = {};
  for (const tag of tags) {
    const entries = usGaap?.[tag]?.units?.[unit];
    if (!Array.isArray(entries)) continue;
    for (const x of entries) {
      if (x.form !== "10-K" || !x.end || typeof x.val !== "number") continue;
      if (!isInstant) {
        if (!x.start) continue;
        const days = (Date.parse(x.end) - Date.parse(x.start)) / 86400000;
        if (days < 300) continue;
      }
      const yr = x.end.slice(0, 4);
      const filed = x.filed || "";
      if (!byYear[yr] || filed > byYear[yr].filed) {
        byYear[yr] = { yr, end: x.end, filed, val: x.val };
      }
    }
  }
  return Object.values(byYear).sort((a, b) => a.end.localeCompare(b.end));
}

/**
 * Fetches official 10-K XBRL CompanyFacts from SEC EDGAR and computes verified fundamentals.
 */
async function fetchSecFundamentals(cik) {
  const res = await fetch(`https://data.sec.gov/api/xbrl/companyfacts/CIK${cik}.json`, {
    headers: { "User-Agent": SEC_USER_AGENT }
  });
  if (!res.ok) return null;

  const json = await res.json();
  const usGaap = json?.facts?.["us-gaap"];
  if (!usGaap) return null;

  const revSeries = extractSecAnnualSeries(usGaap, [
    "Revenues",
    "RevenueFromContractWithCustomerExcludingAssessedTax",
    "SalesRevenueNet"
  ], "USD", false).slice(-5);

  const niSeries = extractSecAnnualSeries(usGaap, [
    "NetIncomeLoss",
    "ProfitLoss"
  ], "USD", false).slice(-5);

  const opIncSeries = extractSecAnnualSeries(usGaap, [
    "OperatingIncomeLoss"
  ], "USD", false).slice(-3);

  const ocfSeries = extractSecAnnualSeries(usGaap, [
    "NetCashProvidedByUsedInOperatingActivities"
  ], "USD", false).slice(-3);

  const capexSeries = extractSecAnnualSeries(usGaap, [
    "PaymentsToAcquirePropertyPlantAndEquipment",
    "PaymentsToAcquireProductiveAssets"
  ], "USD", false).slice(-3);

  const cashSeries = extractSecAnnualSeries(usGaap, [
    "CashAndCashEquivalentsAtCarryingValue"
  ], "USD", true).slice(-2);

  const debtSeries = extractSecAnnualSeries(usGaap, [
    "LongTermDebtNoncurrent",
    "LongTermDebt"
  ], "USD", true).slice(-2);

  const equitySeries = extractSecAnnualSeries(usGaap, [
    "StockholdersEquity",
    "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"
  ], "USD", true).slice(-2);

  const taxSeries = extractSecAnnualSeries(usGaap, [
    "IncomeTaxExpenseBenefit"
  ], "USD", false).slice(-2);

  const preTaxSeries = extractSecAnnualSeries(usGaap, [
    "IncomeBeforeTax",
    "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"
  ], "USD", false).slice(-2);

  const sharesSeries = extractSecAnnualSeries(usGaap, [
    "WeightedAverageNumberOfDilutedSharesOutstanding",
    "WeightedAverageNumberOfSharesOutstandingBasic"
  ], "shares", false).slice(-5);

  let revCagr5y = null;
  if (revSeries.length >= 2) {
    const first = revSeries[0].val;
    const last = revSeries[revSeries.length - 1].val;
    const yrs = revSeries.length - 1;
    if (first > 0 && last > 0 && yrs > 0) {
      revCagr5y = +((Math.pow(last / first, 1 / yrs) - 1) * 100).toFixed(1);
    }
  }

  let niCagr5y = null;
  if (niSeries.length >= 2) {
    const first = niSeries[0].val;
    const last = niSeries[niSeries.length - 1].val;
    const yrs = niSeries.length - 1;
    if (first > 0 && last > 0 && yrs > 0) {
      niCagr5y = +((Math.pow(last / first, 1 / yrs) - 1) * 100).toFixed(1);
    }
  }

  let margin = null;
  if (opIncSeries.length > 0 && revSeries.length > 0) {
    const op = opIncSeries[opIncSeries.length - 1];
    const rev = revSeries.find(r => r.yr === op.yr) || revSeries[revSeries.length - 1];
    if (rev && rev.val > 0) {
      margin = +((op.val / rev.val) * 100).toFixed(1);
    }
  }

  let roe = null;
  if (niSeries.length > 0 && equitySeries.length > 0) {
    const ni = niSeries[niSeries.length - 1];
    const eq = equitySeries[equitySeries.length - 1];
    if (eq.val > 0) {
      roe = +((ni.val / eq.val) * 100).toFixed(1);
    }
  }

  let fcf = null;
  if (ocfSeries.length > 0) {
    const ocf = ocfSeries[ocfSeries.length - 1];
    const capex = capexSeries.find(c => c.yr === ocf.yr);
    fcf = ocf.val - (capex ? Math.abs(capex.val) : 0);
  }

  let roic = null;
  if (opIncSeries.length > 0 && equitySeries.length > 0) {
    const op = opIncSeries[opIncSeries.length - 1].val;
    const eq = equitySeries[equitySeries.length - 1].val;
    const debt = debtSeries.length > 0 ? debtSeries[debtSeries.length - 1].val : 0;
    const cash = cashSeries.length > 0 ? cashSeries[cashSeries.length - 1].val : 0;
    const invCap = eq + debt - cash;

    let taxRate = 0.21;
    if (taxSeries.length > 0 && preTaxSeries.length > 0) {
      const tx = taxSeries[taxSeries.length - 1].val;
      const pt = preTaxSeries[preTaxSeries.length - 1].val;
      if (pt > 0) {
        const calc = tx / pt;
        if (calc >= 0 && calc <= 0.45) taxRate = calc;
      }
    }

    if (invCap > 0) {
      roic = +(((op * (1 - taxRate)) / invCap) * 100).toFixed(1);
    }
  }

  let sharesChange5y = null;
  let sharesCagr5y = null;
  if (sharesSeries.length >= 2) {
    const adjusted = sharesSeries.map(s => s.val);
    for (let i = 1; i < adjusted.length; i++) {
      const ratio = adjusted[i] / adjusted[i - 1];
      for (const split of [50, 20, 15, 10, 9, 8, 7, 6, 5, 4, 3, 2]) {
        if (Math.abs(ratio - split) / split < 0.08) {
          for (let j = 0; j < i; j++) adjusted[j] *= split;
          break;
        }
        if (Math.abs(ratio - (1 / split)) / (1 / split) < 0.08) {
          for (let j = 0; j < i; j++) adjusted[j] /= split;
          break;
        }
      }
    }
    const first = adjusted[0];
    const last = adjusted[adjusted.length - 1];
    const yrs = adjusted.length - 1;
    if (first > 0 && last > 0 && yrs > 0) {
      sharesChange5y = +(((last - first) / first) * 100).toFixed(1);
      sharesCagr5y = +((Math.pow(last / first, 1 / yrs) - 1) * 100).toFixed(1);
    }
  }

  return {
    revCagr5y,
    niCagr5y,
    margin,
    roe,
    roic,
    fcf,
    sharesChange5y,
    sharesCagr5y
  };
}
