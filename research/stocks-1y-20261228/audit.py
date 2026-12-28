"""独立对账。运行 python audit.py 结果目录，仅用 Python 标准库。

由逐笔成交重建分方向股数、可卖量、现金、股息和收盘权益。
从持有组反推日收盘，再与本地原行情的日期和收盘价摘要比对。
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


def lots(code, money, price):
    n = int(money // price)
    if code == "688361":
        return n if n >= 200 else 0
    return n // 100 * 100


def cents(x):
    return x.quantize(D(".01"), rounding=ROUND_HALF_UP)


def closes(code, p0, curve):
    dates = [x["date"] for x in curve]
    check(len(dates) == 242 and dates == sorted(set(dates)), (code, "交易日"))
    qty = lots(code, START, p0)
    income = D(0)
    prices = {}
    lines = [f"2025-12-26,{p0:.2f}"]
    for row in curve:
        day = row["date"]
        income += DIV[code].get(day, 0)
        close = p0 + (D(row["full"]) - START) / qty - income
        check(close == cents(close) and close > 0, (code, day, "反推收盘价"))
        prices[day] = close
        lines.append(f"{day},{close:.2f}")
    digest = hashlib.sha256("\n".join(lines).encode("ascii")).hexdigest()
    check(digest == CLOSE_SHA[code], (code, "日线与原行情不符"))
    return prices


def ledger(code, mode, stats, rows, curve, prices, p0):
    base, target = MODES[mode]
    label = (code, mode)
    initial = lots(code, base, p0)
    books = [1, -1] if mode == "new" else [0]
    pool = lots(code, base // len(books), p0)
    untouched = initial - pool * len(books)
    held = dict.fromkeys(books, pool)
    cash = low = START - initial * p0
    top = START
    dd = income = fees = profit = D(0)
    events = defaultdict(list)
    counts, active = Counter(), {}
    cuts = 0
    for i, t in enumerate(rows):
        side = {"FWD": 1, "REV": -1}[t["side"]]
        check(target and (mode != "native" or side == 1), (label, i, "方向"))
        counts[side] += 1
        day, bar = t["signal"].split()
        check("09:45" <= bar <= "14:30" and t["entry"] == day + " " + BARS[BARS.index(bar)+1]
              and t["entry"] < t["exit"], (label, i, "信号或成交时间"))
        q = int(t["shares"])
        px, out = D(t["entry_px"]), D(t["exit_px"])
        fee = q * px * RATE
        div = q * side * sum(v for d, v in DIV[code].items() if day < d <= t["exit"][:10])
        net = q * side * (out - px) - fee + div
        check((fee, div, net) == tuple(D(t[k]) for k in ("fee", "dividend_change", "net_cny")),
              (label, i, "逐笔费用、股息或利润"))
        profit += net
        fees += fee
        for kind, field in enumerate(("exit", "entry", "signal")):
            d, hm = t[field].split()
            check(d in prices and hm in BARS, (label, d, hm))
            events[d].append((hm, kind, i, side, q))
    prev = p0
    for row in curve:
        day = row["date"]
        opened_today = set()
        available = held.copy()  # 仅上一交易日收盘的持股可卖
        per = DIV[code].get(day, D(0))
        pay = (sum(held.values()) + untouched) * per
        income += pay
        cash += pay
        ref = cents(prev - ADJUST.get((code, day), per))
        spread = D(".2") if code.startswith(("30", "68")) else D(".1")
        upper, lower = cents(ref * (1 + spread)), cents(ref * (1 - spread))
        # 同一分钟先平仓，再开仓，最后按此刻已知的价格和数量核对新信号。
        for hm, kind, i, side, q in sorted(events[day]):
            k = side if mode == "new" else 0
            t = rows[i]
            where = (label, day, hm, i)
            rev = sum(int(rows[j]["shares"]) for j in active.values() if rows[j]["side"] == "REV")
            if kind == 2:
                p = D(t["signal_px"])
                desired = lots(code, target, p)
                budget = (lots(code, cash - rev * upper, p * (1 + RATE)) if side > 0
                          else lots(code, cash, upper - p + p * RATE))
                qty = min(desired, available[k], budget)
                check(k not in active and q == qty > 0, (where, "下单数量", q, qty))
                cuts += int(q < desired)
                continue
            opening = kind == 1
            if opening:
                check(k not in active and side not in opened_today, (where, "持仓重叠或重复开仓"))
                active[k] = i
                opened_today.add(side)
                cash -= D(t["fee"])
            else:
                check(active.pop(k, None) == i, (where, "平仓配对"))
            delta = side * q if opening else -side * q
            px = D(t["entry_px"] if opening else t["exit_px"])
            check(px == cents(px) and (lower <= px < upper if delta > 0 else lower < px <= upper),
                  (where, "涨跌停"))
            cash -= delta * px
            held[k] += delta
            available[k] += min(0, delta)
            check(cash >= 0 and 0 <= available[k] <= held[k], (where, "现金或 T+1"))
            if opening:
                check(cash >= upper * (rev + (q if side < 0 else 0)), (where, "反 T 回补预留"))
            low = min(low, cash)
        prev = prices[day]
        equity = cash + (sum(held.values()) + untouched) * prev
        check(equity == D(row[mode]), (label, day, "收盘权益", equity, row[mode]))
        top = max(top, equity)
        dd = min(dd, equity / top - 1)
    check(not active and all(x == pool for x in held.values()), (label, "未恢复底仓"))
    base_div = initial * sum(DIV[code].values())
    base_pnl = initial * (prev - p0) + base_div
    check(START + base_pnl + profit == equity, (label, "损益归因"))
    expected = dict(base=base, target=target, qty=initial, p0=p0, p1=prev, trades=len(rows),
                    fwd=counts[1], rev=counts[-1], cut=cuts, fees=fees, dividend=income,
                    baseDividend=base_div, basePnl=base_pnl, pnl=profit, value=equity,
                    endCash=cash, minimumCash=low, ret=equity / START - 1, dd=dd)
    for k, v in expected.items():
        check(abs(D(stats[k]) - v) < D("1e-10"), (label, k, v, stats[k]))


def main(root):
    report = json.loads((root / "report.json").read_text(encoding="utf-8"), parse_float=D)
    check(report["capital"] == START and report["fee"] == RATE, "本金或费率")
    summary = read_csv(root / "summary.csv")
    stats = {(s["code"], s["mode"]): s for s in summary}
    check(len(summary) == len(report["rows"]) == len(stats) == len(MODES) * len(CLOSE_SHA), "汇总行数")
    check({(s["code"], s["mode"]) for s in report["rows"]} == stats.keys(), "汇总组别")
    for s in report["rows"]:
        row = stats[s["code"], s["mode"]]
        check(row.keys() == s.keys() and all((row[k] if isinstance(v, str) else D(row[k])) == v
                                             for k, v in s.items()), ("CSV/JSON", s["code"], s["mode"]))
    total = 0
    for code in CLOSE_SHA:
        journal = read_csv(root / f"{code}-trades.csv")
        curve = read_csv(root / f"{code}-daily.csv")
        p0 = D(stats[code, "full"]["p0"])
        prices = closes(code, p0, curve)
        check(all(x["code"] == code and x["mode"] in MODES for x in journal), (code, "成交归属"))
        for mode in MODES:
            records = [x for x in journal if x["mode"] == mode]
            ledger(code, mode, stats[code, mode], records, curve, prices, p0)
        total += len(journal)
        print(f"{code}  核验通过  {len(journal)} 笔，{len(curve)} 日，{len(MODES)} 组")
    print(f"合计 {len(stats)} 组、{total} 笔、{242*len(stats)} 个日末权益值，全部通过。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path, help="包含 report.json 和 CSV 文件的结果目录")
    main(parser.parse_args().directory)
