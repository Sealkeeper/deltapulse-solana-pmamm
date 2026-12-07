import { describe, expect, it } from "vitest";
import {
  analyzeGroupCoherence,
  buildLiquidityDecayCurve,
  comparePerpVsBinaryPayoff,
  computeDigitalOptionGreeks,
  computePerpDeltaHedge,
  quoteFeeAwareSwap,
} from "./quant";

describe("DeltaPulse quant engine", () => {
  it("prices an at-the-money digital barrier near 50% with positive delta", () => {
    const g = computeDigitalOptionGreeks({
      spotPrice: 63,
      strikePrice: 63,
      timeRemainingSecs: 7 * 86400,
      annualVolPct: 75,
      fundingAprPct: 0,
      marketYesPrice: 0.45,
    });
    expect(g.fairProbability).toBeGreaterThan(0.45);
    expect(g.fairProbability).toBeLessThan(0.52);
    expect(g.deltaPerDollar).toBeGreaterThan(0);
    expect(g.edgeBps).toBeGreaterThan(0);
  });

  it("recommends a short perp hedge for a long YES barrier position and flattens small spot shocks", () => {
    const plan = computePerpDeltaHedge({
      netYesEquivalent: 200,
      spotPrice: 62.75,
      strikePrice: 66,
      timeRemainingSecs: 10 * 86400,
      annualVolPct: 78,
      fundingAprPct: 10,
      marketYesPrice: 0.42,
    });
    expect(plan.directionLabel).toBe("SHORT PERP");
    expect(plan.recommendedPerpBase).toBeLessThan(0);
    expect(plan.hedgeNotionalUsd).toBeGreaterThan(0);

    // At small +2.5% spot shock, delta-hedged PnL variance must be dramatically smaller than unhedged PnL
    const smallShock = plan.shockCurve.find((p) => p.shockPct === 2.5)!;
    expect(Math.abs(smallShock.hedgedPnlUsd)).toBeLessThan(Math.abs(smallShock.unhedgedPnlUsd) * 0.35);
  });

  it("generates monotonically decreasing Paradigm dynamic liquidity L_eff(t) = L_0 * sqrt(T-t)", () => {
    const curve = buildLiquidityDecayCurve({
      lZero: 1000,
      totalDurationSecs: 86400 * 10,
      currentRemainingSecs: 86400 * 5,
      currentPrice: 0.5,
      points: 10,
    });
    expect(curve).toHaveLength(11);
    expect(curve[0].lEff).toBeGreaterThan(curve[5].lEff);
    expect(curve[5].lEff).toBeGreaterThan(curve[10].lEff);
  });

  it("detects overpriced multi-outcome group sum > 102.2% and routes a NO buy to richest leg", () => {
    const arb = analyzeGroupCoherence(
      [
        { legIndex: 0, name: "SOL < $58", marketId: "1", marketPda: "pda1", price: 0.31, reserveYes: 2e7, reserveNo: 3e7, lEff: 4e7 },
        { legIndex: 1, name: "SOL $58-$64", marketId: "2", marketPda: "pda2", price: 0.48, reserveYes: 2e7, reserveNo: 2.1e7, lEff: 4e7 },
        { legIndex: 2, name: "SOL > $64", marketId: "3", marketPda: "pda3", price: 0.32, reserveYes: 2e7, reserveNo: 3e7, lEff: 4e7 },
      ],
      10,
    );
    expect(arb).not.toBeNull();
    expect(arb!.regime).toBe("OVERPRICED_SUM");
    expect(arb!.actionable).toBe(true);
    expect(arb!.targetLegIndex).toBe(1);
    expect(arb!.recommendedDirection).toBe("usdcToNo");
    expect(arb!.estimatedNetEdgePct).toBeGreaterThan(8);
  });

  it("applies exact 2% USDC swap fee and computes positive minOutputMicro", () => {
    const q = quoteFeeAwareSwap({
      reserveYes: 40_000_000,
      reserveNo: 40_000_000,
      lEff: 100_000_000,
      amountUsdc: 10,
      side: "yes",
    });
    expect(q.feeUsdc).toBeCloseTo(0.2, 6);
    expect(q.estimatedTokens).toBeGreaterThan(10);
    expect(q.minOutputMicro).toBeGreaterThan(0);
    expect(q.priceAfter).toBeGreaterThan(0.5);
  });

  it("shows 10x leveraged perp liquidates on a -9.5% wick while pm-AMM binary survives and pays out", () => {
    const cmp = comparePerpVsBinaryPayoff({
      collateralUsd: 100,
      leverage: 10,
      spotPrice: 62.7,
      strikePrice: 67,
      targetClosePrice: 69,
      intradayWickDropPct: 9.5,
      reserveYes: 1_500_000_000,
      reserveNo: 2_500_000_000,
      lEff: 3_500_000_000,
    });
    expect(cmp.perpWickedOut).toBe(true);
    expect(cmp.perpPnlAfterWickAndRecoveryUsd).toBe(-100);
    expect(cmp.binaryPnlAfterWickAndRecoveryUsd).toBeGreaterThan(50);
    expect(cmp.binaryImpliedLeverage).toBeGreaterThan(1.5);
  });

  it("keeps 3x leveraged perp alive under a -9.5% wick and computes positive target PnL", () => {
    const cmp = comparePerpVsBinaryPayoff({
      collateralUsd: 100,
      leverage: 3,
      spotPrice: 62.7,
      strikePrice: 67,
      targetClosePrice: 69,
      intradayWickDropPct: 9.5,
      reserveYes: 1_500_000_000,
      reserveNo: 2_500_000_000,
      lEff: 3_500_000_000,
    });
    expect(cmp.perpWickedOut).toBe(false);
    expect(cmp.perpPnlAfterWickAndRecoveryUsd).toBeGreaterThan(25);
  });

  it("caps pm-AMM binary downside strictly at posted collateral when expiry closes below strike", () => {
    const cmp = comparePerpVsBinaryPayoff({
      collateralUsd: 100,
      leverage: 10,
      spotPrice: 62.7,
      strikePrice: 67,
      targetClosePrice: 55,
      intradayWickDropPct: 12,
      reserveYes: 1_500_000_000,
      reserveNo: 2_500_000_000,
      lEff: 3_500_000_000,
    });
    expect(cmp.binaryPnlAtTargetUsd).toBe(-100);
    expect(cmp.binaryMaxLossUsd).toBe(100);
  });
});
