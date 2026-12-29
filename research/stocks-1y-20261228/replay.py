"""五只 A 股整户回测。仅依赖 Python 3.10+、NumPy 和仓库的两个分钟引擎。"""
from __future__ import annotations

import argparse
import csv
import json
import sys
from collections import defaultdict
from decimal import Decimal as D, ROUND_HALF_UP
from pathlib import Path
from unittest.mock import patch

import numpy as np

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parents[1] / "scripts"))
import etf_dual_t_mutex as legacy
from fusion_high_avg_ref import MarketFeatureCache
from fusion_12_28 import Market, backtest, timestamp

CAPITAL = 200000
FEE = D("0.001")
NAMES = {"300308":"中际旭创", "603986":"兆易创新", "300476":"胜宏科技",
         "688361":"中科飞测", "002371":"北方华创"}
CONFIG = {"new":(140000,60000), "native":(140000,60000), "old":(100000,100000),
          "full":(200000,0), "hold14":(140000,0), "hold10":(100000,0), "cash":(0,0)}
# 除息日、税前每股实发、除息参考价调整额。登记日均为前一交易日。
DIV = {"300308":[("2026-04-30","1","1"), ("2026-10-12","1.2","1.1939172")],
       "603986":[("2026-05-26","0.75","0.75")],
       "300476":[("2026-04-15","1.9949377","1.9944405")],
       "002371":[("2026-07-03","0.762","0.762")]}


def save(path, records):
    with path.open("w", encoding="utf-8-sig", newline="") as out:
        writer = csv.DictWriter(out, list(records[0]), lineterminator="\n")
        writer.writeheader()
        writer.writerows(records)


def cents(v):
    return D(str(v)).quantize(D("0.01"), rounding=ROUND_HALF_UP)


def size(code, money, price):
    n = int(D(money) / price)
    if code == "688361":
        return n if n >= 200 else 0
    return n // 100 * 100


class Data:
    def __init__(self, src, code):
        self.code = code
        with np.load(src/"market.npz", allow_pickle=False) as m:
            indices = dict(m)
        with np.load(src/(code+".npz"), allow_pickle=False) as z:
            dates = self.dates = list(map(str, z["dates"]))
            assert dates == list(indices.pop("dates")) and dates == sorted(set(dates))
            self.start = start = dates.index("2025-12-29")
            assert dates[start-1] == "2025-12-26" and dates[-1] == "2026-12-28"
            assert start >= 10 and len(dates)-start == 242
            prices, vol, money = z["close"], z["vol"], z["amount"]
            self.direct = int(z["direct"][start:].sum())
            assert prices.shape == vol.shape == money.shape == (len(dates),240)
            assert np.array_equal(prices[:,-1], z["daily_close"])
            assert np.all(prices > 0) and np.all(vol >= 0) and np.all(money >= 0)
            assert (vol[:,0] > 0).all()
        self.raw, self.vol = prices.ravel(), vol.ravel()
        self.p0, self.p1 = cents(prices[start-1,-1]), cents(prices[-1,-1])
        prev = np.r_[prices[0,0], prices[:-1,-1]]
        # 只从除息日开始累积因子以保持跨日信号连续。现金、交收和撮合统一用真实价格。
        ref = prev.copy()
        self.dividends = {}
        for dt, per, discount in DIV.get(code, []):
            i = dates.index(dt)
            self.dividends[i] = D(per)
            ref[i] = float(cents(cents(prev[i])-D(discount)))
        adj = np.cumprod(prev/ref)[:, None]
        vw = np.cumsum(money,axis=1)/np.cumsum(vol,axis=1)
        self.kind = "cyb_stock" if code.startswith(("30","68")) else "sh_main"
        fc = self.fc = MarketFeatureCache(
            dates=dates, eval_start_idx=start, tradable=np.ones(len(dates),dtype=bool),
            raw_price=prices, tdx_prev_close=ref, adj_price=prices*adj, adj_vwap=vw*adj,
            adj_prev_close=ref*adj[:,0], amt=money, asset_type="sh_main", **indices)
        limit = D(".20") if self.kind=="cyb_stock" else D(".10")
        for d, p in enumerate(ref):
            fc.limit_up[d] = float(cents(cents(p)*(1+limit)))
            fc.limit_dn[d] = float(cents(cents(p)*(1-limit)))
        assert np.all(prices[start:] <= fc.limit_up[start:,None]+1e-6)
        assert np.all(prices[start:] >= fc.limit_dn[start:,None]-1e-6)
        self.volume = vol


def orders(data, mode, invalid, *, fractional=False):
    """原引擎负责信号、互斥、每日次数及交收。只有零碎股对照跳过申报量过滤。"""
    fc = data.fc
    # new 仅借用双向分支。涨跌停、申报单位、现金与费率都按个股核算。
    m = Market(fc, data.volume, data.kind if mode=="native" else "cyb_etf")
    floor_qty = 200 if data.code=="688361" else 100
    affordable = (np.ones_like(data.raw, dtype=bool) if fractional
                  else data.raw*floor_qty <= CONFIG[mode][1]+1e-8)
    possible = affordable.copy()
    if invalid:
        possible[list(invalid)] = False
    m.signals[~possible] = 0
    if mode != "old":
        res = backtest(m,mode="independent",force_final=True)
        assert not res["active"]
        tape = [(x["entry_index"], x["exit_index"], 1 if x["side"]=="FWD" else -1,
                 x["exit_reason"]) for x in res["trades"]]
    else:
        # 新旧两版关闭贴线时，开仓矩阵相同。仅将过滤后的矩阵传给原互斥状态机。
        cfg = legacy.EtfDualTMutexConfig(use_prox3=False, enable_ma60_switch=False,
                                        cost_mode="stock_real_hist")
        fwd = legacy.compute_entry_matrix(fc, cfg.to_fwd_config())
        rev = legacy.compute_reverse_sell_matrix(fc,legacy.ReverseFeatureExtension(fc),cfg)
        keep = possible.reshape(fwd.shape)
        assert np.array_equal(fwd & keep, (m.signals>0).reshape(fwd.shape))
        assert np.array_equal(rev & keep, (m.signals<0).reshape(fwd.shape))
        with patch.object(legacy, "compute_entry_matrix", return_value=fwd & keep), \
             patch.object(legacy, "compute_reverse_sell_matrix", return_value=rev & keep):
            hist = legacy.run_dual_t_mutex_backtest(fc,cfg,return_trades=True)
        assert not hist["frictions"]["t1_violations"]
        idx = {dt:i*240 for i,dt in enumerate(data.dates)}
        tape = [(idx[x["entry_date"]]+x["entry_bar"], idx[x["exit_date"]]+x["exit_bar"],
                 1 if x["side"]=="FWD" else -1, x["exit_reason"]) for x in hist["trades"]]
    days = int((~affordable.reshape((-1,240))[data.start:,14:210].any(axis=1)).sum())
    return m, sorted(tape), days


class Retry(Exception):
    """仅剔除按当时资金、交收或下一分钟成交量无法执行的信号，重新运行后续状态机。"""


def account(data,mode,invalid):
    code,dates = data.code,data.dates
    base,target = CONFIG[mode]
    initial = size(code,base,data.p0)
    cash = D(CAPITAL)-initial*data.p0
    keys = (1,-1) if mode=="new" else (0,)
    pool = size(code,base//len(keys),data.p0)
    avail = {k:pool for k in keys}
    frozen = {k:0 for k in keys}
    unused = initial-len(keys)*pool
    qty = initial
    actions = defaultdict(list)
    days = 0
    if target:
        m,tape,days = orders(data,mode,invalid)
        for a,b,s,reason in tape:
            actions[a-1].append((a,b,s,reason))
    pts = defaultdict(set)
    for t in actions:
        pts[t//240].add(t)
    opens, pending = {}, {}
    gross = fees = income = baseline_div = D(0)
    minimum,high,dd,peak = cash,D(CAPITAL),D(0),0.
    details,curve = [],[]
    cut = delayed = 0
    for d in range(data.start,len(dates)):
        for k in keys:
            avail[k]+=frozen[k]
            frozen[k]=0
        # 归属上一交易日收盘的持股。现金按税前股息计，分母不复权。
        per = data.dividends.get(d,D(0))
        income+=qty*per
        baseline_div+=initial*per
        cash+=qty*per
        for pos in opens.values():
            pos["div"]+=pos["s"]*pos["q"]*per
        while pts[d]:
            t = min(pts[d])
            pts[d].remove(t)
            p = cents(data.raw[t])
            traded = 0
            # 先执行已到期平仓，再执行上一分钟的开仓，最后读取本分钟信号。
            for k in list(opens):
                pos = opens[k]
                if pos["b"]!=t:
                    continue
                q,s = pos["q"],pos["s"]
                if not m.valid[-s][t] or data.vol[t]-traded < q:
                    pos["b"] = t+1
                    pts[(t+1)//240].add(t+1)
                    delayed+=1
                    continue
                if s>0:
                    avail[k]-=q
                else:
                    frozen[k]+=q
                qty-=s*q
                cash+=s*q*p
                traded+=q
                gross+=s*q*(p-pos["entry"])
                profit=s*q*(p-pos["entry"])-pos["fee"]+pos["div"]
                details.append(dict(code=code,mode=mode,side="FWD" if s==1 else "REV",
                    signal=timestamp(dates,pos["a"]-1),entry=timestamp(dates,pos["a"]),
                    exit=timestamp(dates,t),reason=pos["reason"],signal_px=pos["signal"],
                    entry_px=pos["entry"],exit_px=p,shares=q,fee=pos["fee"],
                    dividend_change=pos["div"],net_cny=profit))
                del opens[k]
                assert cash>=0 and avail[k]>=0 and avail[k]+frozen[k]==pool,(code,mode,t,cash)
                minimum=min(minimum,cash)
            if t in pending:
                pos = pending.pop(t)
                s,q = pos["s"],pos["q"]
                k = s if mode=="new" else 0
                fee = p*q*FEE
                reserve = (opens.get(-1,{}).get("q",0) + (q if s<0 else 0))*cents(data.fc.limit_up[d])
                if not m.valid[s][t] or data.vol[t]-traded < q or cash < s*q*p+fee+reserve:
                    raise Retry(t-1)
                if s>0:
                    frozen[k]+=q
                else:
                    avail[k]-=q
                qty+=s*q
                cash-=s*q*p+fee
                traded+=q
                fees+=fee
                minimum=min(minimum,cash)
                assert cash>=0 and avail[k]>=0 and k not in opens
                opens[k] = dict(pos,entry=p,fee=fee,div=D(0))
                pts[pos["b"]//240].add(pos["b"])
            if traded:
                peak=max(peak,float(traded/data.vol[t]))
            for a,b,s,reason in actions.get(t,[]):
                k = s if mode=="new" else 0
                desired = size(code,target,p)
                q = min(desired,avail[k])
                # 双向重叠时，提前按当日涨停价预留反 T 买回款，禁止挪用卖出款。
                cap = cents(data.fc.limit_up[d])
                if s>0:
                    free = cash-opens.get(-1,{}).get("q",0)*cap
                    q = min(q,size(code,max(0,free)/(1+FEE),p))
                else:
                    q = min(q,size(code,cash,cap-p+p*FEE))
                if code=="688361" and q<200:
                    q=0
                if not q or k in opens:
                    raise Retry(t)
                assert a==t+1 and a<b and q>0 and a not in pending
                cut+=int(q<desired)
                pending[a] = dict(a=a,b=b,s=s,q=q,signal=p,reason=reason)
                pts[a//240].add(a)
            assert qty==unused+sum(avail.values())+sum(frozen.values())
        close = cents(data.raw[(d+1)*240-1])
        value = cash+qty*close
        high=max(high,value)
        dd=min(dd,value/high-1)
        floating=sum(pos["s"]*pos["q"]*(close-pos["entry"]) for pos in opens.values())
        assert value==CAPITAL+initial*(close-data.p0)+gross-fees+income+floating
        curve.append(float(value))
    assert not opens and not pending and qty==initial
    assert not target or len(details)==len(tape)
    base_pnl=initial*(data.p1-data.p0)+baseline_div
    pnl=gross-fees+income-baseline_div
    assert value==CAPITAL+base_pnl+pnl and pnl==sum(x["net_cny"] for x in details)
    stats=dict(code=code,name=NAMES[code],mode=mode,base=base,target=target,
               p0=float(data.p0),p1=float(data.p1),qty=initial,trades=len(details),cut=cut,
               fwd=sum(x["side"]=="FWD" for x in details),rev=sum(x["side"]=="REV" for x in details),
               basePnl=float(base_pnl),pnl=float(pnl),value=float(value),ret=float(value/CAPITAL-1),
               dd=float(dd),peak=peak,fees=float(fees),dividend=float(income),
               baseDividend=float(baseline_div),endCash=float(cash),minimumCash=float(minimum),
               blockedDays=days,rejected=len(invalid),delayBars=delayed,directDays=data.direct)
    return stats,details,curve


def run(data,mode):
    invalid=set()
    while True:
        try:
            return account(data,mode,invalid)
        except Retry as e:
            t=e.args[0]
            assert t not in invalid
            invalid.add(t)


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument("inputs",type=Path)
    parser.add_argument("--out",type=Path,default=HERE)
    args=parser.parse_args()
    args.out.mkdir(exist_ok=True,parents=True)
    stats=[]
    for code in NAMES:
        data=Data(args.inputs,code)
        rows=[dict(date=dt) for dt in data.dates[data.start:]]
        journal=[]
        for mode in CONFIG:
            summary,trades,curve=run(data,mode)
            stats.append(summary)
            journal.extend(trades)
            for x,v in zip(rows,curve):
                x[mode]=v
            print(code,mode,round(summary["value"],2),summary["trades"],
                  summary["blockedDays"],summary["rejected"],summary["delayBars"],flush=True)
        save(args.out/(code+"-trades.csv"),journal)
        save(args.out/(code+"-daily.csv"),rows)
    save(args.out/"summary.csv",stats)
    report=dict(capital=CAPITAL,fee=float(FEE),rows=stats)
    (args.out/"report.json").write_text(json.dumps(report,indent=2,ensure_ascii=False,
                                                  allow_nan=False)+"\n",encoding="utf-8",newline="\n")


if __name__=="__main__":
    main()
