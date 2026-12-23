"""
dgi_screener.py
Automated Multi-Threaded DGI Market Screener
Scans the Western Universe (~1,000 companies across S&P 500, STOXX 600, Euronext Lisboa)
Calculates institutional 5-Pillar DGI Scores (0 - 100) and exports 'dgi_market_ranking.json'
"""

import json
import time
import os
import sys
import io
import argparse
import threading
import urllib.request
from datetime import datetime
from concurrent.futures import ThreadPoolExecutor, as_completed
import yfinance as yf

SEC_USER_AGENT = "PortfolioDGIApp samuel.amorim@gmail.com"
_SEC_CIK_MAP = None
_SEC_LOCK = threading.Lock()

def get_sec_cik_map():
    """Fetches and caches the SEC EDGAR ticker -> 10-digit CIK map."""
    global _SEC_CIK_MAP
    if _SEC_CIK_MAP is not None:
        return _SEC_CIK_MAP
    with _SEC_LOCK:
        if _SEC_CIK_MAP is not None:
            return _SEC_CIK_MAP
        try:
            req = urllib.request.Request(
                "https://www.sec.gov/files/company_tickers.json",
                headers={"User-Agent": SEC_USER_AGENT}
            )
            with urllib.request.urlopen(req, timeout=15) as r:
                raw = json.loads(r.read().decode("utf-8"))
            mapping = {}
            for entry in raw.values():
                t = entry.get("ticker")
                c = entry.get("cik_str")
                if t and c is not None:
                    mapping[t.upper()] = str(c).zfill(10)
            _SEC_CIK_MAP = mapping
        except Exception:
            _SEC_CIK_MAP = {}
    return _SEC_CIK_MAP

def _extract_sec_annual(us_gaap, tags, unit="USD", is_instant=False):
    by_year = {}
    for tag in tags:
        entries = us_gaap.get(tag, {}).get("units", {}).get(unit, [])
        for x in entries:
            if x.get("form") != "10-K" or not x.get("end") or x.get("val") is None:
                continue
            end_str = x["end"]
            if not is_instant:
                start_str = x.get("start")
                if not start_str:
                    continue
                try:
                    d1 = datetime.strptime(start_str, "%Y-%m-%d")
                    d2 = datetime.strptime(end_str, "%Y-%m-%d")
                    if (d2 - d1).days < 300:
                        continue
                except Exception:
                    continue
            yr = end_str[:4]
            filed = x.get("filed", "")
            if yr not in by_year or filed > by_year[yr][0]:
                by_year[yr] = (filed, end_str, float(x["val"]))
    return sorted([(yr, v[1], v[2]) for yr, v in by_year.items()], key=lambda t: t[1])

def fetch_sec_fundamentals(ticker):
    """Fetches official 10-K XBRL fundamentals from SEC EDGAR for US tickers."""
    cik_map = get_sec_cik_map()
    upper = ticker.upper()
    cik = cik_map.get(upper) or cik_map.get(upper.replace(".", "-")) or cik_map.get(upper.replace("-", "."))
    if not cik:
        return None
    try:
        req = urllib.request.Request(
            f"https://data.sec.gov/api/xbrl/companyfacts/CIK{cik}.json",
            headers={"User-Agent": SEC_USER_AGENT}
        )
        with urllib.request.urlopen(req, timeout=12) as r:
            data = json.loads(r.read().decode("utf-8"))
        us_gaap = data.get("facts", {}).get("us-gaap", {})
        if not us_gaap:
            return None

        rev = _extract_sec_annual(us_gaap, ["Revenues", "RevenueFromContractWithCustomerExcludingAssessedTax", "SalesRevenueNet"], "USD", False)
        op_inc = _extract_sec_annual(us_gaap, ["OperatingIncomeLoss"], "USD", False)
        ocf = _extract_sec_annual(us_gaap, ["NetCashProvidedByUsedInOperatingActivities"], "USD", False)
        capex = _extract_sec_annual(us_gaap, ["PaymentsToAcquirePropertyPlantAndEquipment", "PaymentsToAcquireProductiveAssets"], "USD", False)
        equity = _extract_sec_annual(us_gaap, ["StockholdersEquity", "StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"], "USD", True)
        debt = _extract_sec_annual(us_gaap, ["LongTermDebtNoncurrent", "LongTermDebt"], "USD", True)
        cash = _extract_sec_annual(us_gaap, ["CashAndCashEquivalentsAtCarryingValue"], "USD", True)
        tax = _extract_sec_annual(us_gaap, ["IncomeTaxExpenseBenefit"], "USD", False)
        pretax = _extract_sec_annual(us_gaap, ["IncomeBeforeTax", "IncomeLossFromContinuingOperationsBeforeIncomeTaxesExtraordinaryItemsNoncontrollingInterest"], "USD", False)

        result = {}
        if ocf:
            last_ocf = ocf[-1]
            cap_match = next((c[2] for c in capex if c[0] == last_ocf[0]), 0.0)
            result["fcf"] = last_ocf[2] - abs(cap_match)

        if op_inc and rev:
            last_op = op_inc[-1]
            rev_match = next((r[2] for r in rev if r[0] == last_op[0]), rev[-1][2])
            if rev_match > 0:
                result["margin"] = (last_op[2] / rev_match) * 100.0

        if op_inc and equity:
            eq_val = equity[-1][2]
            debt_val = debt[-1][2] if debt else 0.0
            cash_val = cash[-1][2] if cash else 0.0
            inv_cap = eq_val + debt_val - cash_val
            tax_rate = 0.21
            if tax and pretax and pretax[-1][2] > 0:
                calc_tax = tax[-1][2] / pretax[-1][2]
                if 0.0 <= calc_tax <= 0.45:
                    tax_rate = calc_tax
            if inv_cap > 0:
                result["roic"] = ((op_inc[-1][2] * (1.0 - tax_rate)) / inv_cap) * 100.0

        return result if result else None
    except Exception:
        return None

# Ensure UTF-8 output encoding for Windows terminals
if hasattr(sys.stdout, 'buffer'):
    sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')

def calculate_cagr(start_val, end_val, periods):
    if start_val is None or end_val is None:
        return None
    try:
        start_val = float(start_val)
        end_val = float(end_val)
        periods = float(periods)
        if start_val <= 0 or end_val <= 0 or periods <= 0:
            return None
        return ((end_val / start_val) ** (1.0 / periods)) - 1.0
    except Exception:
        return None

def analyze_company(item):
    ticker = item["ticker"]
    name = item.get("name", ticker)
    country = item.get("country", "")
    index_name = item.get("index", "")
    sector = item.get("sector", "")

    info = None
    stock = None
    for attempt in range(2):
        try:
            stock = yf.Ticker(ticker)
            info = stock.info
            if info and len(info) > 5:
                break
        except Exception:
            if attempt == 0:
                time.sleep(0.5)

    if not info:
        return None

    # Price and Currency
    raw_price = info.get("regularMarketPrice") or info.get("currentPrice") or info.get("previousClose")
    if not raw_price or raw_price <= 0:
        return None

    currency = info.get("currency", "USD")
    price = float(raw_price)

    # Handle UK pence (GBp) where price is in pence and dividends/financials are in pounds (GBP)
    is_uk_pence = (currency == "GBp") or (ticker.endswith(".L") and currency in ["GBP", "GBp"] and price > 100)
    if is_uk_pence:
        price = price / 100.0
        currency = "GBP"

    sym_char = "€" if currency == "EUR" else ("$" if currency == "USD" else ("£" if currency == "GBP" else f"{currency} "))

    # 1. Dividend Yield & Rate
    div_rate = info.get("dividendRate") or info.get("trailingAnnualDividendRate")
    div_yield_raw = info.get("dividendYield") or info.get("trailingAnnualDividendYield")

    if div_rate and price > 0:
        div_yield_pct = (float(div_rate) / float(price)) * 100.0
    elif div_yield_raw is not None:
        div_yield_raw = float(div_yield_raw)
        div_yield_pct = (div_yield_raw * 100.0) if (div_yield_raw < 0.25) else div_yield_raw
    else:
        div_yield_pct = 0.0

    # Fallback: if div_yield_pct is unrealistically tiny (<0.1%) but div_yield_raw exists, use div_yield_raw
    if div_yield_pct < 0.1 and div_yield_raw:
        raw_pct = (float(div_yield_raw) * 100.0) if (float(div_yield_raw) < 0.25) else float(div_yield_raw)
        if raw_pct >= 0.1:
            div_yield_pct = raw_pct

    # Skip pure non-dividend companies (< 0.1% yield) for DGI ranking
    if div_yield_pct < 0.1:
        return None

    if 2.5 <= div_yield_pct <= 6.0:
        p1 = 20.0
    elif (2.0 <= div_yield_pct < 2.5) or (6.0 < div_yield_pct <= 7.0):
        p1 = 16.0
    elif (1.5 <= div_yield_pct < 2.0) or (7.0 < div_yield_pct <= 8.5):
        p1 = 11.0
    elif (1.0 <= div_yield_pct < 1.5) or (8.5 < div_yield_pct <= 10.0):
        p1 = 6.0
    else:
        p1 = 2.0

    # Hybrid Source: Use official SEC EDGAR 10-K fundamentals for US companies
    sec_data = None
    data_source = "Yahoo Finance"
    if country == "USA" or index_name == "S&P 500":
        sec_data = fetch_sec_fundamentals(ticker)
        if sec_data:
            data_source = "SEC EDGAR (10-K) + Yahoo Finance"

    # 2. Payout Ratio on FCF & EPS
    fcf = sec_data.get("fcf") if (sec_data and sec_data.get("fcf") is not None) else info.get("freeCashflow")
    shares = info.get("sharesOutstanding")
    fcf_payout = None

    if fcf and fcf > 0 and shares and div_rate and div_rate > 0:
        fcf_payout = round(((shares * div_rate) / fcf) * 100.0, 1)

    eps_payout = round((info.get("payoutRatio") or 0.0) * 100.0, 1)
    eval_payout = fcf_payout if (fcf_payout is not None and fcf_payout > 0) else (eps_payout if eps_payout > 0 else None)

    if eval_payout is not None:
        if 0 < eval_payout <= 50.0:
            p2 = 20.0
        elif 50.0 < eval_payout <= 70.0:
            p2 = 16.0
        elif 70.0 < eval_payout <= 85.0:
            p2 = 10.0
        elif 85.0 < eval_payout <= 100.0:
            p2 = 5.0
        else:
            p2 = 0.0
    else:
        p2 = 10.0

    # 3. Solvency: Net Debt / EBITDA
    total_debt = info.get("totalDebt")
    total_cash = info.get("totalCash")
    ebitda = info.get("ebitda")
    net_debt = None
    if total_debt is not None and total_cash is not None:
        net_debt = total_debt - total_cash

    net_debt_ebitda = None
    if net_debt is not None and ebitda and ebitda > 0:
        net_debt_ebitda = round(net_debt / ebitda, 2)
    elif net_debt is not None and net_debt <= 0:
        net_debt_ebitda = 0.0

    if net_debt_ebitda is not None:
        if net_debt_ebitda <= 1.0:
            p3 = 20.0
        elif net_debt_ebitda <= 2.2:
            p3 = 16.0
        elif net_debt_ebitda <= 3.2:
            p3 = 10.0
        elif net_debt_ebitda <= 4.5:
            p3 = 5.0
        else:
            p3 = 0.0
    else:
        p3 = 12.0

    # 4. Quality: ROIC & Operating Margin
    roe = (info.get("returnOnEquity") or 0.0) * 100.0
    margin = sec_data.get("margin") if (sec_data and sec_data.get("margin") is not None) else ((info.get("operatingMargins") or 0.0) * 100.0)
    roic = sec_data.get("roic") if (sec_data and sec_data.get("roic") is not None) else (roe * 0.7 if roe > 0 else 0.0)

    roic_pts = 10.0 if roic >= 12.0 else (7.0 if roic >= 8.0 else (4.0 if roic >= 4.0 else 0.0))
    margin_pts = 10.0 if margin >= 15.0 else (7.0 if margin >= 10.0 else (4.0 if margin >= 5.0 else 0.0))
    p4 = roic_pts + margin_pts

    # 5. Dividend Growth (5Y CAGR)
    div_cagr_5y = None
    try:
        divs = stock.dividends
        if not divs.empty:
            div_series = divs.resample('YE').sum() if hasattr(divs, 'resample') else None
            if div_series is not None and len(div_series) >= 5:
                start_div = div_series.iloc[-5]
                end_div = div_series.iloc[-1]
                cagr = calculate_cagr(start_div, end_div, 4)
                if cagr is not None:
                    div_cagr_5y = round(cagr * 100.0, 1)
    except Exception:
        pass

    if div_cagr_5y is None:
        div_cagr_5y = 5.0  # conservative baseline

    if div_cagr_5y >= 8.0:
        p5 = 20.0
    elif div_cagr_5y >= 6.0:
        p5 = 16.0
    elif div_cagr_5y >= 4.0:
        p5 = 12.0
    elif div_cagr_5y >= 2.0:
        p5 = 8.0
    elif div_cagr_5y > 0.0:
        p5 = 4.0
    elif div_yield_pct >= 4.5:
        p5 = 10.0
    else:
        p5 = 0.0

    total_score = round(p1 + p2 + p3 + p4 + p5)

    if total_score >= 85:
        verdict = "Elite DGI (Dividend King)"
        badge_color = "#047857"
    elif total_score >= 70:
        verdict = "Solid DGI Quality"
        badge_color = "#15803d"
    elif total_score >= 55:
        verdict = "Moderate DGI"
        badge_color = "#d97706"
    else:
        verdict = "Weak / Caution"
        badge_color = "#dc2626"

    # Valuation Multiples
    pe = round(info.get("trailingPE"), 1) if info.get("trailingPE") else None
    fwd_pe = round(info.get("forwardPE"), 1) if info.get("forwardPE") else None

    # Market Cap Format
    mcap_val = info.get("marketCap")
    mcap_str = "—"
    if mcap_val:
        if mcap_val >= 1e12:
            mcap_str = f"{mcap_val/1e12:.2f}T"
        elif mcap_val >= 1e9:
            mcap_str = f"{mcap_val/1e9:.2f}B"
        elif mcap_val >= 1e6:
            mcap_str = f"{mcap_val/1e6:.2f}M"

    return {
        "ticker": ticker,
        "name": info.get("longName") or info.get("shortName") or name,
        "country": country,
        "index": index_name,
        "sector": info.get("sector") or sector or "General",
        "dataSource": data_source,
        "price": round(float(price), 2),
        "currency": currency,
        "symChar": sym_char,
        "mcap": mcap_str,
        "dgiScore": total_score,
        "verdict": verdict,
        "badgeColor": badge_color,
        "divYield": round(div_yield_pct, 2),
        "divRate": round(float(div_rate), 2) if div_rate else None,
        "fcfPayout": fcf_payout,
        "epsPayout": eps_payout,
        "netDebtEbitda": net_debt_ebitda,
        "roic": round(roic, 1),
        "margin": round(margin, 1),
        "divCagr5y": div_cagr_5y,
        "pe": pe,
        "forwardPe": fwd_pe,
        "pillars": {
            "p1": p1,
            "p2": p2,
            "p3": p3,
            "p4": p4,
            "p5": p5
        }
    }

def run_screener(limit=None, market=None, tickers=None):
    if not os.path.exists("dgi_universe.json"):
        import generate_dgi_universe
        generate_dgi_universe.get_universe()

    with open("dgi_universe.json", "r", encoding="utf-8") as f:
        universe = json.load(f)

    # Filter by market/index or country if requested
    if market:
        market_lower = market.strip().lower()
        if market_lower in ["europe", "europa"]:
            universe = [u for u in universe if u.get("country") != "USA"]
        else:
            universe = [
                u for u in universe 
                if market_lower in (u.get("index") or "").lower() 
                or market_lower in (u.get("country") or "").lower()
            ]

    # Filter by specific tickers if requested
    if tickers:
        ticker_set = {t.strip().upper() for t in tickers}
        universe = [u for u in universe if u.get("ticker", "").upper() in ticker_set]

    if limit:
        universe = universe[:limit]

    print(f"🚀 Starting DGI Multi-Threaded Screener across {len(universe)} companies...")
    t0 = time.time()
    results = []

    # Use max_workers=8 for safe rate-limiting on yfinance
    with ThreadPoolExecutor(max_workers=8) as executor:
        future_to_item = {executor.submit(analyze_company, item): item for item in universe}
        count = 0
        for future in as_completed(future_to_item):
            count += 1
            if count % 25 == 0 or count == len(universe):
                elapsed = time.time() - t0
                print(f"[{count}/{len(universe)}] Processed in {elapsed:.1f}s (Matches: {len(results)})")
            try:
                res = future.result()
                if res and res["dgiScore"] > 0:
                    results.append(res)
            except Exception:
                pass

    # Safety guard: do not overwrite existing rankings with an empty list if API blocked/failed
    if not results and os.path.exists("dgi_market_ranking.json"):
        print("⚠️ Warning: Screener returned 0 results. Preserving existing ranking file.")
        return

    # Merge newly scanned results into existing rankings to preserve historical data
    merged = {}
    if os.path.exists("dgi_market_ranking.json"):
        try:
            with open("dgi_market_ranking.json", "r", encoding="utf-8") as f:
                old_data = json.load(f)
                for item in old_data.get("rankings", []):
                    merged[item["ticker"]] = item
        except Exception:
            pass

    for r in results:
        merged[r["ticker"]] = r

    final_results = list(merged.values())
    # Sort descending by DGI Score, then by 5Y Dividend Growth
    final_results.sort(key=lambda x: (x["dgiScore"], x.get("divCagr5y") or 0), reverse=True)

    output_data = {
        "updatedAt": time.strftime("%Y-%m-%d %H:%M:%S UTC", time.gmtime()),
        "totalScanned": len(universe),
        "totalRanked": len(final_results),
        "eliteCount": len([r for r in final_results if r["dgiScore"] >= 85]),
        "solidCount": len([r for r in final_results if 70 <= r["dgiScore"] < 85]),
        "rankings": final_results
    }

    with open("dgi_market_ranking.json", "w", encoding="utf-8") as f:
        json.dump(output_data, f, indent=2, ensure_ascii=False)

    print(f"\n✅ Completed DGI Screener in {time.time()-t0:.1f}s!")
    print(f"Total Ranked Dividend Companies: {len(final_results)} (Newly processed: {len(results)})")
    print(f"🏆 Elite DGI (Score >= 85): {output_data['eliteCount']}")
    print(f"🟢 Solid DGI (Score 70-84): {output_data['solidCount']}")
    if final_results:
        print("\nTop 5 DGI Leaders:")
        for r in final_results[:5]:
            print(f" - {r['name']} ({r['ticker']}): Score {r['dgiScore']}/100 | Yield {r['divYield']}% | 5Y Div CAGR {r.get('divCagr5y')}%")

if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Run Western DGI Screener")
    parser.add_argument("--limit", type=int, default=None, help="Limit number of tickers to test")
    parser.add_argument("--market", type=str, default=None, help="Filter by market name (e.g. Amsterdam, PSI, STOXX)")
    parser.add_argument("--tickers", type=str, nargs="+", default=None, help="Specific tickers to scan")
    args = parser.parse_args()
    run_screener(limit=args.limit, market=args.market, tickers=args.tickers)
