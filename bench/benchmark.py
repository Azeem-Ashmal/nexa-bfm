"""
Money in over the next 13 weeks: the engine against standard and state-of-the-art forecasting methods, all
scored on the same cases against the known truth.

Reads out/proof/moneyin.json (written by `npm run proof`): for each business, cut-off date and world, the daily
money in up to the cut-off, the calendar (weekday, Ramadan, Eid, national holidays) through the forecast
weeks, the engine's 99 quantiles for each week, 100 futures drawn from the true process for the oracle's own
forecast, and 100 more futures that every method is scored on.

Methods (all local, no outside service, CPU only):
  naive          last week repeated; ranges from the business's own past errors at each horizon
  window13       the average of the last 13 weeks; ranges the same way
  seasonalNaive  the same weeks last year (only with a year and a quarter of history)
  ets            AutoETS (statsforecast), weekly
  arima          AutoARIMA (statsforecast), weekly
  theta          AutoTheta (statsforecast), weekly
  lgbm           LightGBM quantile regression, one global model per cut-off learned across all businesses
                 (the way M5 was won): recent level, the weeks' calendar (Ramadan, Eid and holiday days in
                 each target week), horizon; target is the week's money in over the last 13 weeks' average
  engine         the BFM engine (GLM + credibility + Monte Carlo)
  ens(...)       quantile averages of the methods named
  oracle         the true process's own forecast: the best any method can do on this data

Scores: CRPS (a proper score for the whole range, in units of an average week's money in; lower is better),
coverage of the 80% range (should be 0.80), and the error of the 13-week total's median.

Usage: python3 bench/benchmark.py [out/proof/moneyin.json]   (writes out/proof/benchmark.json)
"""
import json
import sys
import time
import warnings
from collections import defaultdict

import numpy as np

warnings.filterwarnings("ignore")

LEVELS = np.arange(1, 100) / 100.0
H = 13
EVENTS = ["pre-ramadan", "ramadan", "eid-al-fitr", "eid-al-adha", "national-holiday"]


def crps(q, y):
    """CRPS from 99 quantiles q (shape [99]) for outcomes y (shape [n]); mean over y."""
    e = y[:, None] - q[None, :]
    pin = np.where(e >= 0, LEVELS * e, (LEVELS - 1) * e)
    return 2 * pin.mean(axis=1).mean()


def weekly_history(case):
    """Weekly money in ending the day before the cut-off, oldest first. Days with no statement are filled
    from the same weekday's median in the eight weeks around them."""
    y = np.array(case["dailyIn"], dtype=float)
    cov = np.array(case["covered"], dtype=bool)
    if (~cov).any():
        idx = np.where(~cov)[0]
        for i in idx:
            same = [j for j in range(i - 56, i + 57, 7) if 0 <= j < len(y) and cov[j]]
            y[i] = np.median(y[same]) if same else 0.0
    n = len(y) // 7
    y = y[len(y) - 7 * n:]
    return y.reshape(n, 7).sum(axis=1)


def week_calendar(case):
    """For every week of history and the 13 forecast weeks: the number of days of each event."""
    ev = case["events"]
    hist_days = len(case["dailyIn"])
    n_hist = hist_days // 7
    start = hist_days - 7 * n_hist
    out = []
    for w in range(n_hist + H):
        a = start + 7 * w
        days = ev[a:a + 7]
        out.append([sum(1 for d in days if d == e) for e in EVENTS])
    return np.array(out, dtype=float)


def empirical_ranges(hist, point_fn, horizon_points):
    """Ranges from the method's own past errors: re-run the point method at past origins, collect the
    log-ratio of actual to forecast at each horizon, and apply its quantiles to today's point forecast."""
    n = len(hist)
    errs = defaultdict(list)
    for o in range(max(13, n - 40), n - 1):
        pts = point_fn(hist[:o])
        for h in range(min(H, n - o)):
            if pts[h] > 0 and hist[o + h] > 0:
                errs[h].append(np.log(hist[o + h] / pts[h]))
    qs = []
    for h in range(H):
        e = np.array(errs.get(h) or errs.get(max(errs.keys(), default=0)) or [0.0])
        if len(e) < 5:
            # too few past errors at this horizon: borrow all horizons, widened by sqrt of horizon
            e = np.concatenate([np.array(v) for v in errs.values()]) if errs else np.array([0.0])
        qs.append(horizon_points[h] * np.exp(np.quantile(e, LEVELS)))
    return np.array(qs)


def m_naive(hist):
    f = lambda x: np.repeat(x[-1], H)
    return empirical_ranges(hist, f, f(hist))


def m_window13(hist):
    f = lambda x: np.repeat(x[-13:].mean(), H)
    return empirical_ranges(hist, f, f(hist))


def m_seasonal(hist):
    if len(hist) < 52 + H:
        return None
    f = lambda x: x[-52:-52 + H] if len(x) >= 52 + H else np.repeat(x[-1], H)
    return empirical_ranges(hist, f, f(hist))


def statsforecast_models(hist):
    import pandas as pd
    from statsforecast import StatsForecast
    from statsforecast.models import AutoARIMA, AutoETS, AutoTheta

    df = pd.DataFrame({"unique_id": "x", "ds": np.arange(len(hist)), "y": hist})
    levels = list(range(2, 100, 2))
    sf = StatsForecast(models=[AutoETS(season_length=1), AutoARIMA(season_length=1), AutoTheta(season_length=1)], freq=1)
    fc = sf.forecast(df=df, h=H, level=levels)
    out = {}
    for name, col in [("ets", "AutoETS"), ("arima", "AutoARIMA"), ("theta", "AutoTheta")]:
        q = np.zeros((H, 99))
        for i, lv in enumerate(LEVELS):
            if abs(lv - 0.5) < 1e-9:
                q[:, i] = fc[col].values
            elif lv < 0.5:
                q[:, i] = fc[f"{col}-lo-{int(round((1 - 2 * lv) * 100))}"].values
            else:
                q[:, i] = fc[f"{col}-hi-{int(round((2 * lv - 1) * 100))}"].values
        out[name] = np.maximum(0, np.sort(q, axis=1))
    return out


LGBM_Q = [0.02, 0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95, 0.98]


def lgbm_features(hist, cal, o, h):
    """Features at origin o (forecast made after week o-1) for target week o+h."""
    base = hist[o - 13:o].mean()
    return [
        h,
        hist[o - 1] / base, hist[o - 4:o].mean() / base, hist[o - 26:o].mean() / base if o >= 26 else 1.0,
        (hist[o - 13:o].std() / base) if base > 0 else 0.0,
        *cal[o + h], *(cal[o - 52 + h] if o - 52 + h >= 0 else np.zeros(len(EVENTS))),
        (hist[o - 52 + h] / base) if o - 52 + h >= 0 else np.nan,
    ], base


def m_lgbm_group(cases):
    """One global LightGBM per cut-off and world, trained on every business's history before the cut-off."""
    import lightgbm as lgb

    X, Y = [], []
    prepared = []
    for c in cases:
        hist = weekly_history(c)
        cal = week_calendar(c)
        prepared.append((hist, cal))
        n = len(hist)
        for o in range(26, n):
            for h in range(H):
                if o + h >= n:
                    break
                f, base = lgbm_features(hist, cal, o, h)
                if base <= 0:
                    continue
                X.append(f)
                Y.append(hist[o + h] / base)
    X, Y = np.array(X), np.array(Y)
    models = {}
    for q in LGBM_Q:
        mdl = lgb.LGBMRegressor(objective="quantile", alpha=q, n_estimators=300, learning_rate=0.05, num_leaves=15,
                                min_child_samples=20, subsample=0.8, subsample_freq=1, colsample_bytree=0.9, verbose=-1)
        mdl.fit(X, Y)
        models[q] = mdl
    out = []
    for hist, cal in prepared:
        n = len(hist)
        F, bases = [], []
        for h in range(H):
            f, base = lgbm_features(hist, cal, n, h)
            F.append(f)
            bases.append(base)
        F = np.array(F)
        qs = np.column_stack([models[q].predict(F) for q in LGBM_Q])
        qs = np.sort(qs, axis=1) * np.array(bases)[:, None]
        # interpolate to 99 levels, flat beyond the outer quantiles
        full = np.array([np.interp(LEVELS, LGBM_Q, row) for row in qs])
        out.append(np.maximum(0, full))
    return out


def score(q, outcomes, scale):
    c = np.mean([crps(q[w], outcomes[:, w]) for w in range(H)]) / scale
    lo, hi = q[:, 9], q[:, 89]
    inside = ((outcomes >= lo[None, :]) & (outcomes <= hi[None, :])).mean()
    total_med = q[:, 49].sum()
    true_med = np.median(outcomes.sum(axis=1))
    return c, inside, abs(total_med - true_med) / true_med


def main():
    path = sys.argv[1] if len(sys.argv) > 1 else "out/proof/moneyin.json"
    cases = json.load(open(path))
    t0 = time.time()
    groups = defaultdict(list)
    for c in cases:
        groups[(c["variant"], c["cutoff"])].append(c)
    lgbm_by_case = {}
    for key, cs in groups.items():
        for c, q in zip(cs, m_lgbm_group(cs)):
            lgbm_by_case[id(c)] = q

    rows = []
    for c in cases:
        hist = weekly_history(c)
        outcomes = np.array(c["outcomes"], dtype=float)
        oracle = np.array(c["oracleForecast"], dtype=float)
        f = {
            "engine": np.array(c["engine"], dtype=float),
            "oracle": np.quantile(oracle, LEVELS, axis=0).T,
            "naive": m_naive(hist),
            "window13": m_window13(hist),
            "lgbm": lgbm_by_case[id(c)],
        }
        s = m_seasonal(hist)
        if s is not None:
            f["seasonalNaive"] = s
        f.update(statsforecast_models(hist))
        f["ens(engine,lgbm)"] = (f["engine"] + f["lgbm"]) / 2
        f["ens(engine,ets,lgbm)"] = (f["engine"] + f["ets"] + f["lgbm"]) / 3
        f["ens(ets,arima,theta)"] = (f["ets"] + f["arima"] + f["theta"]) / 3
        scale = c["scale"]
        for name, q in f.items():
            cr, cov, med = score(q, outcomes, scale)
            rows.append({"variant": c["variant"], "id": c["id"], "cutoff": c["cutoff"], "method": name, "crps": cr, "cover80": cov, "median13Err": med})

    summary = {}
    variants = sorted({r["variant"] for r in rows}, key=lambda v: ["base", "fatTails", "randomWalk", "recentBreak", "payerLoss"].index(v))
    methods = sorted({r["method"] for r in rows})
    for v in variants:
        summary[v] = {}
        for m in methods:
            rs = [r for r in rows if r["variant"] == v and r["method"] == m]
            if not rs:
                continue
            summary[v][m] = {
                "cases": len(rs),
                "crps": round(float(np.mean([r["crps"] for r in rs])), 4),
                "cover80": round(float(np.mean([r["cover80"] for r in rs])), 3),
                "median13Err": round(float(np.median([r["median13Err"] for r in rs])), 4),
            }
    # head to head: the share of cases where each method beats the engine on CRPS
    wins = {}
    for v in variants:
        wins[v] = {}
        eng = {(r["id"], r["cutoff"]): r["crps"] for r in rows if r["variant"] == v and r["method"] == "engine"}
        for m in methods:
            rs = [r for r in rows if r["variant"] == v and r["method"] == m]
            if rs and m != "engine":
                wins[v][m] = round(float(np.mean([r["crps"] < eng[(r["id"], r["cutoff"])] for r in rs])), 3)
    json.dump({"summary": summary, "beatsEngine": wins, "rows": rows}, open("out/proof/benchmark.json", "w"), indent=1)

    for v in variants:
        print(f"\n== {v}")
        print(f"{'method':24s} {'CRPS':>7s} {'vs engine':>9s} {'80% cover':>9s} {'13w median err':>14s}")
        e = summary[v]["engine"]["crps"]
        o = summary[v]["oracle"]["crps"]
        for m, s in sorted(summary[v].items(), key=lambda kv: kv[1]["crps"]):
            print(f"{m:24s} {s['crps']:7.4f} {s['crps'] / e - 1:+9.1%} {s['cover80']:9.3f} {s['median13Err']:14.4f}")
        print(f"(oracle is the floor: engine sits {e / o - 1:+.0%} above it)")
    print(f"\n{len(cases)} cases, {time.time() - t0:.0f} s")


if __name__ == "__main__":
    main()
