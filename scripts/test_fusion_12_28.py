"""纯合成行情的边界回归。运行 python scripts/test_fusion_12_28.py。"""
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import numpy as np

if __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from etf_dual_t_mutex import _inject_fwd_raw, _inject_rev_raw, _make_base_raw
from fusion_high_avg_ref import MarketFeatureCache
from fusion_12_28 import BARS, Market, Retest, backtest, load_market, timestamp

DAY = 12
START = DAY * BARS


def fixture(days=1, side=0):
    raw = _make_base_raw(DAY + days)
    if side == 1:
        _inject_fwd_raw(raw, DAY)
    if side == -1:
        _inject_rev_raw(raw, DAY)
    return raw


def instrument(raw, signals, volume=None):
    if volume is None:
        volume = np.ones_like(raw["raw_price"])
    m = Market(MarketFeatureCache(**raw), volume, "cyb_etf")
    # 单独检验交易状态机，信号由测试指定。入口特征另用未替换的 NPZ 测试。
    m.signals.fill(0)
    for k, side in signals:
        m.signals[START + k] = side
    return m


def set_price(raw, k, price, stop=None):
    for name in ("raw_price", "adj_price"):
        raw[name].ravel()[START + k:START + (k + 1 if stop is None else stop)] = price


class ExecutionTests(unittest.TestCase):
    def test_clock_and_session(self):
        dates = ["2026-12-28"]
        self.assertEqual([timestamp(dates, k)[-5:] for k in (14, 119, 120, 209, 234, 239)],
                         ["09:45", "11:30", "13:01", "14:30", "14:55", "15:00"])
        for bar, expected in ((209, True), (210, False)):
            raw = fixture()
            _inject_fwd_raw(raw, DAY, bar)
            raw["amt"][DAY, :bar - 15] = 1.e7
            m = Market(MarketFeatureCache(**raw), np.ones_like(raw["amt"]), "cyb_etf")
            self.assertEqual(bool(m.signals[START + bar]), expected)

    def test_overlap_locks_two_allocations_and_one_entry_each(self):
        raw = fixture()
        set_price(raw, 45, 0.97, 47)
        m = instrument(raw, [(30, 1), (35, -1), (50, 1), (55, -1)])
        out = backtest(m, force_final=True)
        self.assertEqual([t["side"] for t in out["trades"]], ["FWD", "REV"])
        self.assertEqual([t["allocation"] for t in out["trades"]], [0.30, 0.30])
        self.assertEqual(out["trades"][0]["exit_index"], START + 46)
        self.assertEqual(backtest(m, mode="mutex", force_final=True)["summary"]["n_trades"], 1)

    def test_realized_nav_changes_before_new_signal(self):
        raw = fixture()
        set_price(raw, 32, 0.97, 34)
        m = instrument(raw, [(30, 1), (33, -1)])
        out = backtest(m)
        self.assertEqual(out["trades"][0]["exit_index"], START + 33)
        self.assertAlmostEqual(out["active"][0]["allocation"], 0.30 * (1 - 0.30 * 0.0304))
        self.assertIsNone(out["active"][0]["net_ret"])

    def test_zero_volume_blocked_open_and_delayed_close(self):
        raw = fixture()
        volume = np.ones_like(raw["amt"])
        volume[DAY, [31, 35]] = 0
        set_price(raw, 32, 1.20)  # 买入封涨停，本次信号作废
        set_price(raw, 34, 0.97)
        set_price(raw, 36, 0.80)  # 卖出封跌停，继续等待
        m = instrument(raw, [(30, 1), (31, 1), (32, 1)], volume)
        row, = backtest(m)["trades"]
        self.assertEqual((row["entry_index"], row["exit_index"]), (START + 33, START + 37))

    def test_cross_day_queue_and_t_plus_one(self):
        for side in (-1, 1):
            raw = fixture(days=2)
            set_price(raw, 239, 1 - side * 0.03)
            m = instrument(raw, [(30, side), (270, side)])
            out = backtest(m, force_final=True)
            self.assertEqual(out["trades"][0]["exit_index"], START + 240)
            # 隔夜反 T 买回后已无可卖份额。正 T 隔夜平仓仍有一份可卖。
            self.assertEqual(len(out["trades"]), 1 if side < 0 else 2)

    def test_overnight_reopen_at_close_and_no_final_day_liquidation(self):
        raw = fixture(days=2)
        set_price(raw, 269, 0.97)
        m = instrument(raw, [(30, 1), (270, 1)])
        result = backtest(m)
        self.assertEqual(result["trades"][0]["exit_index"], START + 270)
        self.assertEqual(result["active"][0]["entry_index"], START + 271)
        self.assertEqual(backtest(m, force_final=True)["trades"][-1]["exit_index"], START + 475)

    def test_lunch_and_suspended_day(self):
        raw = fixture(days=3)
        raw["tradable"][DAY + 1] = False
        set_price(raw, 239, 0.97)
        m = instrument(raw, [(119, 1)])
        row, = backtest(m)["trades"]
        self.assertEqual((row["entry_index"], row["exit_index"]), (START + 120, START + 480))

    def test_rebound_crosses_day_and_limit(self):
        raw = fixture(days=2)
        set_price(raw, 239, 0.964)
        set_price(raw, 240, 0.968)
        set_price(raw, 241, 1.2)
        m = instrument(raw, [(30, -1)])
        row, = backtest(m)["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), ("REBOUND", START + 242))

    def test_trailing_stop_equal_high_restarts_age(self):
        raw = fixture()
        set_price(raw, 32, 1.016)
        set_price(raw, 36, 1.016)
        m = instrument(raw, [(30, 1)])
        row, = backtest(m)["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), ("TRAIL", START + 52))

    def test_volume_signal_deadline_and_other_exit(self):
        raw = fixture()
        set_price(raw, 230, 1.01)
        volume = np.ones_like(raw["amt"])
        volume[DAY, 216:231] = 0.5
        volume[DAY, 234] = 0
        signals = [(209, 1)]
        row, = backtest(instrument(raw, signals, volume))["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), ("VOLUME_PEAK", START + 235))
        volume[DAY, 235] = 0
        self.assertEqual(backtest(instrument(raw, signals, volume))["summary"]["unclosed"], 1)
        set_price(raw, 234, 0.97)
        row, = backtest(instrument(raw, signals, volume))["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), ("STOP", START + 236))

    def test_retests_full_interval_and_nan(self):
        for side, wait in ((1, 45), (1, 60), (-1, 60)):
            probe = Retest(side, wait, 1.0, 1.0)
            self.assertFalse(probe.update(0, 1 - side * 0.006, 1, 1))
            self.assertFalse(probe.update(1, 1 - side * 0.001, 1, np.nan))
            for t in range(2, 1 + wait):
                self.assertFalse(probe.update(t, 1, 1, np.nan))
            self.assertTrue(probe.update(1 + wait, 1, 1, 1))
            self.assertEqual(probe.count, 2)

    def test_partial_session_retains_signal_without_same_minute_fill(self):
        raw = fixture()
        set_price(raw, 239, 0.97)
        row, = backtest(instrument(raw, [(30, 1)]))["active"]
        self.assertEqual(row["exit_reason"], "STOP")
        self.assertTrue(row["exit_signal"].endswith("15:00"))
        self.assertIsNone(row["exit_time"])

    def test_equal_high_keeps_original_volume_window(self):
        raw = fixture()
        set_price(raw, 32, 1.01, 34)
        volume = np.ones_like(raw["amt"])
        volume[DAY, 18:33] = 0.5
        volume[DAY, 33] = 50
        out = backtest(instrument(raw, [(30, 1)], volume))
        row, = out["trades"]
        self.assertEqual((row["exit_reason"], row["exit_index"]), ("VOLUME_PEAK", START + 37))

    def test_vwap_grace_counting(self):
        for day, expected in ((0, 46), (1, 250)):
            raw = fixture(days=day + 1)
            set_price(raw, 32 if not day else 240, 1.004, expected + 2)
            row, = backtest(instrument(raw, [(30, -1)]))["trades"]
            self.assertEqual(row["exit_reason"], "VWAP")
            self.assertEqual(row["exit_index"], START + expected + 1)

    def test_reverse_retest_cannot_reuse_old_peak(self):
        probe = Retest(-1, 60, 0.924, 0.929)
        self.assertFalse(probe.update(1, 0.926, 0.928, 1))
        self.assertFalse(probe.armed)
        self.assertIsNone(probe.start)

    def test_retest_checks_whole_volume_history(self):
        probe = Retest(1, 45, 1.0, 1.0)
        probe.update(0, 0.994, 1.0, 1.0)
        probe.update(1, 0.999, 1.0, 2.0)
        for t in range(2, 47):
            self.assertFalse(probe.update(t, 1, 1, 1.2 if t < 40 else 0.5))
        self.assertIsNone(probe.start)


class InputTests(unittest.TestCase):
    def load(self, raw, asset_type, volume=True):
        keys = {"raw_price", "adj_price", "adj_vwap", "adj_prev_close", "tdx_prev_close", "amt", "tradable"}
        data = {("test_" + k if k in keys else k): v for k, v in raw.items() if k != "asset_type"}
        if volume:
            data["test_vol"] = np.ones_like(raw["amt"])
        with TemporaryDirectory() as folder:
            path = Path(folder) / "fixture.npz"
            np.savez(path, **data)
            return load_market(path, "test", asset_type)

    def test_missing_volume_is_reported(self):
        with self.assertRaisesRegex(ValueError, "test_vol"):
            self.load(fixture(), "cyb_etf", volume=False)

    def test_stock_costs_limits_and_forward_only(self):
        for kind, upper in (("sh_main", 11.00), ("cyb_stock", 12.00)):
            for day, cost in (("2023-08-25", 0.0015), ("2023-08-28", 0.0010)):
                raw = fixture(side=1)
                raw["dates"] = [f"2023-08-{n + 1:02d}" for n in range(DAY)] + [day]
                for k in ("adj_price", "adj_vwap", "raw_price", "tdx_prev_close", "adj_prev_close"):
                    raw[k] *= 10
                set_price(raw, 32, 10.30)
                m = self.load(raw, kind)
                self.assertAlmostEqual(m.fc.limit_up[DAY], upper)
                row, = backtest(m)["trades"]
                self.assertEqual((row["side"], row["cost"], row["exit_reason"]), ("FWD", cost, "TRAIL"))
                self.assertAlmostEqual(row["net_ret"], 10.10 / 10.10 - 1 - cost)
            self.assertEqual(backtest(self.load(fixture(side=-1), kind), force_final=True)["trades"], [])
        self.assertEqual(backtest(self.load(fixture(side=-1), "cyb_etf"), force_final=True)["summary"]["n_rev"], 1)

    def test_stock_proximity_to_vwap(self):
        raw = fixture(side=1)
        raw["adj_vwap"][DAY] = 1.0
        set_price(raw, 20, 1.006, 30)
        set_price(raw, 30, 1.010, 240)
        self.assertFalse(self.load(raw, "sh_main").signals.any())
        self.assertEqual(self.load(raw, "cyb_etf").signals[START + 30], 1)


if __name__ == "__main__":
    unittest.main()
