"""用实际开仓价格按金额成交。比较理论满额与不透支的零碎股模型。"""
import argparse
import json
import sys
from collections import defaultdict
from decimal import Decimal as D
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
from replay import CAPITAL, CONFIG, FEE, NAMES, Data, cents, orders, save, timestamp

EPS = D("1e-14")


def simulate(data, mode, strict, rejected):
    code, dates = data.code, data.dates
    base, target = CONFIG[mode]
    initial = D(base) / data.p0
    shares = initial
    cash = low = D(CAPITAL - base)
    high, dd = D(CAPITAL), D(0)
    # 按方向隔离可卖底仓，已买份额次日解冻。理论满额方案只记录缺口，不减仓。
    keys = (1, -1) if mode == "new" else (0,)
    pool = initial / len(keys)
    available = dict.fromkeys(keys, pool)
    frozen = dict.fromkeys(keys, D(0))
    events, entries, positions = defaultdict(set), {}, {}
    if target:
        m, tape, blocked = orders(data, mode, rejected, fractional=True)
        assert not blocked
        for a,b,side,reason in tape:
            assert a not in entries and a < b
            entries[a] = (b,side,reason)
            events[a//240].add(a)
    gross = fees = income = static_div = total_notional = sum_rates = D(0)
    reduced = delayed = short_shares = short_cash = 0
    curve, ledger = [], []
    for day in range(data.start, len(dates)):
        for k in keys:
            available[k] += frozen[k]
            frozen[k] = D(0)
        div = data.dividends.get(day, D(0))
        income += div * shares
        static_div += div * initial
        cash += div * shares
        for pos in positions.values():
            pos["div"] += div * pos["s"] * pos["q"]
        while events[day]:
            t = min(events[day])
            events[day].remove(t)
            px = cents(data.raw[t])
            volume = D(str(data.vol[t]))
            for k, pos in list(positions.items()):
                if pos["b"] != t:
                    continue
                q, s = pos["q"], pos["s"]
                if not m.valid[-s][t] or volume + EPS < q:
                    pos["b"] += 1
                    events[(t+1)//240].add(t+1)
                    delayed += 1
                    continue
                if s == 1:
                    available[k] -= q
                else:
                    frozen[k] += q
                shares -= s*q
                volume -= q
                cash += s*q*px
                low = min(low, cash)
                result = s*q*(px-pos["px"])
                gross += result
                net = result - pos["fee"] + pos["div"]
                sum_rates += net/pos["amount"]
                ledger.append(dict(code=code, mode=mode, side="FWD" if s==1 else "REV",
                    signal=timestamp(dates,pos["a"]-1), entry=timestamp(dates,pos["a"]),
                    exit=timestamp(dates,t), reason=pos["reason"], entry_px=pos["px"], exit_px=px,
                    amount=round(pos["amount"],8), shares=round(q,12), fee=round(pos["fee"],8),
                    dividend_change=round(pos["div"],8), net_cny=round(net,8)))
                del positions[k]
                assert abs(available[k]+frozen[k]-pool) < EPS
                if strict:
                    assert cash >= -EPS and available[k] >= -EPS
            if t not in entries:
                continue
            b,s,reason = entries[t]
            k = s if mode=="new" else 0
            desired = D(target)/px
            # 按实际成交价折算份额，仅在有足额现金和可卖量要求时减量。
            limit = cents(data.fc.limit_up[day])
            if s == 1:
                reserved = positions.get(-1,{}).get("q",0)*limit
                funded = max(0,cash-reserved)/(px*(1+FEE))
            else:
                funded = max(0,cash)/(limit-px+px*FEE)
            q = min(desired,available[k],funded) if strict else desired
            if (not m.valid[s][t] or q <= EPS or q > volume+EPS or k in positions):
                return t-1
            short_shares += int(available[k]+EPS < desired)
            short_cash += int(funded+EPS < desired)
            reduced += int(q+EPS < desired)
            amount = q*px if strict else D(target)
            fee = amount*FEE
            total_notional += amount
            fees += fee
            if s == 1:
                frozen[k] += q
            else:
                available[k] -= q
            shares += s*q
            cash -= s*amount+fee
            low = min(low,cash)
            if strict:
                assert cash >= -EPS and available[k] >= -EPS
            positions[k] = dict(a=t,b=b,s=s,q=q,px=px,fee=fee,amount=amount,div=D(0),reason=reason)
            events[b//240].add(b)
        close = cents(data.raw[(day+1)*240-1])
        equity = cash+shares*close
        high = max(high,equity)
        dd = min(dd,equity/high-1)
        floating = sum(x["s"]*x["q"]*(close-x["px"]) for x in positions.values())
        assert abs(shares-sum(available.values())-sum(frozen.values())) < EPS
        assert abs(equity-(CAPITAL+initial*(close-data.p0)+gross-fees+income+floating)) < EPS
        curve.append(round(equity,8))
    n = len(ledger)
    assert not positions and abs(shares-initial) < EPS and (not target or n==len(tape))
    base_pnl = initial*(data.p1-data.p0)+static_div
    pnl = gross-fees+income-static_div
    assert abs(equity-CAPITAL-base_pnl-pnl) < EPS
    assert abs(pnl-sum(t["net_cny"] for t in ledger)) < D(".00001")
    if not strict:
        assert not reduced and abs(pnl-target*sum_rates)<EPS and total_notional==n*target
    stats = dict(code=code,name=NAMES[code],mode=mode,base=base,target=target,
        p0=float(data.p0),p1=float(data.p1),qty=float(initial),trades=n,
        fwd=sum(t["side"]=="FWD" for t in ledger),rev=sum(t["side"]=="REV" for t in ledger),
        basePnl=float(base_pnl),pnl=float(pnl),value=float(equity),ret=float(equity/CAPITAL-1),
        dd=float(dd),fees=float(fees),dividend=float(income),baseDividend=float(static_div),
        meanNet=float(sum_rates/n) if n else 0, sumNet=float(sum_rates),
        tReturn=float(pnl/target) if target else 0,
        tExcess=float(pnl/target-(data.p1-data.p0+sum(data.dividends.values()))/data.p0) if target else 0,
        avgAmount=float(total_notional/n) if n else 0,cut=reduced,cashLimited=short_cash,
        shareLimited=short_shares,minimumCash=float(low) if low < -EPS else max(0,float(low)),
        rejected=len(rejected),delayBars=delayed)
    return stats,ledger,curve


def run(data,mode,strict):
    rejected=set()
    while True:
        res = simulate(data,mode,strict,rejected)
        if isinstance(res,tuple):
            return res
        assert res not in rejected
        rejected.add(res)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("inputs",type=Path)
    parser.add_argument("--out",type=Path,default=HERE)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    original = json.loads((HERE.parent/"report.json").read_text(encoding="utf-8"))["rows"]
    report = dict(capital=CAPITAL,fee=float(FEE),rows=[],fractional=[],original=original)
    for code in NAMES:
        data = Data(args.inputs,code)
        daily = [dict(date=date) for date in data.dates[data.start:]]
        for group,strict in [("rows",False),("fractional",True)]:
            label = "fractional" if strict else "fixed"
            journal = []
            for mode in CONFIG:
                row,trades,curve = run(data,mode,strict)
                report[group].append(row)
                journal.extend(trades)
                for r,v in zip(daily,curve):
                    r[label+"_"+mode] = v
                if row["target"]:
                    print(code,label,mode,row["trades"],round(row["value"],2),
                          round(row["pnl"],2),row["cut"],row["rejected"],row["delayBars"])
            save(args.out/f"{code}-{label}.csv",journal)
        save(args.out/f"{code}-daily.csv",daily)
    for fixed,frac,old in zip(report["rows"],report["fractional"],original):
        assert fixed["code"]==frac["code"]==old["code"] and fixed["mode"]==frac["mode"]==old["mode"]
        if not fixed["target"]:
            assert fixed["value"]==frac["value"]
    save(args.out/"summary.csv", [dict(model=k,**r) for k,rs in
         [("fixed",report["rows"]),("fractional",report["fractional"])] for r in rs])
    (args.out/"report.json").write_text(json.dumps(report,indent=2,ensure_ascii=False,allow_nan=False)
                                        +"\n",encoding="utf-8",newline="\n")


if __name__=="__main__":
    main()
