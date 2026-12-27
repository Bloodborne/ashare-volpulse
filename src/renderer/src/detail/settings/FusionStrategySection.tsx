import { useState } from 'react';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  getFusionPresetConfig,
} from '../../../../core/fusionStrategyEngine';
import type { FusionStrategyConfig, FusionStrategyPreset, MonitorConfig } from '../../../../shared/types';

export interface FusionStrategySectionProps {
  monitorConfig: MonitorConfig | null;
  savingMonitor: boolean;
  onApplyMonitorPatch: (patch: Partial<MonitorConfig>) => Promise<void>;
}

/** 设置页：Fusion 做 T 实时策略与置顶弹窗配置 */
export function FusionStrategySection({
  monitorConfig,
  savingMonitor,
  onApplyMonitorPatch,
}: FusionStrategySectionProps) {
  const cfg: FusionStrategyConfig =
    monitorConfig?.fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
  const [simFeedback, setSimFeedback] = useState<string | null>(null);
  const [simBusy, setSimBusy] = useState(false);

  const patchFusion = async (patch: Partial<FusionStrategyConfig>) => {
    const base =
      patch.preset && patch.preset !== cfg.preset
        ? {
            ...getFusionPresetConfig(patch.preset),
            enabled: cfg.enabled,
            popupWindowEnabled: cfg.popupWindowEnabled,
          }
        : cfg;
    await onApplyMonitorPatch({
      fusionStrategy: {
        ...base,
        ...patch,
      },
    });
  };

  const handleSimulate = async (action: 'BUY' | 'SELL') => {
    setSimBusy(true);
    setSimFeedback(null);
    try {
      await window.api.simulateFusionAlert(action);
      setSimFeedback(`已触发「${action === 'BUY' ? '买入' : '卖出'}」模拟做 T 置顶弹窗`);
    } catch (err: unknown) {
      setSimFeedback(err instanceof Error ? err.message : String(err));
    } finally {
      setSimBusy(false);
    }
  };

  return (
    <section className="panel-card">
      <h2 className="panel-title">
        <span>Fusion 做 T 实时策略与置顶弹窗提醒</span>
        <span className="badge badge-compact badge-flat">
          {cfg.preset === 'same_freq' ? '低回撤版' : '冠军版 high_avg_ref'}
        </span>
      </h2>

      <div className="setting-row">
        <div>
          <div className="setting-label">启用自选股 Fusion 做 T 实时监控</div>
          <div className="setting-desc">
            自动在底层补采上证50/中证1000 代理黄白剪刀差，逐轮询检测缩转放买点、-2% 硬止损与 T1/T2/T3/T+1 卖点。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.enabled}
            disabled={savingMonitor}
            onChange={(e) => void patchFusion({ enabled: e.target.checked })}
          />
          <span>{cfg.enabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">触发后立刻弹出独立置顶提醒窗</div>
          <div className="setting-desc">
            屏幕右下角置顶弹出且不抢键盘焦点，即使主悬浮窗已隐藏也会立刻弹出提醒并播报专属买卖提示音。
          </div>
        </div>
        <label className="inline-check">
          <input
            type="checkbox"
            checked={cfg.popupWindowEnabled}
            disabled={savingMonitor || !cfg.enabled}
            onChange={(e) => void patchFusion({ popupWindowEnabled: e.target.checked })}
          />
          <span>{cfg.popupWindowEnabled ? '已开启' : '已关闭'}</span>
        </label>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">策略参数预设</div>
          <div className="setting-desc">
            冠军版（`high_avg_ref`）：`d1=15 / d2=10 / buf=0.2% / t_wait=60m`；低回撤版（`same_freq`）：`buf=0.1% / t_wait=45m`。
          </div>
        </div>
        <div className="segmented-group">
          {(
            [
              ['high_avg_ref', '冠军版'],
              ['same_freq', '低回撤版'],
            ] as readonly [FusionStrategyPreset, string][]
          ).map(([val, label]) => (
            <button
              key={val}
              type="button"
              className={`seg-btn ${cfg.preset === val ? 'active' : ''}`}
              disabled={savingMonitor}
              onClick={() => void patchFusion({ preset: val })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="setting-row setting-row-stack">
        <div className="setting-label">核心规则快照（对齐 `docs/fusion-high-avg-ref-strategy.md`）</div>
        <div className="setting-desc">
          入场窗 `09:45–14:30` · 滚动量比 `{cfg.etfShrinkTh} → {cfg.etfExpandTh}x`（跃升 `≥ {cfg.etfTurnDelta}`，上限 `{cfg.etfSpikeCap}x`） ·
          每日限 `{cfg.maxEntriesPerDay}` 笔 · 硬止损 **`{(cfg.stopLoss * 100).toFixed(1)}%`** ·
          宽限 `D1 {cfg.d1Grace}m / D2 {cfg.d2Grace}m` · 破均价缓冲 `{(cfg.vwapBuf * 100).toFixed(2)}% × {cfg.vwapConfirm}m` ·
          二次冲高 `{cfg.tWait}m` · 最晚次日 `14:54` 强平。
        </div>
      </div>

      <div className="setting-row">
        <div>
          <div className="setting-label">即时测试弹窗与提示音</div>
          <div className="setting-desc">
            仅做模拟演练（明确标注「模拟测试」），不会修改实盘持仓跟踪状态。
          </div>
        </div>
        <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-surge"
            disabled={simBusy}
            onClick={() => void handleSimulate('BUY')}
          >
            测试买入弹窗
          </button>
          <button
            type="button"
            className="btn btn-shrink"
            disabled={simBusy}
            onClick={() => void handleSimulate('SELL')}
          >
            测试卖出弹窗
          </button>
        </div>
      </div>
      {simFeedback && (
        <div style={{ fontSize: '12px', color: 'var(--text-secondary)', marginTop: '6px' }}>
          {simFeedback}
        </div>
      )}
    </section>
  );
}
