#!/usr/bin/env python3
"""backtest_wf.py — SPY–JNK 日内 walk-forward 回测（Research Desk 策略库）

来源：Murphy 的 spy_jnk_backtest_lab.zip（2026-09-04）backtest.py，逐函数保留原计算逻辑，
不改动模型骨架（EWLS 动态 beta、Fair SPY、Gap Z、JNK 企稳确认、按日 walk-forward、
领先滞后、随机审计）。本文件的改动只有三处，都不触碰计算：
1. 头部来源与口径注释；
2. --start/--end 固定输入范围：日内数据按日期过滤到 [start, end]，
   日线只过滤到 ≤ end（保留此前全部历史供 EWLS beta 使用，防止用范围外未来日线）；
3. summary 输出前 NaN/Inf → None（原版直接 json.dumps 会写出非法 JSON，
   JS 侧 JSON.parse 失败），并支持 --json-out 落盘。

口径红线（沿用原包）：只有 walk_forward.csv 是样本外证据；不要从训练内/网格搜索结果宣称胜率。
"""
from __future__ import annotations
import argparse, itertools, json, math
from pathlib import Path
import numpy as np
import pandas as pd

EPS = 1e-12
NY = "America/New_York"

def load_daily(path, end=None):
    d = pd.read_csv(path)
    d["date"] = pd.to_datetime(d["date"])
    d = d.sort_values("date")
    if end is not None:
        d = d[d["date"] <= pd.Timestamp(end)]
    d["r_spy"] = np.log(d["SPY"]/d["SPY"].shift(1))
    d["r_jnk"] = np.log(d["JNK_ADJ"]/d["JNK_ADJ"].shift(1))
    return d.dropna().reset_index(drop=True)

def load_intra(path, start=None, end=None):
    x = pd.read_csv(path)
    x["timestamp"] = pd.to_datetime(x["timestamp"], utc=True).dt.tz_convert(NY)
    x = x.sort_values("timestamp").dropna(subset=["SPY","JNK"])
    x["date"] = x["timestamp"].dt.date.astype(str)
    if start is not None:
        x = x[x["date"] >= str(start)]
    if end is not None:
        x = x[x["date"] <= str(end)]
    return x

def ew_beta(daily, asof_date, half_life, min_obs=20):
    h = daily[daily["date"] < pd.Timestamp(asof_date)]
    if len(h) < min_obs:
        return np.nan
    age = np.arange(len(h)-1, -1, -1)
    w = 0.5**(age/half_life)
    x, y = h["r_jnk"].to_numpy(), h["r_spy"].to_numpy()
    return float(np.sum(w*x*y)/(np.sum(w*x*x)+EPS))

def build_day(g, beta, bar_min):
    x = g.set_index("timestamp")[["SPY","JNK"]].resample(f"{bar_min}min").last().dropna().reset_index()
    if len(x) < 12:
        return x
    a_spy, a_jnk = x["SPY"].iloc[0], x["JNK"].iloc[0]
    x["r_spy_anchor"] = np.log(x["SPY"]/a_spy)
    x["r_jnk_anchor"] = np.log(x["JNK"]/a_jnk)
    x["fair_spy"] = a_spy*np.exp(beta*x["r_jnk_anchor"])
    x["gap_bps"] = 10000*np.log(x["SPY"]/x["fair_spy"])
    x["spy_ret"] = np.log(x["SPY"]/x["SPY"].shift(1))
    x["jnk_ret"] = np.log(x["JNK"]/x["JNK"].shift(1))
    k15, k30 = max(1,round(15/bar_min)), max(2,round(30/bar_min))
    x["spy_15m_bps"] = 10000*np.log(x["SPY"]/x["SPY"].shift(k15))
    x["jnk_15m_bps"] = 10000*np.log(x["JNK"]/x["JNK"].shift(k15))
    x["jnk_low_30m"] = x["JNK"].rolling(k30,min_periods=2).min()
    x["jnk_high_30m"] = x["JNK"].rolling(k30,min_periods=2).max()
    x["jnk_recovery_bps"] = 10000*np.log(x["JNK"]/x["jnk_low_30m"])
    x["jnk_pullback_bps"] = 10000*np.log(x["JNK"]/x["jnk_high_30m"])
    return x

def add_events(x,p):
    x = x.copy()
    mu = x["gap_bps"].expanding(min_periods=10).mean()
    sd = x["gap_bps"].expanding(min_periods=10).std(ddof=0)
    x["gap_z"] = (x["gap_bps"]-mu)/(sd+EPS)
    hb = max(1, round(p["hold_min"]/p["bar_min"]))
    mem = max(1, round(30/p["bar_min"]))
    x["jnk_hold_up"] = (x["jnk_ret"]>=0).astype(float).rolling(hb,min_periods=hb).mean()
    x["jnk_hold_dn"] = (x["jnk_ret"]<=0).astype(float).rolling(hb,min_periods=hb).mean()
    both_sell = (x["spy_15m_bps"]<=p["spy_selloff_bps"]) & (x["jnk_15m_bps"]<=p["jnk_selloff_bps"])
    both_rally = (x["spy_15m_bps"]>=abs(p["spy_selloff_bps"])) & (x["jnk_15m_bps"]>=abs(p["jnk_selloff_bps"]))
    recent_sell = both_sell.rolling(mem,min_periods=1).max().astype(bool)
    recent_rally = both_rally.rolling(mem,min_periods=1).max().astype(bool)
    stabilize = recent_sell & (x["jnk_recovery_bps"]>=p["jnk_recovery_bps"]) & (x["jnk_hold_up"]>=p["hold_ratio"]) & (x["spy_15m_bps"]<=0)
    weaken = recent_rally & (x["jnk_pullback_bps"]<=-p["jnk_recovery_bps"]) & (x["jnk_hold_dn"]>=p["hold_ratio"]) & (x["spy_15m_bps"]>=0)
    x["bull"] = stabilize & (x["gap_z"]<=-p["gap_z_entry"])
    x["bear"] = weaken & (x["gap_z"]>=p["gap_z_entry"])
    for h in [5,10,15,30]:
        k = max(1,round(h/p["bar_min"]))
        x[f"fwd_{h}m_bps"] = 10000*np.log(x["SPY"].shift(-k)/x["SPY"])
    return x

def params_grid():
    vals = {
        "bar_min":[3,5,10], "half_life":[3,5,7,10],
        "gap_z_entry":[1.0,1.25,1.5,1.75,2.0],
        "jnk_recovery_bps":[2,3,4,5,7],
        "hold_min":[10,15,20], "hold_ratio":[2/3,1.0],
        "spy_selloff_bps":[-8,-12,-16,-20],
        "jnk_selloff_bps":[-2,-3,-4,-5],
    }
    keys=list(vals)
    for combo in itertools.product(*[vals[k] for k in keys]):
        yield dict(zip(keys,combo))

def sample_grid(n,seed):
    allp=list(params_grid())
    rng=np.random.default_rng(seed)
    if n < len(allp):
        idx=rng.choice(len(allp),size=n,replace=False)
        return [allp[i] for i in idx]
    return allp

def build_cache(daily,intra,dates,p):
    beta={d:ew_beta(daily,d,p["half_life"]) for d in dates}
    frames={}
    for day,g in intra.groupby("date"):
        b=beta.get(day,np.nan)
        if np.isfinite(b):
            frames[day]=build_day(g,b,p["bar_min"])
    return frames

def score(frames,p,horizon=15):
    signed=[]
    for x in frames:
        if x.empty: continue
        e=add_events(x,p)
        signed.extend(e.loc[e["bull"],f"fwd_{horizon}m_bps"].dropna().tolist())
        signed.extend((-e.loc[e["bear"],f"fwd_{horizon}m_bps"]).dropna().tolist())
    s=pd.Series(signed,dtype=float)
    if len(s)==0:
        return {"n":0,"win_rate":np.nan,"mean_bps":np.nan,"median_bps":np.nan}
    return {
        "n":int(len(s)), "win_rate":float((s>0).mean()),
        "mean_bps":float(s.mean()), "median_bps":float(s.median()),
        "q10":float(s.quantile(.10)), "q90":float(s.quantile(.90)),
    }

def walk_forward(daily,intra,plist,train_days=15,horizon=15,min_events=10):
    dates=sorted(intra["date"].unique())
    cache={}
    rows=[]
    for i in range(train_days,len(dates)):
        test_day=dates[i]
        train_set=dates[max(0,i-train_days):i]
        best=None
        for p in plist:
            key=(p["bar_min"],p["half_life"])
            if key not in cache:
                cache[key]=build_cache(daily,intra,dates,p)
            fr=cache[key]
            sc=score([fr[d] for d in train_set if d in fr],p,horizon)
            if sc["n"]<min_events or not np.isfinite(sc["win_rate"]): continue
            objective=sc["win_rate"]-0.20/math.sqrt(sc["n"])+0.002*np.clip(sc["mean_bps"],-20,20)
            if best is None or objective>best["objective"]:
                best={"p":p,"train":sc,"objective":objective}
        if best is None: continue
        fr=cache[(best["p"]["bar_min"],best["p"]["half_life"])]
        if test_day not in fr: continue
        te=score([fr[test_day]],best["p"],horizon)
        rows.append({
            "test_day":test_day, "params":json.dumps(best["p"],sort_keys=True),
            "train_n":best["train"]["n"], "train_win_rate":best["train"]["win_rate"],
            "test_n":te["n"], "test_win_rate":te["win_rate"], "test_mean_bps":te["mean_bps"]
        })
    return pd.DataFrame(rows)

def lead_lag(daily,intra,half_life=7,bar_min=5,max_lag=6):
    dates=sorted(intra["date"].unique())
    p={"half_life":half_life,"bar_min":bar_min}
    fr=build_cache(daily,intra,dates,p)
    rows=[]
    for lag in range(max_lag+1):
        a,b,c,d=[],[],[],[]
        for day,x in fr.items():
            if x.empty: continue
            beta=ew_beta(daily,day,half_life)
            credit_resid=x["jnk_ret"]-x["spy_ret"]/max(abs(beta),EPS)
            spy_future=x["spy_ret"].shift(-lag)
            jnk_future=x["jnk_ret"].shift(-lag)
            m=credit_resid.notna()&spy_future.notna()
            a+=credit_resid[m].tolist(); b+=spy_future[m].tolist()
            m2=x["spy_ret"].notna()&jnk_future.notna()
            c+=x.loc[m2,"spy_ret"].tolist(); d+=jnk_future[m2].tolist()
        rows.append({
            "lag_min":lag*bar_min,
            "corr_credit_now_to_future_spy":np.corrcoef(a,b)[0,1] if len(a)>5 else np.nan,
            "corr_spy_now_to_future_jnk":np.corrcoef(c,d)[0,1] if len(c)>5 else np.nan,
            "n1":len(a),"n2":len(c)
        })
    return pd.DataFrame(rows)

def random_audit(daily,intra,p,n=200,seed=42):
    dates=sorted(intra["date"].unique())
    fr=build_cache(daily,intra,dates,p)
    rows=[]
    for day,x in fr.items():
        if x.empty: continue
        e=add_events(x,p)
        for _,r in e.dropna(subset=["gap_z","fwd_15m_bps"]).iterrows():
            rows.append({
                "date":day,"timestamp":r["timestamp"],"SPY":r["SPY"],"JNK":r["JNK"],
                "fair_spy":r["fair_spy"],"gap_z":r["gap_z"],
                "jnk_recovery_bps":r["jnk_recovery_bps"],
                "bull":bool(r["bull"]),"bear":bool(r["bear"]),
                "fwd_15m_bps":r["fwd_15m_bps"]
            })
    z=pd.DataFrame(rows)
    if z.empty:return z
    rng=np.random.default_rng(seed)
    return z.iloc[rng.choice(len(z),size=min(n,len(z)),replace=False)].sort_values("timestamp")

def _sanitized(obj):
    """NaN/Inf → None：原版 json.dumps 会写出 NaN，JS JSON.parse 直接失败。"""
    if isinstance(obj, dict):
        return {k: _sanitized(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_sanitized(v) for v in obj]
    if isinstance(obj, float) and not math.isfinite(obj):
        return None
    return obj

def main():
    ap=argparse.ArgumentParser()
    ap.add_argument("--daily",required=True)
    ap.add_argument("--intraday",required=True)
    ap.add_argument("--outdir",default="results")
    ap.add_argument("--train-days",type=int,default=15)
    ap.add_argument("--max-combos",type=int,default=800)
    ap.add_argument("--seed",type=int,default=42)
    ap.add_argument("--start",default=None,help="固定输入范围起点（YYYY-MM-DD，含），作用于日内数据")
    ap.add_argument("--end",default=None,help="固定输入范围终点（YYYY-MM-DD，含）；日线同时只保留 ≤ end")
    ap.add_argument("--json-out",default=None,help="summary 另存为合法 JSON（NaN→None）的路径")
    args=ap.parse_args()
    out=Path(args.outdir);out.mkdir(parents=True,exist_ok=True)
    daily,intra=load_daily(args.daily,end=args.end),load_intra(args.intraday,start=args.start,end=args.end)
    if intra.empty:
        summary={"ok":False,"error":"固定范围过滤后日内数据为空（start/end 与数据不匹配？）"}
        (out/"summary.json").write_text(json.dumps(summary,indent=2),encoding="utf-8")
        print(json.dumps(summary,indent=2))
        return
    plist=sample_grid(args.max_combos,args.seed)

    wf=walk_forward(daily,intra,plist,args.train_days)
    wf.to_csv(out/"walk_forward.csv",index=False)

    if len(wf):
        valid=wf[wf["test_n"]>0]
        n=int(valid["test_n"].sum())
        oos_wr=float(np.nansum(valid["test_win_rate"]*valid["test_n"])/max(n,1))
        oos_mean=float(np.nansum(valid["test_mean_bps"]*valid["test_n"])/max(n,1))
        modep=json.loads(wf["params"].mode().iloc[0])
    else:
        n,oos_wr,oos_mean=0,np.nan,np.nan
        modep={"bar_min":5,"half_life":7,"gap_z_entry":1.5,"jnk_recovery_bps":3,
               "hold_min":15,"hold_ratio":2/3,"spy_selloff_bps":-12,"jnk_selloff_bps":-3}

    random_audit(daily,intra,modep,seed=args.seed).to_csv(out/"random_samples.csv",index=False)
    lead_lag(daily,intra,modep["half_life"],modep["bar_min"]).to_csv(out/"lead_lag.csv",index=False)

    summary={
        "ok": True,
        "engine": "backtest_wf.py",
        "range": {"start":args.start,"end":args.end},
        "train_days":args.train_days,"max_combos":args.max_combos,"seed":args.seed,
        "intraday_days":int(intra["date"].nunique()),"intraday_rows":int(len(intra)),
        "daily_rows":int(len(daily)),
        "oos_day_n":int(len(wf)),"oos_event_n":n,
        "oos_weighted_win_rate":oos_wr,
        "oos_weighted_mean_signed_bps":oos_mean,
        "most_frequent_selected_params":modep,
        "warning":"Only walk-forward results should be treated as out-of-sample evidence.",
        "provenance":"adapted from spy_jnk_backtest_lab.zip backtest.py (2026-09-04); computation unchanged",
    }
    summary=_sanitized(summary)
    (out/"summary.json").write_text(json.dumps(summary,indent=2),encoding="utf-8")
    if args.json_out:
        Path(args.json_out).write_text(json.dumps(summary,indent=2),encoding="utf-8")
    print(json.dumps(summary,indent=2))

if __name__=="__main__":
    main()
