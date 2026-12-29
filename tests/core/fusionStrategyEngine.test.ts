import { describe, expect, it } from 'vitest';
import { getMarketPhase, timestampToMinuteIndex } from '../../src/core/tradingClock';
import type { IntradayPredictionProfile, MinuteTurnoverPoint } from '../../src/core/energyEngine';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  FusionStrategyEngine,
  computeAshareLimitPrices,
  computeBarVwap,
  computeEtfRoll5Series,
  computeMarketFusionContext,
  getFusionExitReasonLabel,
  getFusionSignalTitle,
  isFusionAlertEventType,
  resolveFusionSymbolStrategy,
  roundHalfUp,
  sanitizeFusionStrategyConfig,
  type FusionBarPoint,
  type FusionMarketContext,
} from '../../src/core/fusionStrategyEngine';

const BASE_TS = Date.parse('2026-12-25T10:00:00+08:00');
const YI = 1e8;

const OK_MARKET_CTX: FusionMarketContext = {
  source: '10d_profile',
  spreadPct: 0.4,
  rl2Blocked: false,
  revRl2BullBlocked: false,
  mktCumPctPrev: 0.05,
  mktProjJumpYi5: 120,
  mktCumSlope5d: 0.02,
};

const WEAK_MARKET_CTX: FusionMarketContext = {
  source: '10d_profile',
  spreadPct: -0.4,
  rl2Blocked: false,
  revRl2BullBlocked: false,
  mktCumPctPrev: -0.05,
  mktProjJumpYi5: -120,
  mktCumSlope5d: -0.02,
};

function makeBars(
  minuteTurnovers: readonly number[],
  priceFn: (t: number) => number,
  vwapPriceFn: (t: number) => number = () => 1.0
): FusionBarPoint[] {
  const bars: FusionBarPoint[] = [];
  let cumTurnover = 0;
  let cumVolume = 0;
  for (let t = 0; t < minuteTurnovers.length; t++) {
    const bt = minuteTurnovers[t];
    cumTurnover += bt;
    cumVolume += bt / vwapPriceFn(t);
    bars.push({
      minuteIndex: t,
      price: priceFn(t),
      cumVolume,
      cumTurnover,
      barTurnover: bt,
    });
  }
  return bars;
}

/** 构造在 t=29 恰好满足正 T 缩转放、站上均价线且 5m 动量 > 0 的闭合分钟序列 */
function buildEntrySignalBars(upToMinute = 29): FusionBarPoint[] {
  const turnovers: number[] = [];
  for (let t = 0; t <= upToMinute; t++) {
    if (t <= 19) turnovers.push(100);
    else if (t <= 24) turnovers.push(50);
    else if (t <= 29) turnovers.push(160);
    else turnovers.push(100);
  }
  return makeBars(
    turnovers,
    (t) => (t < 29 ? 1.0 : t === 29 ? 1.005 : 1.006),
    () => 1.0
  );
}

/** 构造在 t=29 恰好满足反 T 放量砸盘、跌破均价线且 5m 动量 < 0 的闭合分钟序列 */
function buildReverseSignalBars(upToMinute = 29): FusionBarPoint[] {
  const turnovers: number[] = [];
  for (let t = 0; t <= upToMinute; t++) {
    if (t <= 19) turnovers.push(100);
    else if (t <= 24) turnovers.push(50);
    else if (t <= 29) turnovers.push(160);
    else turnovers.push(100);
  }
  return makeBars(
    turnovers,
    (t) => (t < 29 ? 1.0 : t === 29 ? 0.995 : 0.994),
    () => 1.0
  );
}

function buildUniformMinuteSeries(count: number, perMinute: number): MinuteTurnoverPoint[] {
  const out: MinuteTurnoverPoint[] = [];
  let cum = 0;
  for (let t = 0; t < count; t++) {
    cum += perMinute;
    out.push({ minuteIndex: t, cumTurnover: cum });
  }
  return out;
}

describe('fusionStrategyEngine pure helpers', () => {
  it('routes ETFs to fusion-12.28, A-share stocks to stock_4249, and ignores indices', () => {
    expect(resolveFusionSymbolStrategy('588000.SH')).toBe('fusion-12.28');
    expect(resolveFusionSymbolStrategy('159915.SZ')).toBe('fusion-12.28');
    expect(resolveFusionSymbolStrategy('588170.SH')).toBe('fusion-12.28');
    expect(resolveFusionSymbolStrategy('603986.SH')).toBe('stock_4249');
    expect(resolveFusionSymbolStrategy('300750.SZ')).toBe('stock_4249');
    expect(resolveFusionSymbolStrategy('302132.SZ')).toBe('stock_4249');
    expect(resolveFusionSymbolStrategy('000001.SH')).toBeNull();
    expect(resolveFusionSymbolStrategy('399006.SZ')).toBeNull();
  });

  it('computes VWAP with zero/negative/dirty-range guards', () => {
    expect(computeBarVwap(1.02, 1_000_000, 1_000_000)).toBeCloseTo(1.0, 6);
    expect(computeBarVwap(1.0, 0, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1000, 0)).toBeNull();
    expect(computeBarVwap(0, 1000, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 690, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1310, 1000)).toBeNull();
  });

  it('computes strict w=5/3w=15 roll5 ratio and skips windows with missing or null bars', () => {
    const bars = buildEntrySignalBars(29);
    const roll5 = computeEtfRoll5Series(bars, 5);

    expect(roll5.has(18)).toBe(false);
    expect(roll5.get(19)).toBeCloseTo(1.0, 6);
    expect(roll5.get(24)).toBeCloseTo(0.5, 6);
    expect(roll5.get(29)).toBeCloseTo(160 / (1250 / 15), 6);

    const gapped = bars.map((b) => (b.minuteIndex === 22 ? { ...b, barTurnover: null } : b));
    const gappedRoll = computeEtfRoll5Series(gapped, 5);
    expect(gappedRoll.has(19)).toBe(true);
    expect(gappedRoll.has(22)).toBe(false);
    expect(gappedRoll.has(24)).toBe(false);
    expect(gappedRoll.has(29)).toBe(false);
  });

  it('computes decimal ROUND_HALF_UP A-share limit prices for ±20%/±10% ETFs and stocks including 302 prefix', () => {
    expect(roundHalfUp(1.005, 2)).toBe(1.01);
    expect(roundHalfUp(1.004, 2)).toBe(1.0);
    expect(roundHalfUp(1.2345, 3)).toBe(1.235);

    expect(computeAshareLimitPrices('588170.SH', 1.234)).toEqual({
      limitUp: 1.481,
      limitDown: 0.987,
      decimals: 3,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('159915.SZ', 2.0)).toEqual({
      limitUp: 2.4,
      limitDown: 1.6,
      decimals: 3,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('510300.SH', 4.005)).toEqual({
      limitUp: 4.406,
      limitDown: 3.605,
      decimals: 3,
      pct: 0.1,
    });
    expect(computeAshareLimitPrices('302132.SZ', 50.0)).toEqual({
      limitUp: 60.0,
      limitDown: 40.0,
      decimals: 2,
      pct: 0.2,
    });
    expect(computeAshareLimitPrices('600519.SH', 10.05)).toEqual({
      limitUp: 11.06,
      limitDown: 9.05,
      decimals: 2,
      pct: 0.1,
    });
    expect(computeAshareLimitPrices('600519.SH', 0).limitUp).toBeNull();
  });

  it('computes market fusion context with 10d shrinkage, fallback, RL2 shrink block, and reverse RL2 bull block', () => {
    const prevBars = buildUniformMinuteSeries(240, 50 * YI);
    const todayBars = buildUniformMinuteSeries(40, 60 * YI);
    todayBars[39] = { minuteIndex: 39, cumTurnover: todayBars[38].cumTurnover + 180 * YI };

    const minuteShares = new Map<number, number>();
    for (let t = 0; t < 240; t++) {
      minuteShares.set(t, (t + 1) / 240);
    }
    const profile: IntradayPredictionProfile = {
      sampleDays: 10,
      avgFullDayTurnover: 12000 * YI,
      avgAuctionShare: null,
      minuteShares,
    };
    const baseline5dBars = buildUniformMinuteSeries(240, 60 * YI);

    const ctx10d = computeMarketFusionContext({
      todayBars,
      prevBars,
      prevFullDayTurnover: 12000 * YI,
      predictionProfile: profile,
      baseline5dBars,
      csi1000ChangePct: 0.3,
      sse50ChangePct: 0.2,
      minuteIndex: 39,
      currentTodayCumTurnover: todayBars[39].cumTurnover,
      config: DEFAULT_FUSION_STRATEGY_CONFIG,
    });
    expect(ctx10d.source).toBe('10d_profile');
    expect(ctx10d.spreadPct).toBeCloseTo(0.1, 12);
    expect(ctx10d.mktProjJumpYi5!).toBeGreaterThan(0);
    expect(ctx10d.mktCumSlope5d!).toBeGreaterThan(0);
    expect(ctx10d.rl2Blocked).toBe(false);
    // |spread|=0.10 <= 0.25 且同比显著放量 >= +10% -> 拦截反 T 卖开
    expect(ctx10d.revRl2BullBlocked).toBe(true);

    const shrinkToday = buildUniformMinuteSeries(40, 40 * YI);
    const ctxFallback = computeMarketFusionContext({
      todayBars: shrinkToday,
      prevBars,
      prevFullDayTurnover: 12000 * YI,
      predictionProfile: null,
      baseline5dBars: null,
      csi1000ChangePct: 0.1,
      sse50ChangePct: 0.0,
      minuteIndex: 39,
      currentTodayCumTurnover: shrinkToday[39].cumTurnover,
      config: DEFAULT_FUSION_STRATEGY_CONFIG,
    });
    expect(ctxFallback.source).toBe('prev_day_fallback');
    expect(ctxFallback.mktCumPctPrev).toBeCloseTo(-0.2, 6);
    expect(ctxFallback.rl2Blocked).toBe(true);
    expect(ctxFallback.revRl2BullBlocked).toBe(false);
  });

  it('旧配置只保留三个开关，不能覆盖固定的策略参数', () => {
    const sanitized = sanitizeFusionStrategyConfig({
      enabled: false,
      popupWindowEnabled: false,
      etfReverseEnabled: false,
      preset: 'same_freq',
      etfW: 15,
      maxEntriesPerDay: 4,
      stopLoss: -0.15,
      revStopLoss: -0.15,
      mktFilterMode: 'none',
    });
    const engine = new FusionStrategyEngine(sanitized);
    expect(engine.getConfig()).toEqual({
      ...DEFAULT_FUSION_STRATEGY_CONFIG,
      enabled: false,
      popupWindowEnabled: false,
      etfReverseEnabled: false,
    });
    engine.updateConfig({ etfW: 6, maxEntriesPerDay: 2 });
    expect(engine.getConfig()).toMatchObject({ etfW: 5, maxEntriesPerDay: 1, stopLoss: -0.02, revStopLoss: -0.02 });
  });

  it('区分正反 T 的买入、卖出和退出原因', () => {
    expect(isFusionAlertEventType('FUSION_BUY')).toBe(true);
    expect(isFusionAlertEventType('FUSION_SELL')).toBe(true);
    expect(isFusionAlertEventType('PRICE_ABOVE')).toBe(false);
    expect(getFusionSignalTitle({ tradeSide: 'REV', isEntry: true }, 'FUSION_SELL')).toBe('ETF反T卖开');
    expect(getFusionSignalTitle({ tradeSide: 'REV', isEntry: false }, 'FUSION_BUY')).toBe('ETF反T买回');
    expect(getFusionSignalTitle({ strategyId: 'fusion-12.28', tradeSide: 'FWD', isEntry: true }, 'FUSION_BUY')).toBe('正T买入');
    expect(getFusionSignalTitle({ strategyId: 'fusion-12.28', tradeSide: 'FWD', isEntry: false }, 'FUSION_SELL')).toBe('正T卖出');
    expect(getFusionSignalTitle({ strategyId: 'etf_dual_t_mutex' }, 'FUSION_BUY')).toBe('做T买入');
    expect(getFusionSignalTitle({ strategyId: 'stock_4249' }, 'FUSION_SELL')).toBe('正T卖出');
    expect(getFusionExitReasonLabel('REV_STOP_LOSS')).toContain('防卖飞');
    expect(getFusionExitReasonLabel('REV_NEXT_DAY_FORCE_T1')).toContain('14:55');
    expect(getFusionExitReasonLabel('RETEST_45')).toContain('45');
    expect(getFusionExitReasonLabel('SHRINK_BREAKOUT')).toContain('缩量');
    expect(getFusionExitReasonLabel('REV_DEEP_REBOUND')).toContain('反弹');
  });
});

const ETF = '588000.SH';
const STOCK = '603986.SH';
const TODAY = '2026-12-25';
const NEXT = '2026-12-28';
const NEUTRAL: FusionMarketContext = { ...OK_MARKET_CTX, mktProjJumpYi5: 0, mktCumSlope5d: 0 };

interface PollOptions {
  symbol?: string;
  date?: string;
  market?: FusionMarketContext;
  forceFinal?: boolean;
  stale?: boolean;
  snapshotPrice?: number;
}

// t 表示刚刚闭合的分钟线。11:30 和 15:00 的时钟索引停留在最后一根。
function poll(
  engine: FusionStrategyEngine, bars: FusionBarPoint[], t: number, options: PollOptions = {}
) {
  const { date = TODAY, symbol = ETF, market = NEUTRAL } = options;
  const stamp = Date.parse(date + 'T09:31:00+08:00') + (t + (t >= 120 ? 90 : 0)) * 60_000;
  const bar = bars[t];
  return engine.evaluate({
    mode: 'LIVE',
    phase: getMarketPhase(stamp, new Set([date])),
    tradeDate: date,
    timestampMs: stamp,
    globalStale: options.stale ?? false,
    marketContext: market,
    forceFinal: options.forceFinal,
    symbols: [{
      symbol, name: symbol, snapshotValid: true, enabled: true,
      price: options.snapshotPrice ?? bar.price,
      prevClose: 1.0,
      minuteIndex: timestampToMinuteIndex(stamp),
      cumVolume: bar.cumVolume,
      cumTurnover: bar.cumTurnover,
      todayBars: bars.slice(0, t + 1),
    }],
  });
}

function replay(
  engine: FusionStrategyEngine, bars: FusionBarPoint[], start: number, end: number, options?: PollOptions
) {
  const events = [];
  for (let k = start; k <= end; k++) events.push(...poll(engine, bars, k, options).triggeredEvents);
  return events;
}

function patchBar(bars: FusionBarPoint[], k: number, data: Partial<FusionBarPoint>) {
  bars[k] = { ...bars[k], ...data };
}

function flat(price = 1): FusionBarPoint[] {
  return makeBars(Array(240).fill(100), () => price);
}

function twoSignals(second: 'FWD' | 'REV' = 'REV') {
  const amounts = Array.from({ length: 240 }, (_, k) => {
    if ((k >= 20 && k <= 24) || (k >= 50 && k <= 54)) return 50;
    if ((k >= 25 && k <= 29) || (k >= 55 && k <= 59)) return 160;
    return 100;
  });
  return makeBars(amounts, (k) => {
    if (k < 29) return 1;
    if (k < 59) return 1.006;
    return second === 'REV' ? 0.995 : 1.012;
  });
}

describe('fusion-12.28 开仓与成交', () => {
  it('闭合时只发委托，下一根收盘成交，重复轮询与重启不重复报点', () => {
    const bars = buildEntrySignalBars(31);
    const engine = new FusionStrategyEngine();
    const pending = poll(engine, bars, 29);
    expect(pending.triggeredEvents).toHaveLength(0);
    expect(engine.getPositions().find((p) => p.side === 'FWD')?.tracking?.order?.minute).toBe(29);

    const restored = new FusionStrategyEngine();
    restored.hydrate(TODAY, structuredClone(engine.getPositions()), []);
    const fill = poll(restored, bars, 30, { snapshotPrice: 1.145 });
    expect(fill.triggeredEvents).toHaveLength(1);
    expect(fill.triggeredEvents[0]).toMatchObject({
      eventType: 'FUSION_BUY', minuteIndex: 30,
      fusionMeta: {
        strategyId: 'fusion-12.28', tradeSide: 'FWD', isEntry: true, signalMinuteIndex: 29,
        signalDate: TODAY, triggerPrice: bars[30].price, targetWeight: 0.3,
      },
    });
    expect(poll(restored, bars, 30).triggeredEvents).toHaveLength(0);
    const again = new FusionStrategyEngine();
    again.hydrate(TODAY, structuredClone(restored.getPositions()), [fill.triggeredEvents[0].ruleKey!]);
    expect(replay(again, bars, 30, 31)).toHaveLength(0);
  });

  it('个股只做正 T，要求近三分钟贴线，ETF 不要求', () => {
    const stock = { symbol: STOCK };
    expect(replay(new FusionStrategyEngine(), buildReverseSignalBars(31), 29, 31, stock)).toHaveLength(0);
    const first = replay(new FusionStrategyEngine(), buildEntrySignalBars(30), 29, 30, stock);
    expect(first[0].fusionMeta).toMatchObject({ strategyId: 'stock_4249', tradeSide: 'FWD' });
    const far = buildEntrySignalBars(30);
    for (let i = 26; i < 29; i++) patchBar(far, i, { price: 1.004 });
    expect(replay(new FusionStrategyEngine(), far, 29, 30, stock)).toHaveLength(0);
    expect(replay(new FusionStrategyEngine(), far, 29, 30)).toHaveLength(1);
  });

  it('两侧分别执行市场方向、RL2 与 ETF 反 T 开仓开关', () => {
    const buys = buildEntrySignalBars(30);
    const sells = buildReverseSignalBars(30);
    for (const market of [WEAK_MARKET_CTX, { ...OK_MARKET_CTX, rl2Blocked: true }]) {
      expect(replay(new FusionStrategyEngine(), buys, 29, 30, { market })).toHaveLength(0);
    }
    for (const market of [OK_MARKET_CTX, { ...WEAK_MARKET_CTX, revRl2BullBlocked: true }]) {
      expect(replay(new FusionStrategyEngine(), sells, 29, 30, { market })).toHaveLength(0);
    }
    const off = new FusionStrategyEngine({ etfReverseEnabled: false });
    expect(replay(off, sells, 29, 30)).toHaveLength(0);
    expect(replay(new FusionStrategyEngine(), buys, 29, 30, { stale: true })).toHaveLength(0);
  });

  it('涨停禁买、跌停禁卖，开仓分钟无量或无有效价格时不成交', () => {
    for (const [bars, price] of [
      [buildEntrySignalBars(30), 1.2], [buildReverseSignalBars(30), 0.8],
      [buildEntrySignalBars(30), 0],
    ] as const) {
      patchBar(bars, 30, { price });
      expect(replay(new FusionStrategyEngine(), bars, 29, 30)).toHaveLength(0);
    }
    const bars = buildEntrySignalBars(32);
    patchBar(bars, 30, { barVolume: 0, price: 1 });
    patchBar(bars, 31, { price: 1 });
    expect(replay(new FusionStrategyEngine(), bars, 29, 32)).toHaveLength(0);
  });
});

describe('正反 T 独立持仓、恢复与交收', () => {
  it('两个方向均可持仓，不能互相平仓，手动清除只操作指定方向', () => {
    const engine = new FusionStrategyEngine();
    const bars = twoSignals();
    const events = replay(engine, bars, 29, 60);
    expect(events.map((e) => [e.eventType, e.minuteIndex, e.fusionMeta?.tradeSide])).toEqual([
      ['FUSION_BUY', 30, 'FWD'], ['FUSION_SELL', 60, 'REV'],
    ]);
    const states = poll(engine, bars, 60).symbolStates[ETF].bySide!;
    expect(states.FWD).toMatchObject({ inPosition: true, availShares: 1, frozenShares: 1 });
    expect(states.REV).toMatchObject({ inPosition: true, availShares: 0, frozenShares: 0 });

    const restored = new FusionStrategyEngine();
    restored.hydrate(TODAY, structuredClone(engine.getPositions()), []);
    restored.clearPosition(ETF, BASE_TS, 'FWD');
    expect(restored.getPositions().find((p) => p.side === 'REV')?.status).toBe('OPEN');
    expect(restored.getPositions().find((p) => p.side === 'FWD')?.status).toBe('CLOSED');
    const exit = replay(engine, bars, 61, 64);
    expect(exit).toHaveLength(1);
    expect(exit[0].fusionMeta).toMatchObject({ tradeSide: 'FWD', isEntry: false, exitReason: 'ACT15_T2_VWAP_BREAK' });
    expect(engine.getPositions().find((p) => p.side === 'REV')?.status).toBe('OPEN');
  });

  it('清除已成交的正 T 不返还当日开仓名额', () => {
    const engine = new FusionStrategyEngine();
    const bars = twoSignals('FWD');
    expect(replay(engine, bars, 29, 30)).toHaveLength(1);
    engine.clearPosition(ETF, BASE_TS, 'FWD');
    expect(replay(engine, bars, 31, 60)).toHaveLength(0);
  });

  it('反 T 次日回补后本方向冻结，无法借用正 T 的底仓再卖出', () => {
    const engine = new FusionStrategyEngine();
    expect(replay(engine, buildReverseSignalBars(30), 29, 30)).toHaveLength(1);
    const day = buildReverseSignalBars(31);
    for (let t = 0; t <= 10; t++) patchBar(day, t, { price: 1.005 });
    const events = replay(engine, day, 0, 31, { date: NEXT });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ minuteIndex: 11, fusionMeta: { tradeSide: 'REV', exitReason: 'REV_RECLAIM_VWAP' } });
    expect(poll(engine, day, 31, { date: NEXT }).symbolStates[ETF].bySide!.REV)
      .toMatchObject({ inPosition: false, availShares: 0, frozenShares: 1 });
  });
});

describe('独立平仓计时与撮合', () => {
  it.each(['FWD', 'REV'] as const)('%s 均价线连续 5 根且满 15 分钟才触发', (side) => {
    const bars = side === 'FWD' ? buildEntrySignalBars(46) : buildReverseSignalBars(46);
    for (let k = 31; k <= 46; k++) patchBar(bars, k, { price: side === 'FWD' ? 0.996 : 1.004 });
    const engine = new FusionStrategyEngine();
    const market = side === 'FWD' ? OK_MARKET_CTX : WEAK_MARKET_CTX;
    const events = replay(engine, bars, 29, 46, { market });
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      minuteIndex: 46, eventType: side === 'FWD' ? 'FUSION_SELL' : 'FUSION_BUY',
      fusionMeta: { signalMinuteIndex: 45, isEntry: false, tradeSide: side,
        exitReason: side === 'FWD' ? 'ACT15_T2_VWAP_BREAK' : 'REV_RECLAIM_VWAP' },
    });
  });

  it.each(['FWD', 'REV'] as const)('%s 硬止损不受宽限，退出遇无量、封板时顺延', (side) => {
    const bars = side === 'FWD' ? buildEntrySignalBars(34) : buildReverseSignalBars(34);
    patchBar(bars, 31, { price: side === 'FWD' ? 0.98 : 1.02 });
    patchBar(bars, 32, { barVolume: 0 });
    patchBar(bars, 33, { price: side === 'FWD' ? 0.8 : 1.2 });
    const engine = new FusionStrategyEngine();
    const entry = replay(engine, bars, 29, 30);
    expect(entry).toHaveLength(1);
    // 已卖开的反 T 即使关闭新开仓开关也应回补。
    engine.updateConfig({ etfReverseEnabled: false });
    expect(replay(engine, bars, 31, 33)).toHaveLength(0);
    const restored = new FusionStrategyEngine({ etfReverseEnabled: false });
    restored.hydrate(TODAY, structuredClone(engine.getPositions()), []);
    const events = poll(restored, bars, 34).triggeredEvents;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      minuteIndex: 34,
      fusionMeta: { signalMinuteIndex: 31, exitReason: side === 'FWD' ? 'STOP_LOSS' : 'REV_STOP_LOSS' },
    });
  });

  it('正 T 平高重置移动止盈时钟，回落 1.5% 后仍需等待 15 个交易分钟', () => {
    const bars = buildEntrySignalBars(51);
    for (const t of [31, 35]) patchBar(bars, t, { price: 1.022 });
    const events = replay(new FusionStrategyEngine(), bars, 29, 51);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      minuteIndex: 51, fusionMeta: { signalMinuteIndex: 50, exitReason: 'TRAILING_DRAWDOWN' },
    });
  });

  it('缩量看成交份额，平高不重算，随后回落连续 3 根即发信号', () => {
    const bars = buildEntrySignalBars(36);
    for (let t = 0; t <= 32; t++) patchBar(bars, t, { barVolume: t < 17 ? 100 : 50 });
    patchBar(bars, 31, { price: 1.012 });
    patchBar(bars, 32, { price: 1.012, barVolume: 1000 });
    const events = replay(new FusionStrategyEngine(), bars, 29, 36);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({
      minuteIndex: 36, fusionMeta: { signalMinuteIndex: 35, exitReason: 'SHRINK_BREAKOUT' },
    });
  });

  it('缩量退出至迟 14:56 成交，逾时失效，其余退出可继续顺延', () => {
    const bars = buildEntrySignalBars(236);
    for (let k = 201; k <= 230; k++) patchBar(bars, k, { barVolume: k < 216 ? 100 : 50 });
    patchBar(bars, 230, { price: 1.012 });
    patchBar(bars, 234, { barVolume: 0 });
    const run = () => replay(new FusionStrategyEngine(), bars, 29, 236);
    expect(run()[1]).toMatchObject({ minuteIndex: 235, fusionMeta: { exitReason: 'SHRINK_BREAKOUT' } });
    patchBar(bars, 235, { barVolume: 0 });
    expect(run()).toHaveLength(1);
    patchBar(bars, 234, { price: 0.97 });
    expect(run()[1]).toMatchObject({ minuteIndex: 236, fusionMeta: { exitReason: 'STOP_LOSS' } });
  });

  it('反 T 深跌后反弹以最低价为基准，跨交易日延续低点', () => {
    const engine = new FusionStrategyEngine();
    const bars = buildReverseSignalBars(31);
    patchBar(bars, 31, { price: 0.958 });
    expect(replay(engine, bars, 29, 31)).toHaveLength(1);
    const next = flat(0.962);
    const events = replay(engine, next, 0, 1, { date: NEXT });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      minuteIndex: 1, fusionMeta: { signalMinuteIndex: 0, exitReason: 'REV_DEEP_REBOUND' },
    });
  });

  it.each(['FWD', 'REV'] as const)('%s 二冲或二探计时含首尾，45/60 分钟分开判断', (side) => {
    const bars = side === 'FWD' ? buildEntrySignalBars(93) : buildReverseSignalBars(93);
    const sign = side === 'FWD' ? 1 : -1;
    patchBar(bars, 31, { price: 1 - sign * 0.001 });
    for (let k = 32; k <= 93; k++) patchBar(bars, k, { price: 1 + sign * 0.005, barTurnover: 10 });
    const market = side === 'FWD' ? OK_MARKET_CTX : WEAK_MARKET_CTX;
    const events = replay(new FusionStrategyEngine(), bars, 29, 93, { market });
    expect(events).toHaveLength(2);
    const signal = side === 'FWD' ? 77 : 92;
    expect(events[1]).toMatchObject({
      minuteIndex: signal + 1,
      fusionMeta: { signalMinuteIndex: signal, exitReason: side === 'FWD' ? 'RETEST_45' : 'REV_T1_NO_NEW_LOW' },
    });
  });

  it.each(['FWD', 'REV'] as const)('%s 午后才允许上午极值与大盘斜率共同退出', (side) => {
    const bars = side === 'FWD' ? buildEntrySignalBars(121) : buildReverseSignalBars(121);
    const engine = new FusionStrategyEngine();
    expect(replay(engine, bars, 29, 118)).toHaveLength(1);
    const market = side === 'FWD' ? WEAK_MARKET_CTX : OK_MARKET_CTX;
    const events = replay(engine, bars, 119, 121, { market });
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      minuteIndex: 121,
      fusionMeta: { signalMinuteIndex: 120, exitReason: side === 'FWD' ? 'ACT15_T3_VOL_STALL' : 'REV_T3_VOL_RECOVER' },
    });
  });

  it('仅指定样本末日才于首日 14:55 强平，正常隔夜至次日 14:56 平仓', () => {
    const bars = buildReverseSignalBars(239);
    const engine = new FusionStrategyEngine();
    expect(replay(engine, bars, 29, 239)).toHaveLength(1);
    const next = replay(engine, flat(0.994), 0, 235, { date: NEXT });
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({
      minuteIndex: 235, fusionMeta: { signalMinuteIndex: 234, exitReason: 'REV_NEXT_DAY_FORCE_T1' },
    });
    const force = replay(new FusionStrategyEngine(), bars, 29, 235, { forceFinal: true });
    expect(force[1]).toMatchObject({
      minuteIndex: 235, fusionMeta: { signalMinuteIndex: 234, exitReason: 'REV_EOD_FORCE_T0' },
    });
  });

  it('15:00 首次止损不会同分钟成交，次日 09:31 使用新日价格', () => {
    const engine = new FusionStrategyEngine();
    const bars = buildEntrySignalBars(239);
    patchBar(bars, 239, { price: 0.975 });
    expect(replay(engine, bars, 29, 239)).toHaveLength(1);
    const events = poll(engine, flat(0.978), 0, { date: NEXT }).triggeredEvents;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      tradeDate: NEXT, minuteIndex: 0,
      fusionMeta: { signalDate: TODAY, signalMinuteIndex: 239, triggerPrice: 0.978, exitReason: 'STOP_LOSS' },
    });
  });
});

describe('独立引擎的会话边界与兼容性', () => {
  function signalAt(at: number) {
    const amounts = Array.from({ length: 240 }, (_, t) => {
      if (t >= at - 9 && t <= at - 5) return 50;
      if (t >= at - 4 && t <= at) return 160;
      return 100;
    });
    return makeBars(amounts, (t) => t < at ? 1 : 1.005);
  }

  it('11:30 信号在 13:01 成交，14:30 仍可开仓，14:31 的新信号不再参与', () => {
    for (const t of [119, 209]) {
      const events = replay(new FusionStrategyEngine(), signalAt(t), t, t + 1);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ minuteIndex: t + 1, fusionMeta: { signalMinuteIndex: t } });
    }
    expect(replay(new FusionStrategyEngine(), signalAt(210), 210, 211)).toHaveLength(0);
  });

  it('老版本开仓记录去重，不阻挡另一方向', () => {
    const engine = new FusionStrategyEngine();
    engine.hydrate(TODAY, [], [`FUSION:${ETF}:BUY:${TODAY}:E1`]);
    const events = replay(engine, twoSignals(), 29, 60);
    expect(events).toHaveLength(1);
    expect(events[0].fusionMeta).toMatchObject({ tradeSide: 'REV', isEntry: true });
  });

  it('断线期间仅补算已下达的开仓和退出，不用最新价替代历史成交价', () => {
    const engine = new FusionStrategyEngine();
    const bars = buildEntrySignalBars(38);
    poll(engine, bars, 29);
    patchBar(bars, 31, { price: 0.97 });
    patchBar(bars, 32, { price: 0.975 });
    const recovered = poll(engine, bars, 38).triggeredEvents;
    expect(recovered.map(({ minuteIndex, fusionMeta }) => [minuteIndex, fusionMeta?.triggerPrice]))
      .toEqual([[30, 1.006], [32, 0.975]]);
    expect(poll(engine, bars, 38).triggeredEvents).toHaveLength(0);
  });

  it('隔夜正 T 平仓后还能用成交分钟的收盘信号开第二天的新正 T', () => {
    const engine = new FusionStrategyEngine();
    replay(engine, buildEntrySignalBars(30), 29, 30);
    const next = buildEntrySignalBars(30);
    for (let t = 24; t <= 28; t++) patchBar(next, t, { price: 0.997 });
    const events = replay(engine, next, 0, 30, { date: NEXT });
    const entries = events.filter((e) => e.fusionMeta?.tradeSide === 'FWD');
    expect(entries.map((e) => [e.minuteIndex, e.fusionMeta?.isEntry, e.fusionMeta?.signalMinuteIndex]))
      .toEqual([[29, false, 28], [30, true, 29]]);
    expect(events.filter((e) => e.fusionMeta?.tradeSide === 'REV')).toMatchObject([
      { minuteIndex: 29, fusionMeta: { isEntry: true, signalMinuteIndex: 28 } },
    ]);
  });

  it('正 T 平仓与反 T 开仓可在同一分钟分别产生成交', () => {
    const engine = new FusionStrategyEngine();
    const bars = twoSignals();
    // 正 T 于 59 硬止损，同时反 T 于 59 出现卖开机会。
    patchBar(bars, 59, { price: 0.985 });
    patchBar(bars, 60, { price: 0.986 });
    const events = replay(engine, bars, 29, 60).filter((e) => e.minuteIndex === 60);
    expect(events).toHaveLength(2);
    expect(events.every((e) => e.eventType === 'FUSION_SELL')).toBe(true);
    expect(new Set(events.map((e) => e.fusionMeta?.tradeSide))).toEqual(new Set(['FWD', 'REV']));
    expect(new Set(events.map((e) => e.ruleKey)).size).toBe(2);
  });
});
