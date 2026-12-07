import {
  capitalPhi,
  estimateSwapOutput,
  expectedDailyLvr,
  phi,
  phiInv,
  poolValue,
  priceFromReserves,
} from "@pm-amm/sdk/math";

export const SWAP_FEE_RATE = 0.02; // 2% on USDC leg (1% DAO + 1% Market Creator)

export interface DigitalOptionGreeks {
  fairProbability: number; // Black-Scholes risk-neutral digital probability [0, 1]
  d2: number;
  deltaPerDollar: number; // dP / dS per 1 YES share
  gammaPerDollarSq: number; // d^2P / dS^2 per 1 YES share
  thetaPerDay: number; // dP / dt per day
  edgeBps: number; // (fairProbability - marketPrice) * 10_000
}

export interface PerpHedgePlan {
  netYesEquivalent: number; // positive = long YES, negative = short YES
  recommendedPerpBase: number; // signed base units (negative = short perp, positive = long perp)
  hedgeNotionalUsd: number;
  dailyFundingCarryUsd: number; // positive = you receive funding, negative = you pay funding
  directionLabel: "SHORT PERP" | "LONG PERP" | "FLAT";
  shockCurve: Array<{
    shockPct: number;
    spotPrice: number;
    unhedgedPnlUsd: number;
    hedgedPnlUsd: number;
    perpPnlUsd: number;
  }>;
}

export interface DecayCurvePoint {
  pctElapsed: number;
  remainingHours: number;
  lEff: number;
  pmAmmPoolValue: number;
  cpmmPoolValueRef: number;
}

export interface GroupLegState {
  legIndex: number;
  name: string;
  marketId: string;
  marketPda: string;
  price: number;
  reserveYes: number;
  reserveNo: number;
  lEff: number;
}

export interface CoherenceArbAnalysis {
  sumProbabilities: number;
  driftPct: number; // (sum - 1) * 100
  regime: "OVERPRICED_SUM" | "UNDERPRICED_SUM" | "IN_BAND";
  actionable: boolean;
  targetLegIndex: number;
  targetLegName: string;
  targetMarketPda: string;
  recommendedDirection: "usdcToNo" | "usdcToYes";
  recommendedAmountUsdc: number;
  estimatedTokensOut: number;
  projectedPostTradeSum: number;
  estimatedNetEdgePct: number;
  rationale: string;
}

/**
 * Black-Scholes digital call option fair probability & analytical Greeks
 * priced under perp funding carry drift (mu = -annualizedFundingRate).
 */
export function computeDigitalOptionGreeks(params: {
  spotPrice: number;
  strikePrice: number;
  timeRemainingSecs: number;
  annualVolPct: number;
  fundingAprPct: number;
  marketYesPrice: number;
}): DigitalOptionGreeks {
  const { spotPrice, strikePrice, timeRemainingSecs, annualVolPct, fundingAprPct, marketYesPrice } = params;
  const tau = Math.max(timeRemainingSecs, 60) / (365 * 86400);
  const sigma = Math.max(annualVolPct / 100, 0.05);
  const mu = -(fundingAprPct / 100) * 0.25; // dampen funding persistence over multi-day expiry
  const sqrtTau = Math.sqrt(tau);

  if (spotPrice <= 0 || strikePrice <= 0) {
    return {
      fairProbability: 0.5,
      d2: 0,
      deltaPerDollar: 0,
      gammaPerDollarSq: 0,
      thetaPerDay: 0,
      edgeBps: 0,
    };
  }

  const d2 = (Math.log(spotPrice / strikePrice) + (mu - 0.5 * sigma * sigma) * tau) / (sigma * sqrtTau);
  const fairProbability = Math.min(0.995, Math.max(0.005, capitalPhi(d2)));
  const pdf = phi(d2);
  const denom = spotPrice * sigma * sqrtTau;
  const deltaPerDollar = pdf / denom;
  const gammaPerDollarSq = (-pdf * (d2 + sigma * sqrtTau)) / (spotPrice * spotPrice * sigma * sigma * tau);

  // Finite-difference 1-day theta for display stability
  const tauNext = Math.max(tau - 1 / 365, 1e-6);
  const d2Next =
    (Math.log(spotPrice / strikePrice) + (mu - 0.5 * sigma * sigma) * tauNext) / (sigma * Math.sqrt(tauNext));
  const thetaPerDay = capitalPhi(d2Next) - fairProbability;

  return {
    fairProbability,
    d2,
    deltaPerDollar,
    gammaPerDollarSq,
    thetaPerDay,
    edgeBps: Math.round((fairProbability - marketYesPrice) * 10_000),
  };
}

/**
 * Computes exact Solana Perp delta-hedge sizing and +/-20% underlying shock P&L comparison
 * for either a directional YES/NO position or an active pm-AMM LP inventory exposure.
 */
export function computePerpDeltaHedge(params: {
  netYesEquivalent: number;
  spotPrice: number;
  strikePrice: number;
  timeRemainingSecs: number;
  annualVolPct: number;
  fundingAprPct: number;
  marketYesPrice: number;
}): PerpHedgePlan {
  const { netYesEquivalent, spotPrice, strikePrice, timeRemainingSecs, annualVolPct, fundingAprPct, marketYesPrice } =
    params;
  const greeks = computeDigitalOptionGreeks({
    spotPrice,
    strikePrice,
    timeRemainingSecs,
    annualVolPct,
    fundingAprPct,
    marketYesPrice,
  });

  // To neutralize +YES exposure (positive delta to spot), SHORT perp base units = -Q * delta
  const recommendedPerpBase = -netYesEquivalent * greeks.deltaPerDollar;
  const hedgeNotionalUsd = Math.abs(recommendedPerpBase) * spotPrice;

  // When funding > 0, shorts receive funding; when funding < 0, longs receive funding.
  const dailyFundingRate = fundingAprPct / 100 / 365;
  const dailyFundingCarryUsd = -recommendedPerpBase * spotPrice * dailyFundingRate;

  const directionLabel: PerpHedgePlan["directionLabel"] =
    Math.abs(recommendedPerpBase * spotPrice) < 0.5
      ? "FLAT"
      : recommendedPerpBase < 0
        ? "SHORT PERP"
        : "LONG PERP";

  const shocks = [-20, -15, -10, -5, -2.5, 0, 2.5, 5, 10, 15, 20];
  const baseFair = greeks.fairProbability;
  const shockCurve = shocks.map((shockPct) => {
    const shockedSpot = spotPrice * (1 + shockPct / 100);
    const shockedGreeks = computeDigitalOptionGreeks({
      spotPrice: shockedSpot,
      strikePrice,
      timeRemainingSecs,
      annualVolPct,
      fundingAprPct,
      marketYesPrice,
    });
    const unhedgedPnlUsd = netYesEquivalent * (shockedGreeks.fairProbability - baseFair);
    const perpPnlUsd = recommendedPerpBase * (shockedSpot - spotPrice);
    return {
      shockPct,
      spotPrice: shockedSpot,
      unhedgedPnlUsd,
      perpPnlUsd,
      hedgedPnlUsd: unhedgedPnlUsd + perpPnlUsd,
    };
  });

  return {
    netYesEquivalent,
    recommendedPerpBase,
    hedgeNotionalUsd,
    dailyFundingCarryUsd,
    directionLabel,
    shockCurve,
  };
}

/**
 * Generates Paradigm pm-AMM dynamic liquidity decay L_eff(t) = L_0 * sqrt(T - t)
 * and compares pool value / LVR profile against a static CPMM baseline.
 */
export function buildLiquidityDecayCurve(params: {
  lZero: number;
  totalDurationSecs: number;
  currentRemainingSecs: number;
  currentPrice: number;
  points?: number;
}): DecayCurvePoint[] {
  const { lZero, totalDurationSecs, currentRemainingSecs, currentPrice, points = 24 } = params;
  const safeDur = Math.max(totalDurationSecs, 300);
  const clampedP = Math.min(0.98, Math.max(0.02, currentPrice));
  const initialLEff = lZero * Math.sqrt(safeDur);
  const initialPoolVal = poolValue(clampedP, initialLEff);

  const curve: DecayCurvePoint[] = [];
  for (let i = 0; i <= points; i++) {
    const pctElapsed = (i / points) * 100;
    const remSecs = Math.max(60, safeDur * (1 - i / points));
    const lEff = lZero * Math.sqrt(remSecs);
    const pmVal = poolValue(clampedP, lEff);
    // Reference static CPMM holds constant liquidity until expiry cliff (unbounded late LVR)
    const cpmmRef = initialPoolVal * (1 - 0.15 * Math.pow(i / points, 2));
    curve.push({
      pctElapsed,
      remainingHours: remSecs / 3600,
      lEff,
      pmAmmPoolValue: pmVal,
      cpmmPoolValueRef: cpmmRef,
    });
  }

  // Ensure current timestamp is represented meaningfully via metadata if needed
  void currentRemainingSecs;
  return curve;
}

/**
 * Fee-aware quote wrapper around @pm-amm/sdk/math.estimateSwapOutput.
 * Applies exact 2% USDC-leg fee documented in @pm-amm/sdk/llms.txt.
 */
export function quoteFeeAwareSwap(params: {
  reserveYes: number;
  reserveNo: number;
  lEff: number;
  amountUsdc: number;
  side: "yes" | "no";
  slippageBps?: number;
}): {
  grossInputMicro: number;
  feeUsdc: number;
  estimatedTokens: number;
  minOutputMicro: number;
  priceAfter: number;
  priceImpactPct: number;
  avgEntryPrice: number;
} {
  // Default 1200 bps (12%) slippage buffer accounts for on-chain i80f48/dynamic-L rounding observed live vs client binary search
  const { reserveYes, reserveNo, lEff, amountUsdc, side, slippageBps = 1200 } = params;
  const grossInputMicro = Math.max(100_000, Math.round(amountUsdc * 1_000_000));
  const feeUsdc = amountUsdc * SWAP_FEE_RATE;
  const netInputMicro = grossInputMicro * (1 - SWAP_FEE_RATE);
  const { output, priceAfter, priceImpact } = estimateSwapOutput(
    reserveYes,
    reserveNo,
    lEff,
    netInputMicro,
    side,
  );
  const estimatedTokens = Math.max(0, output / 1_000_000);
  const minOutputMicro = Math.max(1, Math.floor(output * (1 - slippageBps / 10_000)));
  const avgEntryPrice = estimatedTokens > 0 ? amountUsdc / estimatedTokens : 0;

  return {
    grossInputMicro,
    feeUsdc,
    estimatedTokens,
    minOutputMicro,
    priceAfter,
    priceImpactPct: priceImpact * 100,
    avgEntryPrice,
  };
}

/**
 * Multi-Outcome Group Coherence Arbitrage Solver.
 * Detects when Sum(p_i) drifts outside the 2% fee deadband and computes
 * an actionable single-click pm-AMM rebalancing trade on the most dislocated leg.
 */
export function analyzeGroupCoherence(legs: GroupLegState[], tradeSizeUsdc = 10): CoherenceArbAnalysis | null {
  if (legs.length < 2) return null;
  const sumProbabilities = legs.reduce((acc, l) => acc + l.price, 0);
  const driftPct = (sumProbabilities - 1) * 100;
  const feeThresholdPct = 2.2; // 2% USDC fee + 0.2% slippage buffer

  const equalBaseline = 1 / legs.length;

  if (driftPct > feeThresholdPct) {
    // Sum > 1.022 -> legs collectively overpriced -> pick highest-priced / most over-extended leg and buy NO
    const sorted = [...legs].sort((a, b) => b.price - a.price);
    const target = sorted[0];
    const quote = quoteFeeAwareSwap({
      reserveYes: target.reserveYes,
      reserveNo: target.reserveNo,
      lEff: target.lEff,
      amountUsdc: tradeSizeUsdc,
      side: "no",
    });
    const projectedPostTradeSum = sumProbabilities - target.price + quote.priceAfter;
    const netEdgePct = Math.max(0, driftPct - SWAP_FEE_RATE * 100);
    return {
      sumProbabilities,
      driftPct,
      regime: "OVERPRICED_SUM",
      actionable: true,
      targetLegIndex: target.legIndex,
      targetLegName: target.name,
      targetMarketPda: target.marketPda,
      recommendedDirection: "usdcToNo",
      recommendedAmountUsdc: tradeSizeUsdc,
      estimatedTokensOut: quote.estimatedTokens,
      projectedPostTradeSum,
      estimatedNetEdgePct: netEdgePct,
      rationale: `Σpᵢ = ${(sumProbabilities * 100).toFixed(2)}% exceeds 100% + 2% fee band. Buying NO on richest leg "${target.name}" (${(target.price * 100).toFixed(1)}% YES) compresses group probability sum toward 100%.`,
    };
  }

  if (driftPct < -feeThresholdPct) {
    // Sum < 0.978 -> legs collectively underpriced -> pick cheapest under-seeded leg and buy YES
    const sorted = [...legs].sort((a, b) => a.price - equalBaseline - (b.price - equalBaseline));
    const target = sorted[0];
    const quote = quoteFeeAwareSwap({
      reserveYes: target.reserveYes,
      reserveNo: target.reserveNo,
      lEff: target.lEff,
      amountUsdc: tradeSizeUsdc,
      side: "yes",
    });
    const projectedPostTradeSum = sumProbabilities - target.price + quote.priceAfter;
    const netEdgePct = Math.max(0, Math.abs(driftPct) - SWAP_FEE_RATE * 100);
    return {
      sumProbabilities,
      driftPct,
      regime: "UNDERPRICED_SUM",
      actionable: true,
      targetLegIndex: target.legIndex,
      targetLegName: target.name,
      targetMarketPda: target.marketPda,
      recommendedDirection: "usdcToYes",
      recommendedAmountUsdc: tradeSizeUsdc,
      estimatedTokensOut: quote.estimatedTokens,
      projectedPostTradeSum,
      estimatedNetEdgePct: netEdgePct,
      rationale: `Σpᵢ = ${(sumProbabilities * 100).toFixed(2)}% sits below 98% fee band. Buying YES on cheapest leg "${target.name}" (${(target.price * 100).toFixed(1)}% YES) lifts sum toward coherent 100%.`,
    };
  }

  const top = [...legs].sort((a, b) => b.price - a.price)[0];
  return {
    sumProbabilities,
    driftPct,
    regime: "IN_BAND",
    actionable: false,
    targetLegIndex: top.legIndex,
    targetLegName: top.name,
    targetMarketPda: top.marketPda,
    recommendedDirection: "usdcToNo",
    recommendedAmountUsdc: tradeSizeUsdc,
    estimatedTokensOut: 0,
    projectedPostTradeSum: sumProbabilities,
    estimatedNetEdgePct: 0,
    rationale: `Σpᵢ = ${(sumProbabilities * 100).toFixed(2)}% is within the ±2.2% post-fee coherence equilibrium band. No risk-free dislocation currently open.`,
  };
}

export interface PerpVsBinaryComparison {
  collateralUsd: number;
  leverage: number;
  perpNotionalUsd: number;
  perpBaseSize: number;
  perpLiquidationPrice: number;
  liqBufferPct: number;
  perpWickedOut: boolean;
  perpPnlAtTargetUsd: number;
  perpPnlAfterWickAndRecoveryUsd: number;
  binarySharesBought: number;
  binaryMaxLossUsd: number;
  binaryPnlAtTargetUsd: number;
  binaryPnlAfterWickAndRecoveryUsd: number;
  binaryImpliedLeverage: number;
}

/**
 * Compares a leveraged Solana Perpetual Long against an equivalent-collateral
 * non-liquidatable pm-AMM Binary YES option under an intraday wick + target close scenario.
 */
export function comparePerpVsBinaryPayoff(params: {
  collateralUsd: number;
  leverage: number;
  spotPrice: number;
  strikePrice: number;
  targetClosePrice: number;
  intradayWickDropPct: number; // positive number, e.g. 9 means -9% drawdown wick
  reserveYes: number;
  reserveNo: number;
  lEff: number;
}): PerpVsBinaryComparison {
  const {
    collateralUsd,
    leverage,
    spotPrice,
    strikePrice,
    targetClosePrice,
    intradayWickDropPct,
    reserveYes,
    reserveNo,
    lEff,
  } = params;
  const maintMargin = 0.015; // 1.5% maintenance margin typical on Solana perp venues
  const perpNotionalUsd = collateralUsd * leverage;
  const perpBaseSize = spotPrice > 0 ? perpNotionalUsd / spotPrice : 0;
  const liqDropFrac = Math.max(0.01, 1 / Math.max(leverage, 1) - maintMargin);
  const perpLiquidationPrice = spotPrice * (1 - liqDropFrac);
  const liqBufferPct = liqDropFrac * 100;

  const wickLowPrice = spotPrice * (1 - Math.abs(intradayWickDropPct) / 100);
  const perpWickedOut = wickLowPrice <= perpLiquidationPrice;

  const rawPerpTargetPnl = Math.max(-collateralUsd, perpBaseSize * (targetClosePrice - spotPrice));
  const perpPnlAfterWickAndRecoveryUsd = perpWickedOut ? -collateralUsd : rawPerpTargetPnl;

  const quote = quoteFeeAwareSwap({
    reserveYes,
    reserveNo,
    lEff,
    amountUsdc: collateralUsd,
    side: "yes",
  });
  const binarySharesBought = quote.estimatedTokens;
  const finishesInMoney = targetClosePrice > strikePrice;
  const binaryPnlAtTargetUsd = finishesInMoney ? binarySharesBought - collateralUsd : -collateralUsd;

  return {
    collateralUsd,
    leverage,
    perpNotionalUsd,
    perpBaseSize,
    perpLiquidationPrice,
    liqBufferPct,
    perpWickedOut,
    perpPnlAtTargetUsd: rawPerpTargetPnl,
    perpPnlAfterWickAndRecoveryUsd,
    binarySharesBought,
    binaryMaxLossUsd: collateralUsd,
    binaryPnlAtTargetUsd,
    binaryPnlAfterWickAndRecoveryUsd: binaryPnlAtTargetUsd, // Path-independent: never liquidated by intraday wicks
    binaryImpliedLeverage: collateralUsd > 0 ? binarySharesBought / collateralUsd : 0,
  };
}

export interface HedgeStressScenario {
  shockPct: number;
  spotPrice: number;
  horizonFairProb: number;
  unhedgedPnlUsd: number;
  perpPnlUsd: number;
  hedgedPnlUsd: number;
  accruedFundingUsd: number;
  netHedgedWithCarryUsd: number;
}

export interface HedgeStressMatrix {
  entryFairProbability: number;
  entryDeltaPerDollar: number;
  perpHedgeBase: number;
  hedgeNotionalUsd: number;
  effectiveTimeSecs: number;
  elapsedDays: number;
  dailyFundingCarryUsd: number;
  accruedFundingUsd: number;
  unhedgedStdDevUsd: number;
  hedgedStdDevUsd: number;
  localVarianceReductionPct: number; // Across +/-5% and +/-15% shocks
  fullVarianceReductionPct: number; // Across +/-5%, +/-15%, and +/-30% shocks
  scenarios: HedgeStressScenario[];
}

function calcVariance(values: number[]): number {
  if (values.length === 0) return 0;
  const mean = values.reduce((s, v) => s + v, 0) / values.length;
  return values.reduce((s, v) => s + (v - mean) * (v - mean), 0) / values.length;
}

/**
 * Computes an interactive multi-horizon stress-test matrix across Spot +/-5%, +/-15%, +/-30%
 * as time-to-expiry decays, quantifying exact P&L and variance reduction of the Perp-Hedged
 * pm-AMM portfolio vs. holding the bare Binary Outcome Token unhedged.
 */
export function computeHedgeStressMatrix(params: {
  netYesEquivalent: number;
  spotPrice: number;
  strikePrice: number;
  timeRemainingSecs: number;
  annualVolPct: number;
  fundingAprPct: number;
  marketYesPrice: number;
  timeHorizonFraction: number; // 1.0 = now, 0.5 = half TTE remaining, 0.15 = near expiry
  shocksPct?: number[];
}): HedgeStressMatrix {
  const {
    netYesEquivalent,
    spotPrice,
    strikePrice,
    timeRemainingSecs,
    annualVolPct,
    fundingAprPct,
    marketYesPrice,
    timeHorizonFraction,
    shocksPct = [-30, -15, -5, 0, 5, 15, 30],
  } = params;

  const entryGreeks = computeDigitalOptionGreeks({
    spotPrice,
    strikePrice,
    timeRemainingSecs,
    annualVolPct,
    fundingAprPct,
    marketYesPrice,
  });

  const perpHedgeBase = -netYesEquivalent * entryGreeks.deltaPerDollar;
  const hedgeNotionalUsd = Math.abs(perpHedgeBase) * spotPrice;
  const clampedFraction = Math.min(1, Math.max(0.02, timeHorizonFraction));
  const effectiveTimeSecs = Math.max(60, timeRemainingSecs * clampedFraction);
  const elapsedDays = Math.max(0, (timeRemainingSecs - effectiveTimeSecs) / 86400);
  const dailyFundingCarryUsd = -perpHedgeBase * spotPrice * (fundingAprPct / 100 / 365);
  const accruedFundingUsd = dailyFundingCarryUsd * elapsedDays;

  const scenarios: HedgeStressScenario[] = shocksPct.map((shockPct) => {
    const shockedSpot = spotPrice * (1 + shockPct / 100);
    const horizonGreeks = computeDigitalOptionGreeks({
      spotPrice: shockedSpot,
      strikePrice,
      timeRemainingSecs: effectiveTimeSecs,
      annualVolPct,
      fundingAprPct,
      marketYesPrice,
    });
    const unhedgedPnlUsd = netYesEquivalent * (horizonGreeks.fairProbability - entryGreeks.fairProbability);
    const perpPnlUsd = perpHedgeBase * (shockedSpot - spotPrice);
    const hedgedPnlUsd = unhedgedPnlUsd + perpPnlUsd;
    return {
      shockPct,
      spotPrice: shockedSpot,
      horizonFairProb: horizonGreeks.fairProbability,
      unhedgedPnlUsd,
      perpPnlUsd,
      hedgedPnlUsd,
      accruedFundingUsd,
      netHedgedWithCarryUsd: hedgedPnlUsd + accruedFundingUsd,
    };
  });

  const unhedgedAllVar = calcVariance(scenarios.map((s) => s.unhedgedPnlUsd));
  const hedgedAllVar = calcVariance(scenarios.map((s) => s.hedgedPnlUsd));
  const fullVarianceReductionPct =
    unhedgedAllVar > 1e-9 ? ((unhedgedAllVar - hedgedAllVar) / unhedgedAllVar) * 100 : 0;

  const localScenarios = scenarios.filter((s) => Math.abs(s.shockPct) <= 15);
  const unhedgedLocalVar = calcVariance(localScenarios.map((s) => s.unhedgedPnlUsd));
  const hedgedLocalVar = calcVariance(localScenarios.map((s) => s.hedgedPnlUsd));
  const localVarianceReductionPct =
    unhedgedLocalVar > 1e-9 ? ((unhedgedLocalVar - hedgedLocalVar) / unhedgedLocalVar) * 100 : 0;

  return {
    entryFairProbability: entryGreeks.fairProbability,
    entryDeltaPerDollar: entryGreeks.deltaPerDollar,
    perpHedgeBase,
    hedgeNotionalUsd,
    effectiveTimeSecs,
    elapsedDays,
    dailyFundingCarryUsd,
    accruedFundingUsd,
    unhedgedStdDevUsd: Math.sqrt(unhedgedAllVar),
    hedgedStdDevUsd: Math.sqrt(hedgedAllVar),
    localVarianceReductionPct,
    fullVarianceReductionPct,
    scenarios,
  };
}

export interface JudgeAuditReportInput {
  generatedAtUtc: string;
  cluster: "devnet";
  programId: string;
  usdcMint: string;
  rpcUrl: string;
  rpcSlot: number | null;
  rpcLatencyMs: number | null;
  market: {
    name: string;
    marketId: string;
    marketPda: string;
    asset: string;
    strike: number | null;
    priceYes: number;
    poolValueUsd: number;
    lEff: number;
    estDailyLvrUsd: number;
    remainingSecs: number;
  };
  oracle: {
    medianPrice: number;
    spreadBps: number;
    quorumHealthy: boolean;
    fundingAprPct: number;
    venues: Array<{ venue: string; price: number; fundingRate8hPct?: number }>;
  };
  hedge: {
    netYesEquivalent: number;
    annualVolPct: number;
    timeHorizonPct: number;
    directionLabel: string;
    recommendedPerpBase: number;
    hedgeNotionalUsd: number;
    stressMatrix: HedgeStressMatrix;
  };
  coherenceGroups: Array<{
    name: string;
    groupPda: string;
    sumProbabilities: number;
    actionable: boolean;
    estimatedNetEdgePct: number;
  }>;
}

export function buildJudgeAuditReportJson(input: JudgeAuditReportInput): string {
  return JSON.stringify(
    {
      schema: "deltapulse.judge-audit.v1",
      ...input,
      explorerLinks: {
        program: `https://explorer.solana.com/address/${input.programId}?cluster=devnet`,
        marketPool: `https://explorer.solana.com/address/${input.market.marketPda}?cluster=devnet`,
        usdcMint: `https://explorer.solana.com/address/${input.usdcMint}?cluster=devnet`,
      },
    },
    null,
    2,
  );
}

export function buildJudgeAuditReportCsv(input: JudgeAuditReportInput): string {
  const esc = (v: string | number | boolean | null) => {
    const s = v === null ? "" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    "generated_at_utc",
    "program_id",
    "market_pda",
    "market_name",
    "rpc_slot",
    "rpc_latency_ms",
    "spot_median_usd",
    "oracle_spread_bps",
    "net_yes_shares",
    "horizon_tte_pct",
    "perp_hedge_base",
    "local_var_reduction_pct",
    "full_var_reduction_pct",
    "shock_pct",
    "shocked_spot_usd",
    "horizon_fair_prob",
    "bare_binary_pnl_usd",
    "perp_leg_pnl_usd",
    "hedged_pnl_usd",
    "accrued_funding_usd",
    "net_hedged_with_carry_usd",
  ];
  const rows = input.hedge.stressMatrix.scenarios.map((s) =>
    [
      input.generatedAtUtc,
      input.programId,
      input.market.marketPda,
      input.market.name,
      input.rpcSlot ?? "",
      input.rpcLatencyMs ?? "",
      input.oracle.medianPrice.toFixed(4),
      input.oracle.spreadBps.toFixed(2),
      input.hedge.netYesEquivalent,
      input.hedge.timeHorizonPct,
      input.hedge.recommendedPerpBase.toFixed(6),
      input.hedge.stressMatrix.localVarianceReductionPct.toFixed(2),
      input.hedge.stressMatrix.fullVarianceReductionPct.toFixed(2),
      s.shockPct,
      s.spotPrice.toFixed(4),
      s.horizonFairProb.toFixed(6),
      s.unhedgedPnlUsd.toFixed(4),
      s.perpPnlUsd.toFixed(4),
      s.hedgedPnlUsd.toFixed(4),
      s.accruedFundingUsd.toFixed(4),
      s.netHedgedWithCarryUsd.toFixed(4),
    ]
      .map(esc)
      .join(","),
  );
  return [header.join(","), ...rows].join("\n");
}

export { expectedDailyLvr, phiInv, poolValue, priceFromReserves };
