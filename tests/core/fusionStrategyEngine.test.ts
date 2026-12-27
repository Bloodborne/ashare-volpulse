import { describe, expect, it } from 'vitest';
import type { IntradayPredictionProfile, MinuteTurnoverPoint } from '../../src/core/energyEngine';
import {
  DEFAULT_FUSION_STRATEGY_CONFIG,
  FUSION_SAME_FREQ_CONFIG,
  FusionStrategyEngine,
  computeAshareLimitPrices,
  computeBarVwap,
  computeEtfRoll5Series,
  computeMarketFusionContext,
  getFusionExitReasonLabel,
  getFusionPresetConfig,
  isFusionAlertEventType,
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
  mktCumPctPrev: 0.05,
  mktProjJumpYi5: 120,
  mktCumSlope5d: 0.02,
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

/** 构造在 t=29 恰好满足标的自有 5m 量比缩转放、站上均价线且 5m 动量 > 0 的闭合分钟序列 */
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
  it('computes VWAP with zero/negative/dirty-range guards', () => {
    expect(computeBarVwap(1.02, 1_000_000, 1_000_000)).toBeCloseTo(1.0, 6);
    expect(computeBarVwap(1.0, 0, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1000, 0)).toBeNull();
    expect(computeBarVwap(0, 1000, 1000)).toBeNull();
    // 脏数据（偏离现价超过 ±30%）必须拦截返回 null
    expect(computeBarVwap(1.0, 690, 1000)).toBeNull();
    expect(computeBarVwap(1.0, 1310, 1000)).toBeNull();
  });

  it('computes strict w=5/3w=15 roll5 ratio and skips windows with missing or null bars', () => {
    const bars = buildEntrySignalBars(29);
    const roll5 = computeEtfRoll5Series(bars, 5);

    expect(roll5.has(18)).toBe(false);
    expect(roll5.get(19)).toBeCloseTo(1.0, 6);
    expect(roll5.get(24)).toBeCloseTo(0.5, 6);
    // t=29: mean([25..29])=160, base=mean([10..24])=(10*100+5*50)/15=83.3333...
    expect(roll5.get(29)).toBeCloseTo(160 / (1250 / 15), 6);

    // 若 t=22 的 barTurnover 缺失（null），不得补零，受影响的窗口必须缺失
    const gapped = bars.map((b) => (b.minuteIndex === 22 ? { ...b, barTurnover: null } : b));
    const gappedRoll = computeEtfRoll5Series(gapped, 5);
    expect(gappedRoll.has(19)).toBe(true);
    expect(gappedRoll.has(22)).toBe(false);
    expect(gappedRoll.has(24)).toBe(false);
    expect(gappedRoll.has(29)).toBe(false);
  });

  it('computes decimal ROUND_HALF_UP A-share limit prices for ±20%/±10% ETFs and stocks', () => {
    // 规避 JS 浮点 1.005.toFixed(2) === '1.00' 陷阱
    expect(roundHalfUp(1.005, 2)).toBe(1.01);
    expect(roundHalfUp(1.004, 2)).toBe(1.0);
    expect(roundHalfUp(1.2345, 3)).toBe(1.235);

    // 科创/创业板 ETF ±20% (3位小数)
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
    // 主板 ETF ±10% (3位小数)
    expect(computeAshareLimitPrices('510300.SH', 4.005)).toEqual({
      limitUp: 4.406,
      limitDown: 3.605,
      decimals: 3,
      pct: 0.1,
    });
    // 创业板/科创板股票 ±20% (2位小数)
    expect(computeAshareLimitPrices('300750.SZ', 100.0)).toEqual({
      limitUp: 120.0,
      limitDown: 80.0,
      decimals: 2,
      pct: 0.2,
    });
    // 主板股票 ±10% (2位小数)
    expect(computeAshareLimitPrices('600519.SH', 10.05)).toEqual({
      limitUp: 11.06,
      limitDown: 9.05,
      decimals: 2,
      pct: 0.1,
    });
    expect(computeAshareLimitPrices('600519.SH', 0).limitUp).toBeNull();
  });

  it('computes market fusion context with 10d Bayesian shrinkage, prev_day fallback, 5d slope, and RL2 blocking', () => {
    const prevBars = buildUniformMinuteSeries(240, 50 * YI); // 全天 12000 亿
    const todayBars = buildUniformMinuteSeries(40, 60 * YI);
    // 让 t=39 放量拉升预测全天成交额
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
    expect(ctx10d.spreadPct).toBe(0.1);
    expect(ctx10d.mktProjJumpYi5).not.toBeNull();
    expect(ctx10d.mktProjJumpYi5!).toBeGreaterThan(0);
    expect(ctx10d.mktCumSlope5d).not.toBeNull();
    expect(ctx10d.mktCumSlope5d!).toBeGreaterThan(0);
    expect(ctx10d.rl2Blocked).toBe(false); // 此时放量，不触发 RL2

    // 无 10 日模板时回退昨日权重，且黄白交织 + 同比缩量 <= -10% 触发 RL2 拦截
    const shrinkToday = buildUniformMinuteSeries(40, 40 * YI); // 相对昨日 50 亿/分 = -20%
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
    expect(ctxFallback.mktCumSlope5d).toBeNull();
  });

  it('sanitizes presets and classifies fusion event types and exit labels', () => {
    expect(getFusionPresetConfig('same_freq')).toEqual(FUSION_SAME_FREQ_CONFIG);
    const sanitized = sanitizeFusionStrategyConfig({
      preset: 'same_freq',
      etfW: 99,
      stopLoss: -0.99,
      maxEntriesPerDay: 0,
      mktFilterMode: 'none',
    });
    expect(sanitized.preset).toBe('same_freq');
    expect(sanitized.etfW).toBe(15);
    expect(sanitized.stopLoss).toBe(-0.15);
    expect(sanitized.maxEntriesPerDay).toBe(1);
    expect(sanitized.mktFilterMode).toBe('none');

    expect(isFusionAlertEventType('FUSION_BUY')).toBe(true);
    expect(isFusionAlertEventType('FUSION_SELL')).toBe(true);
    expect(isFusionAlertEventType('PRICE_ABOVE')).toBe(false);
    expect(getFusionExitReasonLabel('ACT15_T1_NO_NEW_HIGH')).toContain('T1');
    expect(getFusionExitReasonLabel('NEXT_DAY_FORCE_T1')).toContain('14:54');
  });
});

describe('FusionStrategyEngine causal state machine', () => {
  it('triggers entry once per closed minute, ignores repeated 3s polls, and respects maxEntriesPerDay', () => {
    const engine = new FusionStrategyEngine();
    const bars = buildEntrySignalBars(29);

    const first = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });

    expect(first.triggeredEvents).toHaveLength(1);
    const ev = first.triggeredEvents[0];
    expect(ev.eventType).toBe('FUSION_BUY');
    expect(ev.ruleKey).toBe('FUSION:588170.SH:BUY:2026-12-25:E1');
    expect(ev.fusionMeta?.triggerPrice).toBe(1.006);
    expect(ev.fusionMeta?.stopLossPrice).toBe(0.986); // 1.006 * 0.98 = 0.98588 -> 0.986
    expect(first.symbolStates['588170.SH'].inPosition).toBe(true);
    expect(first.changedPositions).toHaveLength(1);

    // 同一已闭合分钟内的后续 3 秒轮询：绝不重复触发
    const duplicate = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.007,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(duplicate.triggeredEvents).toHaveLength(0);
    expect(duplicate.symbolStates['588170.SH'].entriesToday).toBe(1);

    // 平仓后同日再次满足入场条件：因 maxEntriesPerDay=1 不再二次买入
    engine.clearPosition('588170.SH', BASE_TS + 10_000);
    const secondTry = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 60_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(secondTry.triggeredEvents).toHaveLength(0);
    expect(secondTry.symbolStates['588170.SH'].statusHint).toBe('今日已触发1次');
  });

  it('protects against early T2 VWAP washout during d1Grace=15 and exits once grace expires', () => {
    const engine = new FusionStrategyEngine();
    engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 29,
      price: 1.0,
      nowMs: BASE_TS,
    });

    // t=30..43（入场后 1..14 分钟）均跌破 0.998*VWAP，但处于 d1Grace=15 宽限期内不触发 T2
    // 同一闭合分钟重复轮询 3 次，验证 belowVwapCount 不会被重复累加
    let cumT = 0;
    let cumV = 0;
    const bars: FusionBarPoint[] = [];
    for (let t = 0; t <= 44; t++) {
      const bt = 100;
      cumT += bt;
      cumV += bt / 1.0;
      bars.push({
        minuteIndex: t,
        price: t >= 30 ? 0.995 : 1.0, // -0.5%，未触发 -2% 硬止损
        cumVolume: cumV,
        cumTurnover: cumT,
        barTurnover: bt,
      });

      if (t >= 30 && t <= 43) {
        for (let poll = 0; poll < 2; poll++) {
          const res = engine.evaluate({
            mode: 'LIVE',
            phase: 'MORNING_SESSION',
            tradeDate: '2026-12-25',
            timestampMs: BASE_TS + t * 60_000 + poll * 3_000,
            globalStale: false,
            marketContext: OK_MARKET_CTX,
            symbols: [
              {
                symbol: '588170.SH',
                name: '科创半导体ETF',
                enabled: true,
                snapshotValid: true,
                price: 0.995,
                prevClose: 1.0,
                minuteIndex: t + 1,
                cumVolume: cumV,
                cumTurnover: cumT,
                todayBars: bars.slice(),
              },
            ],
          });
          expect(res.triggeredEvents).toHaveLength(0);
        }
      }
    }

    // t=44 === 29 + 15，宽限期届满且连续破均价线 >= 5 分钟 -> 触发 T2 卖出
    const exitRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 44 * 60_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.995,
          prevClose: 1.0,
          minuteIndex: 45,
          cumVolume: cumV,
          cumTurnover: cumT,
          todayBars: bars,
        },
      ],
    });
    expect(exitRes.triggeredEvents).toHaveLength(1);
    expect(exitRes.triggeredEvents[0].eventType).toBe('FUSION_SELL');
    expect(exitRes.triggeredEvents[0].fusionMeta?.exitReason).toBe('ACT15_T2_VWAP_BREAK');
    expect(exitRes.symbolStates['588170.SH'].inPosition).toBe(false);
  });

  it('triggers -2% STOP_LOSS immediately on a live tick, ignoring d1Grace and without waiting for bar close', () => {
    const engine = new FusionStrategyEngine();
    engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 29,
      price: 1.0,
      nowMs: BASE_TS,
    });

    const bars = buildEntrySignalBars(29);
    // 仍处于入场当分钟（tClosed=29）且在 d1Grace 内，但实时快照跌至 0.980 (-2%)
    const res = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.98,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });

    expect(res.triggeredEvents).toHaveLength(1);
    expect(res.triggeredEvents[0].eventType).toBe('FUSION_SELL');
    expect(res.triggeredEvents[0].fusionMeta?.exitReason).toBe('STOP_LOSS');
    expect(res.triggeredEvents[0].fusionMeta?.triggerPrice).toBe(0.98);
  });

  it('rolls over overnight position and enforces d2Grace=10 before T2 and 14:54 NEXT_DAY_FORCE_T1', () => {
    const engine = new FusionStrategyEngine();
    engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-24',
      minuteIndex: 100,
      price: 1.0,
      nowMs: BASE_TS - 86_400_000,
    });

    // 次日（2026-12-25）t=0..9 全部低于 VWAP*0.998，受 d2Grace=10 保护不卖出
    let cumT = 0;
    let cumV = 0;
    const bars: FusionBarPoint[] = [];
    for (let t = 0; t <= 10; t++) {
      cumT += 100;
      cumV += 100 / 1.0;
      bars.push({
        minuteIndex: t,
        price: 0.995,
        cumVolume: cumV,
        cumTurnover: cumT,
        barTurnover: 100,
      });

      const res = engine.evaluate({
        mode: 'LIVE',
        phase: 'MORNING_SESSION',
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + t * 60_000,
        globalStale: false,
        marketContext: OK_MARKET_CTX,
        symbols: [
          {
            symbol: '588170.SH',
            name: '科创半导体ETF',
            enabled: true,
            snapshotValid: true,
            price: 0.995,
            prevClose: 1.0,
            minuteIndex: t + 1,
            cumVolume: cumV,
            cumTurnover: cumT,
            todayBars: bars.slice(),
          },
        ],
      });

      if (t < 10) {
        expect(res.triggeredEvents).toHaveLength(0);
        expect(res.symbolStates['588170.SH'].holdTradingDays).toBe(1);
      } else {
        expect(res.triggeredEvents).toHaveLength(1);
        expect(res.triggeredEvents[0].fusionMeta?.exitReason).toBe('ACT15_T2_VWAP_BREAK');
      }
    }

    // 另一只隔夜持仓至 14:54（t=234）：触发 NEXT_DAY_FORCE_T1
    const forceEngine = new FusionStrategyEngine();
    forceEngine.recordManualEntry({
      symbol: '588000.SH',
      name: '科创50ETF',
      tradeDate: '2026-12-24',
      minuteIndex: 50,
      price: 1.0,
      nowMs: BASE_TS - 86_400_000,
    });
    const forceBars = makeBars(
      Array.from({ length: 235 }, () => 100),
      () => 1.01,
      () => 1.0
    );
    const forceRes = forceEngine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588000.SH',
          name: '科创50ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.01,
          prevClose: 1.0,
          minuteIndex: 235,
          cumVolume: forceBars[234].cumVolume,
          cumTurnover: forceBars[234].cumTurnover,
          todayBars: forceBars,
        },
      ],
    });
    expect(forceRes.triggeredEvents).toHaveLength(1);
    expect(forceRes.triggeredEvents[0].fusionMeta?.exitReason).toBe('NEXT_DAY_FORCE_T1');
  });

  it('blocks buys at limit-up and defers sells at limit-down until the first unblock tick', () => {
    const engine = new FusionStrategyEngine();
    const bars = buildEntrySignalBars(29);

    // 涨停（588170.SH prevClose=1.000 -> limitUp=1.200）拦截买入
    const limitUpRes = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.2,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(limitUpRes.triggeredEvents).toHaveLength(0);
    expect(limitUpRes.symbolStates['588170.SH'].inPosition).toBe(false);

    // 持仓遭遇跌停封板（prevClose=1.000 -> limitDown=0.800）触发顺延告警，开板第一笔 tick 立刻补发卖出
    engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 20,
      price: 1.0,
      nowMs: BASE_TS,
    });
    const locked = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 3_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.8,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(locked.triggeredEvents).toHaveLength(1);
    expect(locked.triggeredEvents[0].eventType).toBe('FUSION_SELL');
    expect(locked.triggeredEvents[0].fusionMeta?.limitBlocked).toBe(true);
    expect(locked.symbolStates['588170.SH'].inPosition).toBe(true);
    expect(locked.symbolStates['588170.SH'].pendingExitReason).toBe('STOP_LOSS');

    // 开板（price=0.805 > 0.800）：同一分钟内无需等待闭合立刻补发卖出并平仓
    const unblocked = engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS + 6_000,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 0.805,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(unblocked.triggeredEvents).toHaveLength(1);
    expect(unblocked.triggeredEvents[0].fusionMeta?.limitBlocked).toBe(false);
    expect(unblocked.triggeredEvents[0].ruleKey).toContain('SELL_UNBLOCK');
    expect(unblocked.symbolStates['588170.SH'].inPosition).toBe(false);
  });

  it('triggers T1 no-new-high after 60m shrink surge and T3 afternoon vol stall', () => {
    // T1: 入场价 1.000，回撤 >= 0.5% 至 0.994，反弹至 0.999 开启二次冲高，60 分钟均量比 <= 1.0 且未破 1.001
    const t1Engine = new FusionStrategyEngine();
    t1Engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 20,
      price: 1.0,
      nowMs: BASE_TS,
    });
    const t1Prices = (t: number) => {
      if (t <= 20) return 1.0;
      if (t <= 25) return 0.994; // 回撤 0.6%
      return 0.999; // 反弹到 nearHigh (<= 1.000 * 1.001)，且高于 0.998*VWAP(≈0.998)
    };
    const t1Bars = makeBars(
      Array.from({ length: 87 }, () => 100), // roll5 恒为 1.0 <= shrinkExitThresh(1.0)
      t1Prices,
      () => 0.999
    );
    let t1Exit: string | null = null;
    for (let t = 21; t <= 86; t++) {
      const res = t1Engine.evaluate({
        mode: 'LIVE',
        phase: 'MORNING_SESSION',
        tradeDate: '2026-12-25',
        timestampMs: BASE_TS + t * 60_000,
        globalStale: false,
        marketContext: OK_MARKET_CTX,
        symbols: [
          {
            symbol: '588170.SH',
            name: '科创半导体ETF',
            enabled: true,
            snapshotValid: true,
            price: t1Prices(t),
            prevClose: 1.0,
            minuteIndex: t + 1,
            cumVolume: t1Bars[t].cumVolume,
            cumTurnover: t1Bars[t].cumTurnover,
            todayBars: t1Bars.slice(0, t + 1),
          },
        ],
      });
      if (res.triggeredEvents.length > 0) {
        t1Exit = res.triggeredEvents[0].fusionMeta?.exitReason ?? null;
        expect(t).toBe(86); // t=26 开始二次冲高，26+60=86
        break;
      }
    }
    expect(t1Exit).toBe('ACT15_T1_NO_NEW_HIGH');

    // T3: 午后 t > 119 逼近上午高点 99.9% 且大盘 5 日量能斜率 <= -0.01
    const t3Engine = new FusionStrategyEngine();
    t3Engine.recordManualEntry({
      symbol: '588170.SH',
      name: '科创半导体ETF',
      tradeDate: '2026-12-25',
      minuteIndex: 60,
      price: 1.0,
      nowMs: BASE_TS,
    });
    const t3Bars = makeBars(
      Array.from({ length: 121 }, () => 100),
      (t) => (t === 80 ? 1.05 : t === 120 ? 1.049 : 1.01), // 1.049 >= 1.05 * 0.999
      () => 1.01
    );
    const t3Res = t3Engine.evaluate({
      mode: 'LIVE',
      phase: 'AFTERNOON_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: { ...OK_MARKET_CTX, mktCumSlope5d: -0.015 },
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.049,
          prevClose: 1.0,
          minuteIndex: 121,
          cumVolume: t3Bars[120].cumVolume,
          cumTurnover: t3Bars[120].cumTurnover,
          todayBars: t3Bars,
        },
      ],
    });
    expect(t3Res.triggeredEvents).toHaveLength(1);
    expect(t3Res.triggeredEvents[0].fusionMeta?.exitReason).toBe('ACT15_T3_VOL_STALL');
  });

  it('respects RL2 blocking and hydrate() deduplication across app restart', () => {
    const bars = buildEntrySignalBars(29);

    const rl2Engine = new FusionStrategyEngine();
    const rl2Res = rl2Engine.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: { ...OK_MARKET_CTX, rl2Blocked: true },
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(rl2Res.triggeredEvents).toHaveLength(0);
    expect(rl2Res.symbolStates['588170.SH'].statusHint).toBe('RL2缩量交织避险');

    // 模拟重启水合：当日 E1 ruleKey 已触发 -> 绝不二次推送
    const restarted = new FusionStrategyEngine();
    restarted.hydrate('2026-12-25', [], ['FUSION:588170.SH:BUY:2026-12-25:E1']);
    const afterRestart = restarted.evaluate({
      mode: 'LIVE',
      phase: 'MORNING_SESSION',
      tradeDate: '2026-12-25',
      timestampMs: BASE_TS,
      globalStale: false,
      marketContext: OK_MARKET_CTX,
      symbols: [
        {
          symbol: '588170.SH',
          name: '科创半导体ETF',
          enabled: true,
          snapshotValid: true,
          price: 1.006,
          prevClose: 1.0,
          minuteIndex: 30,
          cumVolume: bars[29].cumVolume,
          cumTurnover: bars[29].cumTurnover,
          todayBars: bars,
        },
      ],
    });
    expect(afterRestart.triggeredEvents).toHaveLength(0);
  });
});
