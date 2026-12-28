"""用全期估算分钟成交额重跑，并按原始成交清单估算额外滑点。"""
import argparse
import csv
from decimal import Decimal as D
from pathlib import Path
from tempfile import TemporaryDirectory
import shutil

import numpy as np
from replay import Data, NAMES, HERE, run, save


def read(path):
    with path.open(encoding="utf-8-sig", newline="") as src:
        return list(csv.DictReader(src))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("inputs", type=Path)
    parser.add_argument("--out", type=Path, default=HERE, help="replay.py 已生成结果的目录")
    args = parser.parse_args()
    base = {(r["code"],r["mode"]):D(r["value"]) for r in read(args.out/"summary.csv")}
    tests = []
    with TemporaryDirectory() as tmp:
        folder = Path(tmp)
        shutil.copyfile(args.inputs/"market.npz", folder/"market.npz")
        for code in NAMES:
            with np.load(args.inputs/(code+".npz"), allow_pickle=False) as src:
                fields = dict(src)
            fields["amount"] = fields["close"]*fields["vol"]
            fields["direct"] = np.zeros_like(fields["direct"])
            np.savez(folder/(code+".npz"), **fields)
            data = Data(folder, code)
            ledger = read(args.out/(code+"-trades.csv"))
            for mode in ("new","native","old"):
                stats, _, _ = run(data,mode)
                fills = [t for t in ledger if t["mode"] == mode]
                traded = sum((D(t["entry_px"])+D(t["exit_px"]))*int(t["shares"]) for t in fills)
                value = base[code,mode]
                alt = D(str(stats["value"]))
                tests.append(dict(code=code, name=NAMES[code], mode=mode,
                    actual_trades=len(fills), value=value,
                    vs_full=value-base[code,"full"],
                    vs_same_base=value-base[code,"hold10" if mode=="old" else "hold14"],
                    turnover=traded, extra_1bp_per_side=value-traded*D(".0001"),
                    extra_3bp_per_side=value-traded*D(".0003"),
                    all_proxy_trades=stats["trades"], all_proxy_value=alt,
                    all_proxy_change=alt-value))
    save(args.out/"sensitivity.csv", tests)


if __name__ == "__main__":
    main()
