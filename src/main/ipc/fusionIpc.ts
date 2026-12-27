import { DEFAULT_FUSION_STRATEGY_CONFIG, formatFusionPrice } from '../../core/fusionStrategyEngine';
import { getShanghaiParts, timestampToMinuteIndex } from '../../core/tradingClock';
import { SIMULATED_ALERT_PREFIX } from '../../shared/constants';
import { IPC_CHANNELS } from '../../shared/ipc';
import type { AlertEventInput, FusionAlertMeta, FusionPositionRow } from '../../shared/types';
import type { MainIpcContext } from './types';

/** 注册 Fusion 做 T 持仓管理、手动登记、模拟弹窗测试与弹窗关闭 IPC */
export function registerFusionIpcHandlers(ctx: MainIpcContext): void {
  const { ipcMain, runtime } = ctx;

  ipcMain.handle(IPC_CHANNELS.FUSION_GET_POSITIONS, (): FusionPositionRow[] => {
    if (!runtime.database) return [];
    return runtime.database.getFusionPositions();
  });

  ipcMain.handle(
    IPC_CHANNELS.FUSION_CLEAR_POSITION,
    (_event, symbol: string): FusionPositionRow[] => {
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (runtime.scheduler) {
        const rows = runtime.scheduler.clearFusionPosition(normalized);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      runtime.database.deleteFusionPosition(normalized);
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_RECORD_MANUAL_ENTRY,
    (_event, symbol: string, price: number): FusionPositionRow[] => {
      const normalized = typeof symbol === 'string' ? symbol.trim().toUpperCase() : '';
      if (!normalized) {
        throw new Error('标的代码不能为空');
      }
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new Error('买入价格必须为大于 0 的有效数字');
      }
      if (runtime.scheduler) {
        const rows = runtime.scheduler.recordManualFusionEntry(normalized, price);
        void runtime.scheduler.refreshNow().catch(() => {});
        return rows;
      }
      if (!runtime.database) return [];
      const nowMs = Date.now();
      const tradeDate = getShanghaiParts(nowMs).dateStr;
      const watchlistName =
        runtime.database.getWatchlist().find((w) => w.symbol.toUpperCase() === normalized)?.name ??
        normalized;
      runtime.database.upsertFusionPosition({
        symbol: normalized,
        name: watchlistName,
        status: 'OPEN',
        entryDate: tradeDate,
        entryMinuteIndex: timestampToMinuteIndex(nowMs) ?? 0,
        entryPrice: price,
        entryDayMaxPrice: price,
        holdTradingDays: 0,
        lastEvalDate: tradeDate,
        lastEvalMinuteIndex: timestampToMinuteIndex(nowMs),
        refHigh: price,
        seenPullback: false,
        troughSinceHigh: price,
        inSurge: false,
        surgeStartMinuteIndex: null,
        surgeMaxPrice: null,
        surgeVolSum: 0,
        surgeVolCount: 0,
        seenAboveVwap: true,
        belowVwapCount: 0,
        pendingExitReason: null,
        entriesTodayDate: tradeDate,
        entriesTodayCount: 1,
        updatedAt: nowMs,
      });
      return runtime.database.getFusionPositions();
    }
  );

  ipcMain.handle(
    IPC_CHANNELS.FUSION_SIMULATE_ALERT,
    (_event, action: 'BUY' | 'SELL', symbol?: string) => {
      if (runtime.replayEngine) {
        throw new Error('回放模式下禁止触发模拟做 T 弹窗，防止写入实盘告警库。');
      }
      if (!runtime.alertDispatcher) {
        throw new Error('AlertDispatcher is not initialized.');
      }
      if (action !== 'BUY' && action !== 'SELL') {
        throw new Error(`Invalid fusion action: ${String(action)}`);
      }
      const watchlist = runtime.database?.getWatchlist() ?? [];
      const targetSym =
        symbol?.trim().toUpperCase() || watchlist[0]?.symbol.toUpperCase() || '588170.SH';
      const targetName =
        watchlist.find((w) => w.symbol.toUpperCase() === targetSym)?.name ?? '科创半导体ETF';
      const nowMs = Date.now();
      const { dateStr } = getShanghaiParts(nowMs);
      const minuteIndex = timestampToMinuteIndex(nowMs) ?? 30;
      const cfg =
        runtime.monitorSettingsStore?.load().fusionStrategy ?? DEFAULT_FUSION_STRATEGY_CONFIG;
      const triggerPrice = targetSym.startsWith('5') || targetSym.startsWith('1') ? 0.725 : 28.6;
      const vwap = targetSym.startsWith('5') || targetSym.startsWith('1') ? 0.721 : 28.45;
      const entryPrice = targetSym.startsWith('5') || targetSym.startsWith('1') ? 0.715 : 28.1;
      const stopLossPrice =
        action === 'BUY' ? triggerPrice * (1 + cfg.stopLoss) : entryPrice * (1 + cfg.stopLoss);

      const meta: FusionAlertMeta = {
        action,
        preset: cfg.preset,
        triggerPrice,
        vwap,
        etfRoll5: action === 'BUY' ? 1.62 : 0.88,
        mktProjJumpYi5: action === 'BUY' ? 185 : -140,
        spreadPct: action === 'BUY' ? 0.48 : -0.35,
        exitReason: action === 'SELL' ? 'ACT15_T1_NO_NEW_HIGH' : null,
        entryPrice: action === 'BUY' ? triggerPrice : entryPrice,
        unrealizedPct: action === 'SELL' ? 1.4 : 0,
        stopLossPrice,
        limitBlocked: false,
        ruleSummary:
          action === 'BUY'
            ? '缩转放(0.82→1.62x) + 站上均价线 + 大盘预测斜率 +185亿'
            : 'T1·二次冲高缩量未新高（模拟演练）',
        invalidation:
          action === 'BUY'
            ? `跌破 ${formatFusionPrice(stopLossPrice, targetSym)}（-2%）硬止损`
            : 'T 出来的利润不存在卖飞，平仓后等待下次合格信号',
      };

      const simEvent: AlertEventInput = {
        symbol: targetSym,
        name: targetName,
        tradeDate: dateStr,
        minuteIndex,
        eventType: action === 'BUY' ? 'FUSION_BUY' : 'FUSION_SELL',
        direction: null,
        slope: null,
        windowMultiple: null,
        cumRatio: null,
        ruleKey: null,
        fusionMeta: meta,
        message:
          action === 'BUY'
            ? `${SIMULATED_ALERT_PREFIX} 买入触发 ${formatFusionPrice(triggerPrice, targetSym)}（止损 ${formatFusionPrice(stopLossPrice, targetSym)}）`
            : `${SIMULATED_ALERT_PREFIX} T1·二次冲高缩量未新高 ${formatFusionPrice(triggerPrice, targetSym)}（浮盈 +1.40%）`,
        createdAt: nowMs,
      };

      const dispatched = runtime.alertDispatcher.dispatch(simEvent, { isSimulated: true });
      if (cfg.popupWindowEnabled !== false) {
        runtime.windowManager?.showFusionPopup(dispatched);
      }
      return dispatched;
    }
  );

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_DISMISS, (_event, alertId?: number) => {
    runtime.windowManager?.dismissFusionPopup(
      typeof alertId === 'number' && Number.isFinite(alertId) ? alertId : undefined
    );
  });

  ipcMain.handle(IPC_CHANNELS.FUSION_POPUP_GET_QUEUE, () => {
    return runtime.windowManager?.getFusionPopupQueue() ?? [];
  });
}
