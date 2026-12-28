"""独立对账。运行 python audit_fixed.py 结果目录，仅用 Python 标准库。

由逐笔成交重建分方向股数、可卖量、现金、股息和收盘权益。
从 fixed_full 反推日收盘，与本地原行情的日期和收盘价摘要比对。
满额组允许超出现金和持股数，fractional 组按方向检查可卖量、回补准备金与现金。
无需分钟行情。此脚本不重新产生信号，不核验未成交信号或分钟成交量。
"""
import argparse
import csv
import hashlib
import json
from collections import Counter, defaultdict
from decimal import Decimal as D, ROUND_HALF_UP
from pathlib import Path

START = D(200000)
RATE = D("0.001")
MODES = {"new": (140000, 60000), "native": (140000, 60000), "old": (100000, 100000),
         "full": (200000, 0), "hold14": (140000, 0), "hold10": (100000, 0), "cash": (0, 0)}
# 2025-12-26 及以后 242 个交易日。摘要输入为 YYYY-MM-DD,收盘价（两位小数），
# 各行以 LF 连接，无末尾换行，价格来自各原始 NPZ 的 daily_close。
CLOSE_SHA = {
    "002371": "1db4f9c9db4bd30aa60e1516c9f296ef461ef5094252cf3cf1457e69c0c9fcd4",
    "300308": "3df303dde4acfb3a004878e73a2a4aa2817e2a9a810662e5cd03584658aa2a62",
    "300476": "acac839698edf3635aba2f45c1117df8f37e04696300a99e76695bb77f2ba41f",
    "603986": "f6e8a3e01c3ffe5ea63303bbbc72f6feb1c103e59eb212a6caba963c4571e449",
    "688361": "a1bb3f094c97cd27fdfeb75dba8e7ffeeb92cfb19244cfaf4ce5beac744c8f5e",
}
# 税前每股现金股息。差异化分红的除息参考价另用公告调整额。
DIV = {"002371": {"2026-07-03": D(".762")}, "603986": {"2026-05-26": D(".75")},
       "300308": {"2026-04-30": D(1), "2026-10-12": D("1.2")},
       "300476": {"2026-04-15": D("1.9949377")}, "688361": {}}
ADJUST = {("300308", "2026-10-12"): D("1.1939172"), ("300476", "2026-04-15"): D("1.9944405")}
BARS = [f"{i//60:02d}:{i%60:02d}" for i in (*range(571, 691), *range(781, 901))]


def read_csv(path):
    with path.open(encoding="utf-8-sig", newline="") as src:
        return list(csv.DictReader(src))


def check(ok, where):
    if not ok:
        raise ValueError(f"核验失败 {where}")


def cents(x):
    return x.quantize(D(".01"), rounding=ROUND_HALF_UP)


def closes(code, p0, curve):
    dates = [x["date"] for x in curve]
    check(len(dates) == 242 and dates == sorted(set(dates)), (code, "交易日"))
    income = D(0)
    prices = {}
    lines = [f"2025-12-26,{p0:.2f}"]
    for row in curve:
        day = row["date"]
        income += DIV[code].get(day, 0)
        close = cents(D(row["fixed_full"]) * p0 / START - income)
        check(close > 0, (code, day, "反推收盘价"))
        prices[day] = close
        lines.append(f"{day},{close:.2f}")
    digest = hashlib.sha256("\n".join(lines).encode("ascii")).hexdigest()
    check(digest == CLOSE_SHA[code], (code, "日线与原行情不符"))
    return prices


# 日权益、交易金额输出至小数点后 8 位，数量至 12 位。
EPS = D("1e-14")


def match(actual, expected, where, tol=D("5.1e-9")):
    check(abs(D(actual) - expected) <= tol, (where, actual, expected))


def ledger(model, code, mode, stats, rows, curve, prices, p0):
    strict = model == "fractional"
    base, target = map(D, MODES[mode])
    label = (code, model, mode)
    q0 = base / p0
    keys = [1, -1] if mode == "new" else [0]
    pool = q0 / len(keys)
    held = dict.fromkeys(keys, pool)
    cash = low = START - base
    top = START
    dd = income = fees = profit = total = sum_rates = D(0)
    events = defaultdict(list)
    counts, active = Counter(), {}
    cuts = capped_qty = capped_cash = 0
    for i, t in enumerate(rows):
        side = {"FWD": 1, "REV": -1}[t["side"]]
        check(target and (mode != "native" or side == 1), (label, i, "方向"))
        counts[side] += 1
        day, bar = t["signal"].split()
        check("09:45" <= bar <= "14:30" and t["entry"] == day + " " + BARS[BARS.index(bar)+1]
              and t["entry"] < t["exit"], (label, i, "信号或成交时间"))
        for opening, col in enumerate(("exit", "entry")):
            d, hm = t[col].split()
            check(d in prices and hm in BARS, (label, d, hm))
            events[d].append((hm, opening, i, side, D(t[col + "_px"])))
    prev = p0
    for row in curve:
        day = row["date"]
        entered = set()
        available = held.copy()
        per = DIV[code].get(day, D(0))
        pay = sum(held.values()) * per
        income += pay
        cash += pay
        ref = cents(prev - ADJUST.get((code, day), per))
        spread = D(".2") if code.startswith(("30", "68")) else D(".1")
        upper, lower = cents(ref * (1 + spread)), cents(ref * (1 - spread))
        # 同一分钟先平仓，再开仓。期末权益含在途持仓的市价变化。
        for hm, opening, i, s, px in sorted(events[day]):
            k = s if mode == "new" else 0
            t = rows[i]
            where = (label, day, hm, i)
            buying = (s == 1) == bool(opening)
            check(px == cents(px) and (lower <= px < upper if buying else lower < px <= upper),
                  (where, "涨跌停"))
            if opening:
                check(k not in active and s not in entered, (where, "重复开仓"))
                entered.add(s)
                reserve = sum(q * upper for _, q, side in active.values() if side < 0)
                free = max(0, cash - reserve)
                cost = px * (1 + RATE) if s > 0 else upper - px * (1 - RATE)
                funded = free / cost
                desired = target / px
                q = min(desired, available[k], funded) if strict else desired
                check(q > 0, (where, "零成交"))
                match(t["shares"], q, where, D("5.1e-13"))
                amount = q * px
                fee = amount * RATE
                match(t["amount"], amount, where)
                match(t["fee"], fee, where)
                capped_qty += int(available[k] + EPS < desired)
                capped_cash += int(funded + EPS < desired)
                cuts += int(q + EPS < desired)
                active[k] = (i, q, s)
                total += amount
                fees += fee
                cash -= fee
                delta = q * s
            else:
                j, q, side = active.pop(k)
                check((j, side) == (i, s), (where, "配对"))
                delta = -q * s
                div = sum(v for d, v in DIV[code].items() if t["entry"][:10] < d <= day)
                start_px = D(t["entry_px"])
                rate = s * (px - start_px + div) / start_px - RATE
                net = q * start_px * rate
                match(t["dividend_change"], q * s * div, where)
                match(t["net_cny"], net, where)
                profit += net
                sum_rates += rate
            held[k] += delta
            available[k] += min(0, delta)
            cash -= px * delta
            low = min(low, cash)
            if strict:
                check(cash >= -EPS and -EPS <= available[k] <= held[k] + EPS, (where, "现金或 T+1"))
                if opening:
                    required = sum(q * upper for _, q, side in active.values() if side < 0)
                    check(cash + EPS >= required, (where, "回补准备金"))
        prev = prices[day]
        equity = cash + sum(held.values()) * prev
        match(row[model + "_" + mode], equity, (label, day, "收盘权益"))
        top = max(top, equity)
        dd = min(dd, equity / top - 1)
    check(not active and all(abs(x-pool) < EPS for x in held.values()), (label, "未恢复底仓"))
    base_div = q0 * sum(DIV[code].values())
    passive = (prev - p0 + sum(DIV[code].values())) / p0
    match(equity, START + base * passive + profit, (label, "损益归因"))
    n = len(rows)
    expected = dict(base=base, target=target, qty=q0, p0=p0, p1=prev, trades=n,
                    fwd=counts[1], rev=counts[-1], cut=cuts, fees=fees, dividend=income,
                    baseDividend=base_div, basePnl=base*passive, pnl=profit, value=equity,
                    minimumCash=low, ret=equity/START-1, dd=dd, meanNet=sum_rates/n if n else 0,
                    sumNet=sum_rates, tReturn=profit/target if target else 0,
                    tExcess=profit/target-passive if target else 0, avgAmount=total/n if n else 0,
                    cashLimited=capped_cash, shareLimited=capped_qty)
    for k, v in expected.items():
        match(stats[k], v, (label, k), D("1e-10"))


def main(root):
    report = json.loads((root / "report.json").read_text(encoding="utf-8"), parse_float=D)
    check(report["capital"] == START and report["fee"] == RATE, "本金或费率")
    summary = read_csv(root / "summary.csv")
    stats = {(s["model"], s["code"], s["mode"]): s for s in summary}
    groups = {"fixed": "rows", "fractional": "fractional"}
    keys = {(c, m) for c in CLOSE_SHA for m in MODES}
    check(len(summary) == len(stats) == len(keys)*len(groups), "汇总行数")
    for group in [*groups.values(), "original"]:
        rs = report[group]
        check(len(rs) == len(keys) and {(s["code"], s["mode"]) for s in rs} == keys, group)
    for model, group in groups.items():
        for s in report[group]:
            r = stats[model, s["code"], s["mode"]]
            check(set(r) == set(s) | {"model"} and all((r[k] if isinstance(v, str) else D(r[k])) == v
                                                      for k, v in s.items()), ("CSV/JSON", model, s))
    total = Counter()
    for code in CLOSE_SHA:
        curve = read_csv(root / f"{code}-daily.csv")
        p0 = D(stats["fixed", code, "full"]["p0"])
        prices = closes(code, p0, curve)
        for s in report["original"]:
            if s["code"] == code:
                check(s["p0"] == p0 and s["p1"] == prices[curve[-1]["date"]], (code, "原整手价格"))
        for model in groups:
            book = read_csv(root / f"{code}-{model}.csv")
            check(all(t["code"] == code and t["mode"] in MODES for t in book), (code, "逐笔归属"))
            for mode in MODES:
                rows = [t for t in book if t["mode"] == mode]
                ledger(model, code, mode, stats[model, code, mode], rows, curve, prices, p0)
            total[model] += len(book)
            print(f"{code}  {model}  {len(book)} 笔，{len(curve)} 日，{len(MODES)} 组通过")
    print(f"核验通过，{len(stats)} 组、{sum(total.values())} 笔、{242*len(stats)} 个日末权益值。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="包含 report.json 和 CSV 文件的结果目录")
    main(parser.parse_args().directory)
