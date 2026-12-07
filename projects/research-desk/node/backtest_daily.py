#!/usr/bin/env python3
"""backtest_daily.py — JNK/SPY 日线规则回放引擎（Research Desk 策略库）

只做一件事：给定对齐后的 SPY/JNK 日线与一条显式规则，产出可复算的收益曲线、
逐笔交易与峰谷/最大回撤。纯标准库、无第三方依赖、同输入同输出（确定性）。

口径（全部显式，不隐含方向语义）：
- 对齐：只取两序列共同交易日（与 catalog.daily 冻结口径一致）；比值 = JNK 收盘 / SPY 收盘。
- Z：窗口 = 截至 t（含当日）的最近 min(window, 可用点数) 个对齐点，
  均值与总体标准差（÷N，含当日）；可用点数 < min_points 时该日无信号。
- 信号在 t 日收盘计算，收益按 t→t+1 计入；不使用任何未来数据。
- side=long_ratio：日收益 = JNK 日收益 − SPY 日收益（零净敞口超额收益口径）；
  short_ratio 取相反数。equity 按日复利。
- entry_when / exit_when 必须显式声明方向（below/above）。catalog 已记录：
  旧 −1.5 阈值方向与当前 Z 定义存在数学冲突（2026-09-03），引擎不替用户隐含任何方向。
- cost_bps 在每次开仓/平仓的收盘按 (1 − cost/10000) 一次性计入（相对仓位的近似摩擦）。
- 这是日线简化回放：不检验日内规则，不构成交易信号，不构成买卖建议。

输入：--input <json 路径>
  {"series": {"SPY": [["2026-06-01", 700.1], ...], "JNK": [["2026-06-01", 94.0], ...]},
   "strategy": {"window": 252, "min_points": 120, "entry_z": -1.5, "entry_when": "below",
                "exit_z": 0.0, "exit_when": "above", "hold_days": null,
                "side": "long_ratio", "cost_bps": 0.0}}
输出：--output <json 路径>（结构见 build_output；不足 min_points 时 ok=true 但 sufficient=false）
"""
import argparse
import datetime
import json
import math
import platform
import sys


def fail(out_path, message):
    payload = {"ok": False, "error": str(message)[:500]}
    with open(out_path, "w", encoding="utf-8") as fh:
        json.dump(payload, fh, ensure_ascii=False, allow_nan=False)
    sys.exit(2)


def _valid_date(s):
    """日历真校验：格式过 + 能被 date() 解析回同一天（拒绝 2026-01-40 这类假日期，
    与 desk-core.isDate 同口径）。"""
    if not isinstance(s, str) or len(s) != 10 or s[4] != "-" or s[7] != "-":
        return False
    try:
        datetime.date(int(s[0:4]), int(s[5:7]), int(s[8:10]))
    except ValueError:
        return False
    return True


def read_series(raw, name):
    """[[date, value], ...] → [(date, float)] 升序、去重、剔除非法行。"""
    if not isinstance(raw, list):
        raise ValueError("series.%s 必须是 [[date, value], ...] 数组" % name)
    out = []
    seen = set()
    for row in raw:
        if not isinstance(row, (list, tuple)) or len(row) != 2:
            raise ValueError("series.%s 行必须是 [date, value]" % name)
        d, v = row
        if not _valid_date(d):
            raise ValueError("series.%s 日期必须是真实日历日 YYYY-MM-DD：%r" % (name, d))
        if d in seen:
            continue
        try:
            fv = float(v)
        except (TypeError, ValueError):
            raise ValueError("series.%s 值不是数字：%r" % (name, v))
        if not math.isfinite(fv) or fv <= 0:
            raise ValueError("series.%s 值必须是正有限数：%r" % (name, v))
        seen.add(d)
        out.append((d, fv))
    out.sort(key=lambda x: x[0])
    return out


def read_strategy(raw):
    if not isinstance(raw, dict):
        raise ValueError("strategy 必须是对象")
    s = dict(raw)
    s["window"] = int(s.get("window", 252))
    if not 5 <= s["window"] <= 1000:
        raise ValueError("window 必须在 5..1000")
    s["min_points"] = int(s.get("min_points", 120))
    if not 2 <= s["min_points"] <= s["window"]:
        raise ValueError("min_points 必须在 2..window")
    s["entry_z"] = float(s["entry_z"])
    s["exit_z"] = float(s.get("exit_z", 0.0))
    for key in ("entry_when", "exit_when"):
        s[key] = s.get(key) or ("below" if key == "entry_when" else "above")
        if s[key] not in ("below", "above"):
            raise ValueError("%s 必须是 below 或 above" % key)
    s["side"] = s.get("side") or "long_ratio"
    if s["side"] not in ("long_ratio", "short_ratio"):
        raise ValueError("side 必须是 long_ratio 或 short_ratio")
    hd = s.get("hold_days")
    if hd is None:
        s["hold_days"] = None            # 显式写键：下游 exit_hit 直接读取
    else:
        hd = int(hd)
        if not 1 <= hd <= 1000:
            raise ValueError("hold_days 必须在 1..1000 或 null")
        s["hold_days"] = hd
    s["cost_bps"] = float(s.get("cost_bps", 0.0))
    if not 0 <= s["cost_bps"] <= 1000:
        raise ValueError("cost_bps 必须在 0..1000")
    if not math.isfinite(s["entry_z"]) or not math.isfinite(s["exit_z"]):
        raise ValueError("阈值必须是有限数")
    return s


def drawdown(curve):
    """[{date, equity}] → 峰谷与最大回撤。峰值取「谷前最近一次触及该最高点」的日期
    （即回落起点，eq >= peak 即更新）；回撤为 0 时峰谷为 null。"""
    peak = None
    worst = 0.0
    peak_date = valley_date = recovery_date = None
    peak_value = valley_value = None
    pending_peak_date = pending_peak_value = None
    for point in curve:
        eq, d = point["equity"], point["date"]
        if pending_peak_value is None or eq >= pending_peak_value:
            pending_peak_value, pending_peak_date = eq, d
        dd = 1.0 - eq / pending_peak_value if pending_peak_value > 0 else 0.0
        if dd > worst:
            worst = dd
            peak_date, peak_value = pending_peak_date, pending_peak_value
            valley_date, valley_value = d, eq
            recovery_date = None
        elif worst > 0 and recovery_date is None and valley_date is not None and eq >= peak_value:
            recovery_date = d
    return {
        "max_drawdown": worst,
        "peak_date": peak_date,
        "peak_value": peak_value,
        "valley_date": valley_date,
        "valley_value": valley_value,
        "recovery_date": recovery_date,
    }


def baseline_curve(dates, spy):
    """基准：同窗口 SPY 单独持有（可投资口径），用于与相对仓位对照，不做信用变量声明。"""
    curve = []
    equity = 1.0
    curve.append({"date": dates[0], "equity": 1.0})
    for i in range(1, len(dates)):
        r = spy[i] / spy[i - 1] - 1.0
        equity *= 1.0 + r
        curve.append({"date": dates[i], "equity": equity})
    return curve


def ratio_z_series(dates, spy, jnk, window, min_points):
    """逐日比值与滚动 Z（含当日、总体标准差 ÷N）；点数不足时该日 z=None。"""
    ratios = [j / s for j, s in zip(jnk, spy)]
    out = []
    for i, r in enumerate(ratios):
        lo = max(0, i + 1 - window)
        seg = ratios[lo:i + 1]
        if len(seg) < min_points:
            out.append(None)
            continue
        mean = sum(seg) / len(seg)
        var = sum((x - mean) ** 2 for x in seg) / len(seg)
        sd = math.sqrt(var)
        out.append((r - mean) / sd if sd > 1e-12 else None)
    return ratios, out


def build_output(dates, spy, jnk, strat):
    ratios, zs = ratio_z_series(dates, spy, jnk, strat["window"], strat["min_points"])
    n = len(dates)
    sign = 1.0 if strat["side"] == "long_ratio" else -1.0
    cost = strat["cost_bps"] / 10000.0

    pos = 0
    entries = []           # 开仓收盘下标
    trades = []
    equity = 1.0
    curve = [{"date": dates[0], "equity": equity, "position": 0, "z": zs[0], "ratio": ratios[0]}]
    first_signal_date = None

    def entry_hit(z):
        if z is None:
            return False
        return z <= strat["entry_z"] if strat["entry_when"] == "below" else z >= strat["entry_z"]

    def exit_hit(z, i):
        if z is None:
            return False
        cond = z <= strat["exit_z"] if strat["exit_when"] == "below" else z >= strat["exit_z"]
        time_up = strat["hold_days"] is not None and (i - entries[-1]) >= strat["hold_days"]
        return cond or time_up

    for i in range(n):
        z = zs[i]
        if pos == 0 and entry_hit(z) and i < n - 1:  # 最后一天没有次日收益可计，不开仓
            pos = 1
            entries.append(i)
            equity *= 1.0 - cost
            if first_signal_date is None:
                first_signal_date = dates[i]
        elif pos == 1 and exit_hit(z, i):
            entry_i = entries[-1]
            gross = 1.0
            for k in range(entry_i + 1, i + 1):
                r = jnk[k] / jnk[k - 1] - spy[k] / spy[k - 1]
                gross *= 1.0 + sign * r
            trades.append({
                "entry_date": dates[entry_i], "exit_date": dates[i],
                "entry_z": zs[entry_i], "exit_z": z,
                "ret": gross - 1.0, "days": i - entry_i,
            })
            equity *= 1.0 - cost
            pos = 0
        if i + 1 < n:
            r = jnk[i + 1] / jnk[i] - spy[i + 1] / spy[i]
            growth = 1.0 + sign * pos * r
            equity *= growth if growth > 0 else 0.0  # 单日腿跌没：净值按 0 计，不虚造负数复利
            curve.append({"date": dates[i + 1], "equity": equity,
                          "position": pos, "z": zs[i + 1], "ratio": ratios[i + 1]})
        elif pos == 1:
            # 数据结束仍持仓：按最后收盘强平（显式口径），计为一笔交易。
            entry_i = entries[-1]
            gross = 1.0
            for k in range(entry_i + 1, n):
                r = jnk[k] / jnk[k - 1] - spy[k] / spy[k - 1]
                gross *= 1.0 + sign * r
            trades.append({
                "entry_date": dates[entry_i], "exit_date": dates[n - 1],
                "entry_z": zs[entry_i], "exit_z": zs[n - 1],
                "ret": gross - 1.0, "days": (n - 1) - entry_i, "exit_reason": "data_end",
            })
            equity *= 1.0 - cost
            pos = 0

    dd = drawdown(curve)
    wins = [t for t in trades if t["ret"] > 0]
    total = curve[-1]["equity"] - 1.0
    days_span = max(1, n - 1)
    cagr = (curve[-1]["equity"]) ** (252.0 / days_span) - 1.0 if curve[-1]["equity"] > 0 else None
    held = sum(t["days"] for t in trades)
    base_curve = baseline_curve(dates, spy)
    base_dd = drawdown(base_curve)
    base = {
        "kind": "spy_hold",
        "total_return": base_curve[-1]["equity"] - 1.0,
        "max_drawdown": base_dd["max_drawdown"],
        "peak_date": base_dd["peak_date"],
        "valley_date": base_dd["valley_date"],
    }

    return {
        "ok": True,
        "engine": "backtest_daily.py",
        "engine_meta": {"python": platform.python_version()},
        "data": {
            "aligned_days": n, "start": dates[0], "end": dates[-1],
            "sufficient": zs and any(z is not None for z in zs),
            "first_signal_date": first_signal_date,
            "note": "共同交易日对齐；比值=JNK收盘/SPY收盘；Z 含当日、总体标准差。",
        },
        "equity_curve": [{"date": p["date"], "equity": p["equity"],
                          "position": p["position"], "z": p["z"], "ratio": p["ratio"]} for p in curve],
        "trades": trades,
        "metrics": {
            "total_return": total,
            "cagr": cagr,
            "max_drawdown": dd["max_drawdown"],
            "peak_date": dd["peak_date"], "peak_value": dd["peak_value"],
            "valley_date": dd["valley_date"], "valley_value": dd["valley_value"],
            "recovery_date": dd["recovery_date"],
            "n_trades": len(trades),
            "win_rate": (len(wins) / len(trades)) if trades else None,
            "avg_trade_ret": (sum(t["ret"] for t in trades) / len(trades)) if trades else None,
            "exposure": held / days_span,
            "final_equity": curve[-1]["equity"],
        },
        "baseline": base,
        "note": "日线简化回放：收盘出信号、次日收益计入、成本按开平各计一次；"
                "零净敞口超额收益口径，不含融资与借券成本；不检验日内规则，不构成交易信号。",
    }


def sanitize(value):
    """NaN/Inf → None，保证输出是合法 JSON（JS 侧 JSON.parse 可读）。"""
    if isinstance(value, float):
        return value if math.isfinite(value) else None
    if isinstance(value, dict):
        return {k: sanitize(v) for k, v in value.items()}
    if isinstance(value, list):
        return [sanitize(v) for v in value]
    return value


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    args = ap.parse_args()
    try:
        with open(args.input, "r", encoding="utf-8") as fh:
            req = json.load(fh)
    except Exception as exc:  # noqa: BLE001 — 统一转结构化错误
        fail(args.output, "输入读取失败：%s" % exc)
        return
    try:
        spy = read_series(req.get("series", {}).get("SPY"), "SPY")
        jnk = read_series(req.get("series", {}).get("JNK"), "JNK")
        strat = read_strategy(req.get("strategy") or {})
    except ValueError as exc:
        fail(args.output, str(exc))
        return

    jmap = dict(jnk)
    dates, spy_v, jnk_v = [], [], []
    for d, v in spy:
        if d in jmap:
            dates.append(d)
            spy_v.append(v)
            jnk_v.append(jmap[d])

    if len(dates) < 3:
        fail(args.output, "共同交易日不足 3 天（实际 %d），不做回放" % len(dates))
        return

    payload = build_output(dates, spy_v, jnk_v, strat)
    with open(args.output, "w", encoding="utf-8") as fh:
        json.dump(sanitize(payload), fh, ensure_ascii=False, allow_nan=False)


if __name__ == "__main__":
    main()
