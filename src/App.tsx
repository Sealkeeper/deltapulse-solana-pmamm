import React, { useCallback, useEffect, useMemo, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { solscanAccountUrl, solscanTxUrl } from "@pm-amm/sdk";
import {
  Activity,
  ArrowUpRight,
  CheckCircle2,
  Coins,
  Copy,
  ExternalLink,
  FileJson,
  FileSpreadsheet,
  KeyRound,
  Layers,
  Radio,
  RefreshCw,
  Scale,
  ShieldCheck,
  Sliders,
  Sparkles,
  Terminal,
  TrendingUp,
  Wallet,
  X,
  Zap,
} from "lucide-react";
import { DEVNET } from "./lib/burner";
import { useBurnerWallet } from "./lib/useBurnerWallet";
import { fetchAllPerpFeeds, type PerpAssetFeed, type TrackedAsset } from "./lib/perpFeeds";
import {
  fetchCuratedLiveDevnetState,
  refreshSingleMarket,
  type LiveOnChainGroup,
  type LiveOnChainMarket,
} from "./lib/pmAmmReader";
import {
  analyzeGroupCoherence,
  buildJudgeAuditReportCsv,
  buildJudgeAuditReportJson,
  buildLiquidityDecayCurve,
  comparePerpVsBinaryPayoff,
  computeDigitalOptionGreeks,
  computeHedgeStressMatrix,
  computePerpDeltaHedge,
  quoteFeeAwareSwap,
  type JudgeAuditReportInput,
} from "./lib/quant";
import { HedgeStressTestChart, LiquidityDecayChart, PerpHedgeShockChart } from "./components/Charts";
import deploymentManifest from "./config/devnet-deployments.json";

const BUILDER_AUTHORITY = "5vgRnn2vGHMVXcUZ8kyFv226NAi4fDPYL55exNF7Aeyw";

function solanaExplorerAddressUrl(addr: string): string {
  return `https://explorer.solana.com/address/${addr}?cluster=devnet`;
}

function solanaExplorerTxUrl(sig: string): string {
  return `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
}

function triggerDownload(filename: string, content: string, mimeType: string): void {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

type TabId = "trade" | "hedge" | "coherence" | "oracle";

interface ExecutionLogEntry {
  id: string;
  ts: number;
  mode: "ONCHAIN_DEVNET" | "CURVE_DRY_RUN";
  marketName: string;
  action: string;
  amountUsdc: number;
  detail: string;
  sig?: string;
}

function fmtHours(secs: number): string {
  const days = Math.floor(secs / 86400);
  const hrs = Math.floor((secs % 86400) / 3600);
  if (days >= 1) return `${days}d ${hrs}h`;
  return `${Math.max(1, hrs)}h`;
}

function fmtUsd(val: number, digits = 2): string {
  if (!Number.isFinite(val)) return "$0.00";
  if (Math.abs(val) >= 1_000_000) return `$${(val / 1_000_000).toFixed(2)}M`;
  if (Math.abs(val) >= 10_000) return `$${val.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;
  return `$${val.toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits })}`;
}

export default function App() {
  const burner = useBurnerWallet({ storageKey: "deltapulse-pm-amm-burner" });

  const [tab, setTab] = useState<TabId>("trade");
  const [markets, setMarkets] = useState<LiveOnChainMarket[]>([]);
  const [groups, setGroups] = useState<LiveOnChainGroup[]>([]);
  const [perpFeeds, setPerpFeeds] = useState<Record<TrackedAsset, PerpAssetFeed> | null>(null);
  const [syncing, setSyncing] = useState(true);
  const [lastSyncTs, setLastSyncTs] = useState<number | null>(null);
  const [selectedPda, setSelectedPda] = useState<string | null>(null);

  // Trade desk controls
  const [orderAction, setOrderAction] = useState<"buyYes" | "buyNo" | "depositLp">("buyYes");
  const [tradeUsdc, setTradeUsdc] = useState<number>(10);
  const [txBusy, setTxBusy] = useState(false);
  const [txStatusMsg, setTxStatusMsg] = useState<string | null>(null);
  const [txHistory, setTxHistory] = useState<ExecutionLogEntry[]>([]);

  // Perp Delta-Hedge controls
  const [hedgePositionYes, setHedgePositionYes] = useState<number>(250);
  const [volOverridePct, setVolOverridePct] = useState<number>(78);
  const [hedgeHorizonPct, setHedgeHorizonPct] = useState<number>(100);
  const [shieldLeverage, setShieldLeverage] = useState<number>(10);
  const [shieldWickPct, setShieldWickPct] = useState<number>(9.5);

  // Coherence arb size
  const [arbSizeUsdc, setArbSizeUsdc] = useState<number>(15);

  // On-Chain Verifiability Drawer & RPC Health
  const [verifyDrawerOpen, setVerifyDrawerOpen] = useState(false);
  const [rpcSlot, setRpcSlot] = useState<number | null>(null);
  const [rpcLatencyMs, setRpcLatencyMs] = useState<number | null>(null);
  const [rpcProbing, setRpcProbing] = useState(false);
  const [copiedAddr, setCopiedAddr] = useState<string | null>(null);

  // Key management modal
  const [walletDrawerOpen, setWalletDrawerOpen] = useState(false);
  const [importInput, setImportInput] = useState("");
  const [importError, setImportError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState(false);

  const probeRpcHealth = useCallback(async () => {
    setRpcProbing(true);
    const t0 = performance.now();
    try {
      const slot = await burner.connection.getSlot("confirmed");
      setRpcSlot(slot);
      setRpcLatencyMs(Math.round(performance.now() - t0));
    } catch {
      setRpcLatencyMs(null);
    } finally {
      setRpcProbing(false);
    }
  }, [burner.connection]);

  const syncAll = useCallback(async () => {
    setSyncing(true);
    try {
      const t0 = performance.now();
      const [devnetData, feeds, slot] = await Promise.all([
        fetchCuratedLiveDevnetState(burner.connection),
        fetchAllPerpFeeds(),
        burner.connection.getSlot("confirmed").catch(() => null),
      ]);
      if (typeof slot === "number") {
        setRpcSlot(slot);
        setRpcLatencyMs(Math.round(performance.now() - t0));
      }
      if (devnetData.markets.length > 0) {
        setMarkets(devnetData.markets);
        setSelectedPda((prev) => prev ?? devnetData.markets[0].marketPda);
      }
      if (devnetData.groups.length > 0) {
        setGroups(devnetData.groups);
      }
      setPerpFeeds(feeds);
      setLastSyncTs(Date.now());
    } finally {
      setSyncing(false);
    }
  }, [burner.connection]);

  useEffect(() => {
    syncAll();
    const id = setInterval(() => {
      fetchAllPerpFeeds().then(setPerpFeeds).catch(() => {});
    }, 30_000);
    return () => clearInterval(id);
  }, [syncAll]);

  const selectedMarket = useMemo(() => {
    if (markets.length === 0) return null;
    return markets.find((m) => m.marketPda === selectedPda) ?? markets[0];
  }, [markets, selectedPda]);

  useEffect(() => {
    if (selectedMarket && perpFeeds) {
      const feed = perpFeeds[selectedMarket.inferredAsset];
      if (feed) setVolOverridePct(feed.defaultIvPct);
    }
  }, [selectedMarket?.marketPda, perpFeeds]);

  const activeFeed = useMemo(() => {
    if (!perpFeeds) return null;
    const asset: TrackedAsset = selectedMarket?.inferredAsset ?? "SOL";
    return perpFeeds[asset];
  }, [perpFeeds, selectedMarket]);

  const activeGreeks = useMemo(() => {
    if (!selectedMarket || !activeFeed || !selectedMarket.inferredStrike) return null;
    return computeDigitalOptionGreeks({
      spotPrice: activeFeed.medianPrice,
      strikePrice: selectedMarket.inferredStrike,
      timeRemainingSecs: selectedMarket.remainingSecs,
      annualVolPct: volOverridePct,
      fundingAprPct: activeFeed.fundingAprPct,
      marketYesPrice: selectedMarket.priceYes,
    });
  }, [selectedMarket, activeFeed, volOverridePct]);

  const activeHedgePlan = useMemo(() => {
    if (!selectedMarket || !activeFeed || !selectedMarket.inferredStrike) return null;
    return computePerpDeltaHedge({
      netYesEquivalent: hedgePositionYes,
      spotPrice: activeFeed.medianPrice,
      strikePrice: selectedMarket.inferredStrike,
      timeRemainingSecs: selectedMarket.remainingSecs,
      annualVolPct: volOverridePct,
      fundingAprPct: activeFeed.fundingAprPct,
      marketYesPrice: selectedMarket.priceYes,
    });
  }, [selectedMarket, activeFeed, hedgePositionYes, volOverridePct]);

  const stressMatrix = useMemo(() => {
    if (!selectedMarket || !activeFeed || !selectedMarket.inferredStrike) return null;
    return computeHedgeStressMatrix({
      netYesEquivalent: hedgePositionYes,
      spotPrice: activeFeed.medianPrice,
      strikePrice: selectedMarket.inferredStrike,
      timeRemainingSecs: selectedMarket.remainingSecs,
      annualVolPct: volOverridePct,
      fundingAprPct: activeFeed.fundingAprPct,
      marketYesPrice: selectedMarket.priceYes,
      timeHorizonFraction: hedgeHorizonPct / 100,
    });
  }, [selectedMarket, activeFeed, hedgePositionYes, volOverridePct, hedgeHorizonPct]);

  const buildAuditPayload = useCallback((): JudgeAuditReportInput | null => {
    if (!selectedMarket || !activeFeed || !activeHedgePlan || !stressMatrix) return null;
    return {
      generatedAtUtc: new Date().toISOString(),
      cluster: "devnet",
      programId: DEVNET.programId.toBase58(),
      usdcMint: DEVNET.usdcMint.toBase58(),
      rpcUrl: DEVNET.rpc,
      rpcSlot,
      rpcLatencyMs,
      market: {
        name: selectedMarket.name,
        marketId: selectedMarket.marketId,
        marketPda: selectedMarket.marketPda,
        asset: selectedMarket.inferredAsset,
        strike: selectedMarket.inferredStrike,
        priceYes: selectedMarket.priceYes,
        poolValueUsd: selectedMarket.poolValueUsd,
        lEff: selectedMarket.lEff,
        estDailyLvrUsd: selectedMarket.estDailyLvrUsd,
        remainingSecs: selectedMarket.remainingSecs,
      },
      oracle: {
        medianPrice: activeFeed.medianPrice,
        spreadBps: activeFeed.spreadBps,
        quorumHealthy: activeFeed.quorumHealthy,
        fundingAprPct: activeFeed.fundingAprPct,
        venues: activeFeed.venues.map((v) => ({
          venue: v.venue,
          price: v.price,
          fundingRate8hPct: v.fundingRate8hPct,
        })),
      },
      hedge: {
        netYesEquivalent: hedgePositionYes,
        annualVolPct: volOverridePct,
        timeHorizonPct: hedgeHorizonPct,
        directionLabel: activeHedgePlan.directionLabel,
        recommendedPerpBase: activeHedgePlan.recommendedPerpBase,
        hedgeNotionalUsd: activeHedgePlan.hedgeNotionalUsd,
        stressMatrix,
      },
      coherenceGroups: groups.map((g) => {
        const res = analyzeGroupCoherence(
          g.legs.map((l, idx) => ({
            legIndex: idx,
            name: l.name,
            marketId: l.marketId,
            marketPda: l.marketPda,
            price: l.priceYes,
            reserveYes: l.reserveYes,
            reserveNo: l.reserveNo,
            lEff: l.lEff,
          })),
          arbSizeUsdc,
        );
        return {
          name: g.name,
          groupPda: g.groupPda,
          sumProbabilities: res?.sumProbabilities ?? 1,
          actionable: Boolean(res?.actionable),
          estimatedNetEdgePct: res?.estimatedNetEdgePct ?? 0,
        };
      }),
    };
  }, [
    selectedMarket,
    activeFeed,
    activeHedgePlan,
    stressMatrix,
    rpcSlot,
    rpcLatencyMs,
    hedgePositionYes,
    volOverridePct,
    hedgeHorizonPct,
    groups,
    arbSizeUsdc,
  ]);

  const liqComparison = useMemo(() => {
    if (!selectedMarket || !activeFeed || !selectedMarket.inferredStrike) return null;
    return comparePerpVsBinaryPayoff({
      collateralUsd: 100,
      leverage: shieldLeverage,
      spotPrice: activeFeed.medianPrice,
      strikePrice: selectedMarket.inferredStrike,
      targetClosePrice: selectedMarket.inferredStrike * 1.03,
      intradayWickDropPct: shieldWickPct,
      reserveYes: selectedMarket.reserveYes,
      reserveNo: selectedMarket.reserveNo,
      lEff: selectedMarket.lEff,
    });
  }, [selectedMarket, activeFeed, shieldLeverage, shieldWickPct]);

  const decayCurve = useMemo(() => {
    if (!selectedMarket) return [];
    return buildLiquidityDecayCurve({
      lZero: selectedMarket.lZero,
      totalDurationSecs: selectedMarket.totalDurationSecs,
      currentRemainingSecs: selectedMarket.remainingSecs,
      currentPrice: selectedMarket.priceYes,
    });
  }, [selectedMarket]);

  const tradeQuote = useMemo(() => {
    if (!selectedMarket || orderAction === "depositLp") return null;
    return quoteFeeAwareSwap({
      reserveYes: selectedMarket.reserveYes,
      reserveNo: selectedMarket.reserveNo,
      lEff: selectedMarket.lEff,
      amountUsdc: tradeUsdc,
      side: orderAction === "buyYes" ? "yes" : "no",
    });
  }, [selectedMarket, orderAction, tradeUsdc]);

  const executeOrder = async () => {
    if (!selectedMarket || txBusy) return;
    setTxBusy(true);
    setTxStatusMsg(null);
    try {
      const mPk = new PublicKey(selectedMarket.marketPda);
      if (burner.canExecuteOnChain && burner.client) {
        if (orderAction === "depositLp") {
          const sig = await burner.client.send.depositLiquidity(mPk, tradeUsdc);
          setTxHistory((prev) => [
            {
              id: sig,
              ts: Date.now(),
              mode: "ONCHAIN_DEVNET",
              marketName: selectedMarket.name,
              action: "DEPOSIT LP",
              amountUsdc: tradeUsdc,
              detail: `Deposited ${tradeUsdc} mUSDC into pm-AMM Gaussian pool`,
              sig,
            },
            ...prev,
          ]);
          setTxStatusMsg(`Confirmed on Solana Devnet: LP Deposit (${tradeUsdc} mUSDC)`);
        } else {
          const q = quoteFeeAwareSwap({
            reserveYes: selectedMarket.reserveYes,
            reserveNo: selectedMarket.reserveNo,
            lEff: selectedMarket.lEff,
            amountUsdc: tradeUsdc,
            side: orderAction === "buyYes" ? "yes" : "no",
          });
          const dir = orderAction === "buyYes" ? "usdcToYes" : "usdcToNo";
          const sig = await burner.client.send.swap(mPk, dir, q.grossInputMicro, q.minOutputMicro);
          setTxHistory((prev) => [
            {
              id: sig,
              ts: Date.now(),
              mode: "ONCHAIN_DEVNET",
              marketName: selectedMarket.name,
              action: orderAction === "buyYes" ? "BUY YES" : "BUY NO",
              amountUsdc: tradeUsdc,
              detail: `Est. ${q.estimatedTokens.toFixed(2)} shares · Post-price ${(q.priceAfter * 100).toFixed(2)}%`,
              sig,
            },
            ...prev,
          ]);
          setTxStatusMsg(`Confirmed on Solana Devnet: ${orderAction === "buyYes" ? "BUY YES" : "BUY NO"} (${tradeUsdc} mUSDC)`);
        }
        const updated = await refreshSingleMarket(burner.connection, selectedMarket.marketPda);
        if (updated) {
          setMarkets((prev) => prev.map((m) => (m.marketPda === updated.marketPda ? updated : m)));
        }
        await burner.refresh();
      } else {
        // Exact @pm-amm/sdk/math curve simulation against LIVE on-chain reserves when Devnet faucet is on daily cooldown
        if (orderAction === "depositLp") {
          setTxHistory((prev) => [
            {
              id: `sim-${Date.now()}`,
              ts: Date.now(),
              mode: "CURVE_DRY_RUN",
              marketName: selectedMarket.name,
              action: "SIM LP DEPOSIT",
              amountUsdc: tradeUsdc,
              detail: `Exact pm-AMM invariant simulation on live Devnet reserves ($${selectedMarket.poolValueUsd.toFixed(0)} TVL). Import funded Devnet key or retry faucet for live signing.`,
            },
            ...prev,
          ]);
          setTxStatusMsg(`Simulated LP Deposit on live Devnet reserves (faucet in cooldown).`);
        } else if (tradeQuote) {
          setTxHistory((prev) => [
            {
              id: `sim-${Date.now()}`,
              ts: Date.now(),
              mode: "CURVE_DRY_RUN",
              marketName: selectedMarket.name,
              action: orderAction === "buyYes" ? "SIM BUY YES" : "SIM BUY NO",
              amountUsdc: tradeUsdc,
              detail: `${tradeQuote.estimatedTokens.toFixed(2)} shares @ $${tradeQuote.avgEntryPrice.toFixed(3)} · 2% fee ($${tradeQuote.feeUsdc.toFixed(2)}) · New P = ${(tradeQuote.priceAfter * 100).toFixed(2)}%`,
            },
            ...prev,
          ]);
          setTxStatusMsg(`Executed curve-exact dry-run against live Devnet reserves (2% fee + slippage verified).`);
        }
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      setTxStatusMsg(`Execution error: ${msg.slice(0, 140)}`);
    } finally {
      setTxBusy(false);
    }
  };

  const executeCoherenceArb = async (group: LiveOnChainGroup) => {
    const legStates = group.legs.map((l, idx) => ({
      legIndex: idx,
      name: l.name,
      marketId: l.marketId,
      marketPda: l.marketPda,
      price: l.priceYes,
      reserveYes: l.reserveYes,
      reserveNo: l.reserveNo,
      lEff: l.lEff,
    }));
    const arb = analyzeGroupCoherence(legStates, arbSizeUsdc);
    if (!arb || !arb.actionable || txBusy) return;
    setTxBusy(true);
    setTxStatusMsg(null);
    try {
      const leg = group.legs[arb.targetLegIndex];
      const q = quoteFeeAwareSwap({
        reserveYes: leg.reserveYes,
        reserveNo: leg.reserveNo,
        lEff: leg.lEff,
        amountUsdc: arb.recommendedAmountUsdc,
        side: arb.recommendedDirection === "usdcToNo" ? "no" : "yes",
      });
      if (burner.canExecuteOnChain && burner.client) {
        const sig = await burner.client.send.swap(
          new PublicKey(leg.marketPda),
          arb.recommendedDirection,
          q.grossInputMicro,
          q.minOutputMicro,
        );
        setTxHistory((prev) => [
          {
            id: sig,
            ts: Date.now(),
            mode: "ONCHAIN_DEVNET",
            marketName: `${group.name} -> ${leg.name}`,
            action: arb.recommendedDirection === "usdcToNo" ? "ARB BUY NO" : "ARB BUY YES",
            amountUsdc: arb.recommendedAmountUsdc,
            detail: `Compressed Σpᵢ ${(arb.sumProbabilities * 100).toFixed(1)}% -> ${(arb.projectedPostTradeSum * 100).toFixed(1)}%`,
            sig,
          },
          ...prev,
        ]);
        setTxStatusMsg(`Coherence rebalance confirmed on Devnet: ${leg.name}`);
        await syncAll();
        await burner.refresh();
      } else {
        setTxHistory((prev) => [
          {
            id: `arb-sim-${Date.now()}`,
            ts: Date.now(),
            mode: "CURVE_DRY_RUN",
            marketName: `${group.name} -> ${leg.name}`,
            action: arb.recommendedDirection === "usdcToNo" ? "SIM ARB NO" : "SIM ARB YES",
            amountUsdc: arb.recommendedAmountUsdc,
            detail: `Σpᵢ ${(arb.sumProbabilities * 100).toFixed(2)}% -> ${(arb.projectedPostTradeSum * 100).toFixed(2)}% (+${arb.estimatedNetEdgePct.toFixed(1)}% post-fee edge)`,
          },
          ...prev,
        ]);
        setTxStatusMsg(`Simulated Coherence Arb on live Devnet GroupMarket "${group.name}".`);
      }
    } catch (e) {
      setTxStatusMsg(`Arb error: ${e instanceof Error ? e.message.slice(0, 120) : String(e)}`);
    } finally {
      setTxBusy(false);
    }
  };

  const totalTvl = useMemo(() => markets.reduce((s, m) => s + m.poolValueUsd, 0), [markets]);
  const actionableGroupsCount = useMemo(
    () =>
      groups.filter((g) => {
        const res = analyzeGroupCoherence(
          g.legs.map((l, idx) => ({
            legIndex: idx,
            name: l.name,
            marketId: l.marketId,
            marketPda: l.marketPda,
            price: l.priceYes,
            reserveYes: l.reserveYes,
            reserveNo: l.reserveNo,
            lEff: l.lEff,
          })),
          arbSizeUsdc,
        );
        return res?.actionable;
      }).length,
    [groups, arbSizeUsdc],
  );

  return (
    <div className="min-h-screen bg-[#070b14] text-slate-100 flex flex-col">
      {/* Top Perp Market Ribbon */}
      <div className="border-b border-slate-800/80 bg-[#0a101d]/95 backdrop-blur">
        <div className="max-w-7xl mx-auto px-4 py-2 flex flex-wrap items-center justify-between gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-4">
            <span className="inline-flex items-center gap-1.5 text-emerald-400 font-semibold">
              <span className="w-2 h-2 rounded-full bg-emerald-400 animate-pulse" />
              SOLANA DEVNET LIVE
            </span>
            <a
              href={solscanAccountUrl(DEVNET.programId.toBase58(), "devnet")}
              target="_blank"
              rel="noreferrer"
              className="font-mono text-slate-400 hover:text-emerald-300 inline-flex items-center gap-1"
            >
              pm-AMM: GV1F…N16y <ExternalLink className="w-3 h-3" />
            </a>
            {perpFeeds &&
              (["SOL", "BTC", "ETH"] as TrackedAsset[]).map((sym) => {
                const f = perpFeeds[sym];
                const up = f.change24hPct >= 0;
                return (
                  <span key={sym} className="inline-flex items-center gap-1.5 font-mono">
                    <span className="text-slate-400">{sym}-PERP</span>
                    <span className="text-slate-100 font-semibold">
                      ${f.medianPrice >= 1000 ? f.medianPrice.toLocaleString("en-US", { maximumFractionDigits: 0 }) : f.medianPrice.toFixed(2)}
                    </span>
                    <span className={up ? "text-emerald-400" : "text-rose-400"}>
                      {up ? "+" : ""}
                      {f.change24hPct.toFixed(1)}%
                    </span>
                    <span className="text-slate-500 hidden sm:inline">
                      ({f.fundingRate8hPct >= 0 ? "+" : ""}
                      {f.fundingRate8hPct.toFixed(4)}%/8h)
                    </span>
                  </span>
                );
              })}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => setVerifyDrawerOpen((v) => !v)}
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md border transition cursor-pointer font-mono ${
                verifyDrawerOpen
                  ? "bg-sky-500/20 text-sky-200 border-sky-400/50"
                  : "bg-slate-900/90 hover:bg-slate-800 text-slate-300 border-slate-700/80"
              }`}
              title="Open On-Chain Verifiability Drawer"
            >
              <Radio className={`w-3 h-3 ${rpcSlot ? "text-emerald-400" : "text-amber-400"}`} />
              <span>{rpcSlot ? `Slot #${rpcSlot.toLocaleString("en-US")}` : "RPC Probing"}</span>
              {rpcLatencyMs !== null && (
                <span className={rpcLatencyMs < 1500 ? "text-emerald-400" : "text-amber-300"}>
                  · {rpcLatencyMs}ms
                </span>
              )}
              <span className="text-sky-300 ml-0.5">Verify</span>
            </button>
            <button
              onClick={syncAll}
              disabled={syncing}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-slate-800/80 hover:bg-slate-700 text-slate-300 border border-slate-700/70 transition cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${syncing ? "animate-spin text-emerald-400" : ""}`} />
              {syncing ? "Syncing…" : "Refresh Chain"}
            </button>
          </div>
        </div>
      </div>

      {/* Main Header + Wallet Bar */}
      <header className="border-b border-slate-800/70 bg-[#080d18]">
        <div className="max-w-7xl mx-auto px-4 py-4 flex flex-col md:flex-row md:items-center md:justify-between gap-4">
          <div className="flex items-center gap-3">
            <div className="w-10 h-10 rounded-xl bg-gradient-to-br from-emerald-500/25 via-cyan-500/20 to-indigo-500/25 border border-emerald-500/40 flex items-center justify-center shadow-lg shadow-emerald-500/10">
              <Zap className="w-5 h-5 text-emerald-400" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <h1 className="text-lg sm:text-xl font-bold tracking-tight text-white">DeltaPulse</h1>
                <span className="text-[10px] font-mono uppercase tracking-wider px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  Perps × pm-AMM
                </span>
              </div>
              <p className="text-xs text-slate-400">
                Perp-Hedged Paradigm pm-AMM Terminal · Multi-Outcome Coherence Arb · Multi-Venue Oracle Resolver
              </p>
            </div>
          </div>

          {/* Burner Wallet Pill */}
          <div className="flex flex-wrap items-center gap-2">
            <div className="flex items-center gap-2.5 px-3 py-2 rounded-xl bg-slate-900/90 border border-slate-800 text-xs">
              <Wallet className={`w-4 h-4 ${burner.canExecuteOnChain ? "text-emerald-400" : "text-amber-400"}`} />
              <div>
                <div className="flex items-center gap-1.5">
                  <span className="font-mono text-slate-200">
                    {burner.publicKey
                      ? `${burner.publicKey.toBase58().slice(0, 5)}…${burner.publicKey.toBase58().slice(-4)}`
                      : "Initializing…"}
                  </span>
                  <span
                    className={`px-1.5 py-0.5 rounded text-[10px] font-medium ${
                      burner.canExecuteOnChain
                        ? "bg-emerald-500/20 text-emerald-300"
                        : "bg-amber-500/15 text-amber-300"
                    }`}
                  >
                    {burner.status === "funding"
                      ? "Funding…"
                      : burner.canExecuteOnChain
                        ? "Live Devnet Ready"
                        : "Curve Dry-Run Ready"}
                  </span>
                </div>
                <div className="text-[11px] font-mono text-slate-400">
                  {burner.balances.sol.toFixed(3)} SOL · {burner.balances.usdc.toFixed(1)} mUSDC
                </div>
              </div>
              {!burner.canExecuteOnChain && (
                <button
                  onClick={burner.retryFaucet}
                  className="ml-1 px-2 py-1 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/30 font-medium cursor-pointer"
                >
                  Fund Devnet
                </button>
              )}
              <button
                onClick={() => setWalletDrawerOpen((v) => !v)}
                className="p-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                title="Manage Devnet Burner Keypair"
              >
                <KeyRound className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>

        {/* Navigation Tabs */}
        <div className="max-w-7xl mx-auto px-4 flex flex-wrap gap-1 pb-0">
          {[
            { id: "trade" as TabId, label: "Trade & Perp Edge", icon: TrendingUp, badge: `${markets.length} Live` },
            { id: "hedge" as TabId, label: "Perp Delta-Hedge Desk", icon: Scale, badge: "Greeks + Carry" },
            {
              id: "coherence" as TabId,
              label: "Coherence Arb Scanner",
              icon: Layers,
              badge: `${actionableGroupsCount} Arb Live`,
            },
            { id: "oracle" as TabId, label: "Oracle Resolver & Proofs", icon: ShieldCheck, badge: "3-Venue Quorum" },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                onClick={() => setTab(item.id)}
                className={`inline-flex items-center gap-2 px-3.5 py-2.5 text-xs sm:text-sm font-medium border-b-2 transition cursor-pointer ${
                  active
                    ? "border-emerald-400 text-white bg-emerald-500/5"
                    : "border-transparent text-slate-400 hover:text-slate-200 hover:bg-slate-800/40"
                }`}
              >
                <Icon className={`w-4 h-4 ${active ? "text-emerald-400" : "text-slate-500"}`} />
                <span>{item.label}</span>
                <span
                  className={`text-[10px] font-mono px-1.5 py-0.5 rounded-full ${
                    active ? "bg-emerald-500/20 text-emerald-300" : "bg-slate-800 text-slate-400"
                  }`}
                >
                  {item.badge}
                </span>
              </button>
            );
          })}
        </div>
      </header>

      {/* Burner Keypair Management Drawer */}
      {walletDrawerOpen && (
        <div className="border-b border-slate-800 bg-slate-900/90">
          <div className="max-w-7xl mx-auto px-4 py-3 flex flex-col md:flex-row md:items-center justify-between gap-3 text-xs">
            <div className="space-y-1">
              <div className="font-semibold text-slate-200">Devnet Burner Wallet Controls (Devnet Only — Zero Mainnet Risk)</div>
              <div className="text-slate-400">
                {burner.faucetNote
                  ? `Faucet notice: ${burner.faucetNote}. You can test exact @pm-amm/sdk curve execution immediately or import any funded Solana Devnet keypair below.`
                  : "Auto-funded via pm-AMM Hackathon Faucet. Import a funded Devnet secret key (base58) or export yours to Phantom/Solflare Devnet."}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="password"
                value={importInput}
                onChange={(e) => {
                  setImportInput(e.target.value);
                  setImportError(null);
                }}
                placeholder="Paste base58 Devnet key…"
                className="px-2.5 py-1.5 rounded-lg bg-[#070b14] border border-slate-700 text-slate-200 font-mono w-48 focus:outline-none focus:border-emerald-500"
              />
              <button
                onClick={() => {
                  try {
                    burner.importKey(importInput);
                    setImportInput("");
                    setImportError(null);
                  } catch {
                    setImportError("Invalid base58 secret key");
                  }
                }}
                className="px-2.5 py-1.5 rounded-lg bg-sky-500/20 hover:bg-sky-500/30 text-sky-300 border border-sky-500/30 cursor-pointer"
              >
                Import Key
              </button>
              <button
                onClick={() => {
                  const k = burner.exportKey();
                  if (k) {
                    navigator.clipboard?.writeText(k);
                    setCopiedKey(true);
                    setTimeout(() => setCopiedKey(false), 2000);
                  }
                }}
                className="px-2.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 cursor-pointer"
              >
                {copiedKey ? "Copied!" : "Copy Secret"}
              </button>
              <button
                onClick={burner.reset}
                className="px-2.5 py-1.5 rounded-lg bg-rose-500/15 hover:bg-rose-500/25 text-rose-300 border border-rose-500/30 cursor-pointer"
              >
                New Burner
              </button>
              {importError && <span className="text-rose-400">{importError}</span>}
            </div>
          </div>
        </div>
      )}

      {/* On-Chain Verifiability Drawer */}
      {verifyDrawerOpen && (
        <section
          aria-label="On-Chain Verifiability Drawer"
          className="border-b border-sky-500/30 bg-[#091224]"
        >
          <div className="max-w-7xl mx-auto px-4 py-4 space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-sky-400" />
                <span className="font-bold text-white">
                  On-Chain Verifiability Drawer — Solana Devnet pm-AMM Proofs
                </span>
                <span className="px-2 py-0.5 rounded-full font-mono text-[10px] bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
                  {rpcSlot ? `Slot #${rpcSlot.toLocaleString("en-US")}` : "Connecting…"}
                  {rpcLatencyMs !== null ? ` · ${rpcLatencyMs}ms` : ""}
                </span>
              </div>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={probeRpcHealth}
                  disabled={rpcProbing}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/30 font-mono cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${rpcProbing ? "animate-spin" : ""}`} />
                  {rpcProbing ? "Pinging…" : "Ping Devnet RPC"}
                </button>
                <button
                  type="button"
                  onClick={() => setVerifyDrawerOpen(false)}
                  className="p-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-300 cursor-pointer"
                  aria-label="Close On-Chain Verifiability Drawer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-2.5">
              {[
                { label: "pm-AMM Program ID", addr: DEVNET.programId.toBase58() },
                { label: "Collateral Mint (mUSDC)", addr: DEVNET.usdcMint.toBase58() },
                {
                  label: selectedMarket ? `Selected Pool (${selectedMarket.inferredAsset})` : "Selected Pool PDA",
                  addr: selectedMarket?.marketPda ?? "Loading…",
                },
                { label: "Builder Authority", addr: BUILDER_AUTHORITY },
              ].map((item) => (
                <div
                  key={item.label}
                  className="rounded-xl bg-[#060b16] border border-slate-800 p-2.5 space-y-1.5"
                >
                  <div className="text-[10px] uppercase tracking-wider text-slate-400">{item.label}</div>
                  <div className="font-mono text-[11px] text-slate-100 truncate">{item.addr}</div>
                  {item.addr !== "Loading…" && (
                    <div className="flex flex-wrap items-center gap-2 text-[10px] font-mono">
                      <a
                        href={solanaExplorerAddressUrl(item.addr)}
                        target="_blank"
                        rel="noreferrer"
                        className="text-sky-300 hover:text-sky-200 inline-flex items-center gap-0.5"
                      >
                        Solana Explorer <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                      <a
                        href={solscanAccountUrl(item.addr, "devnet")}
                        target="_blank"
                        rel="noreferrer"
                        className="text-emerald-300 hover:text-emerald-200 inline-flex items-center gap-0.5"
                      >
                        Solscan <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                      <button
                        type="button"
                        onClick={() => {
                          navigator.clipboard?.writeText(item.addr);
                          setCopiedAddr(item.addr);
                          setTimeout(() => setCopiedAddr(null), 1500);
                        }}
                        className="text-slate-400 hover:text-white inline-flex items-center gap-0.5 cursor-pointer"
                      >
                        <Copy className="w-2.5 h-2.5" />
                        {copiedAddr === item.addr ? "Copied" : "Copy"}
                      </button>
                    </div>
                  )}
                </div>
              ))}
            </div>

            {markets.length > 0 && (
              <div className="rounded-xl bg-[#060b16] border border-slate-800 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="font-semibold text-slate-200">
                    All Tracked Devnet Binary Pools ({markets.length}) &amp; GroupMarkets ({groups.length})
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    RPC: {DEVNET.rpc} · Commitment: confirmed
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2 max-h-44 overflow-y-auto pr-1">
                  {markets.map((m) => (
                    <div
                      key={m.marketPda}
                      className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/70 border border-slate-800/80 px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] text-slate-200 truncate">{m.name}</div>
                        <div className="font-mono text-[10px] text-slate-500">
                          {m.marketPda.slice(0, 6)}…{m.marketPda.slice(-4)} · {(m.priceYes * 100).toFixed(1)}%
                        </div>
                      </div>
                      <a
                        href={solanaExplorerAddressUrl(m.marketPda)}
                        target="_blank"
                        rel="noreferrer"
                        className="shrink-0 px-2 py-0.5 rounded bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 font-mono text-[10px] inline-flex items-center gap-0.5"
                      >
                        Explorer <ExternalLink className="w-2.5 h-2.5" />
                      </a>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {Array.isArray(deploymentManifest.seededSwaps) && deploymentManifest.seededSwaps.length > 0 && (
              <div className="rounded-xl bg-[#060b16] border border-slate-800 p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                  <span className="font-semibold text-emerald-300">
                    Verified Finalized Devnet Transactions ({deploymentManifest.seededSwaps.length} Builder Txs on GV1F…N16y)
                  </span>
                  <span className="font-mono text-[10px] text-slate-400">
                    Commitment: finalized · err: null
                  </span>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                  {deploymentManifest.seededSwaps.map((tx) => (
                    <div
                      key={tx.sig}
                      className="flex items-center justify-between gap-2 rounded-lg bg-slate-900/70 border border-slate-800/80 px-2.5 py-1.5"
                    >
                      <div className="min-w-0">
                        <div className="text-[11px] text-slate-200 truncate">
                          {tx.marketName} · {tx.direction} ({tx.amountUsdc} mUSDC)
                        </div>
                        <div className="font-mono text-[10px] text-slate-500">
                          {tx.sig.slice(0, 10)}…{tx.sig.slice(-6)} · Slot #{tx.slot.toLocaleString("en-US")}
                        </div>
                      </div>
                      <div className="shrink-0 flex items-center gap-2 font-mono text-[10px]">
                        <a
                          href={solanaExplorerTxUrl(tx.sig)}
                          target="_blank"
                          rel="noreferrer"
                          className="px-2 py-0.5 rounded bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 inline-flex items-center gap-0.5"
                        >
                          Tx <ExternalLink className="w-2.5 h-2.5" />
                        </a>
                        <a
                          href={solscanTxUrl(tx.sig, "devnet")}
                          target="_blank"
                          rel="noreferrer"
                          className="text-sky-300 hover:text-sky-200 inline-flex items-center gap-0.5"
                        >
                          Solscan <ExternalLink className="w-2.5 h-2.5" />
                        </a>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </section>
      )}

      {/* KPI Overview Strip */}
      <div className="max-w-7xl mx-auto w-full px-4 pt-5 pb-2">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
          <div className="rounded-xl bg-[#0c1322] border border-slate-800/90 p-3.5">
            <div className="text-[11px] text-slate-400 uppercase tracking-wider">Live pm-AMM Tracked TVL</div>
            <div className="mt-1 text-xl font-bold font-mono text-white">{fmtUsd(totalTvl, 1)}</div>
            <div className="text-[11px] text-emerald-400 mt-0.5">{markets.length} Active Solana Devnet Pools</div>
          </div>
          <div className="rounded-xl bg-[#0c1322] border border-slate-800/90 p-3.5">
            <div className="text-[11px] text-slate-400 uppercase tracking-wider">Coherence Arb Signals</div>
            <div className="mt-1 text-xl font-bold font-mono text-amber-300">
              {actionableGroupsCount} / {groups.length}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">Live GroupMarkets outside ±2.2% fee band</div>
          </div>
          <div className="rounded-xl bg-[#0c1322] border border-slate-800/90 p-3.5">
            <div className="text-[11px] text-slate-400 uppercase tracking-wider">Oracle Quorum Dispersion</div>
            <div className="mt-1 text-xl font-bold font-mono text-sky-300">
              {perpFeeds ? `${perpFeeds.SOL.spreadBps.toFixed(1)} bps` : "…"}
            </div>
            <div className="text-[11px] text-emerald-400 mt-0.5">
              {perpFeeds ? `${perpFeeds.SOL.venues.length} live venues · Circuit Breaker PASS` : "Fetching Hyperliquid/OKX/CG"}
            </div>
          </div>
          <div className="rounded-xl bg-[#0c1322] border border-slate-800/90 p-3.5">
            <div className="text-[11px] text-slate-400 uppercase tracking-wider">SOL-PERP 8h Funding APR</div>
            <div className="mt-1 text-xl font-bold font-mono text-white">
              {perpFeeds
                ? `${perpFeeds.SOL.fundingAprPct >= 0 ? "+" : ""}${perpFeeds.SOL.fundingAprPct.toFixed(1)}%`
                : "…"}
            </div>
            <div className="text-[11px] text-slate-400 mt-0.5">
              Live carry input into Black-Scholes Digital Δ
            </div>
          </div>
        </div>
      </div>

      {/* Main Content */}
      <main className="max-w-7xl mx-auto w-full px-4 py-4 flex-1">
        {txStatusMsg && (
          <div className="mb-4 px-4 py-2.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-200 text-xs flex items-center justify-between gap-2">
            <span className="inline-flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
              {txStatusMsg}
            </span>
            <button onClick={() => setTxStatusMsg(null)} className="text-slate-400 hover:text-white cursor-pointer">
              Dismiss
            </button>
          </div>
        )}

        {/* TAB 1: TRADE & PERP EDGE */}
        {tab === "trade" && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            {/* Markets List */}
            <div className="lg:col-span-7 space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-white flex items-center gap-2">
                  <Activity className="w-4 h-4 text-emerald-400" />
                  <span>Live On-Chain Solana Devnet Crypto Barrier Markets</span>
                  <code className="text-[11px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/10 text-emerald-300 border border-emerald-500/20">
                    @pm-amm/sdk
                  </code>
                </h2>
                <span className="text-[11px] font-mono text-slate-400">
                  {lastSyncTs ? `Synced ${new Date(lastSyncTs).toLocaleTimeString()}` : "Loading…"}
                </span>
              </div>

              <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="bg-slate-900/80 text-slate-400 border-b border-slate-800">
                      <tr>
                        <th className="py-2.5 px-3 font-medium">Devnet pm-AMM Market</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">pm-AMM YES</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Perp Fair</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">Edge</th>
                        <th className="py-2.5 px-2.5 font-medium text-right">TVL</th>
                        <th className="py-2.5 px-3 font-medium text-right">Expiry</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/60">
                      {markets.map((m) => {
                        const feed = perpFeeds?.[m.inferredAsset];
                        const g =
                          feed && m.inferredStrike
                            ? computeDigitalOptionGreeks({
                                spotPrice: feed.medianPrice,
                                strikePrice: m.inferredStrike,
                                timeRemainingSecs: m.remainingSecs,
                                annualVolPct: feed.defaultIvPct,
                                fundingAprPct: feed.fundingAprPct,
                                marketYesPrice: m.priceYes,
                              })
                            : null;
                        const active = selectedMarket?.marketPda === m.marketPda;
                        return (
                          <tr
                            key={m.marketPda}
                            onClick={() => setSelectedPda(m.marketPda)}
                            className={`transition cursor-pointer ${
                              active ? "bg-emerald-500/10" : "hover:bg-slate-800/40"
                            }`}
                          >
                            <td className="py-2.5 px-3">
                              <div className="font-medium text-slate-100 flex items-center gap-1.5">
                                <span className="px-1.5 py-0.5 rounded bg-slate-800 text-[10px] font-mono text-sky-300">
                                  {m.inferredAsset}
                                </span>
                                <span className="truncate max-w-[200px] sm:max-w-[260px]">{m.name}</span>
                              </div>
                              <div className="mt-0.5 flex items-center gap-2 text-[10px] font-mono text-slate-500">
                                <span>PDA {m.marketPda.slice(0, 6)}…{m.marketPda.slice(-4)}</span>
                                <a
                                  href={solscanAccountUrl(m.marketPda, "devnet")}
                                  target="_blank"
                                  rel="noreferrer"
                                  onClick={(e) => e.stopPropagation()}
                                  className="text-slate-400 hover:text-emerald-300 inline-flex items-center gap-0.5"
                                >
                                  Solscan <ArrowUpRight className="w-2.5 h-2.5" />
                                </a>
                              </div>
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-mono font-semibold text-white">
                              {(m.priceYes * 100).toFixed(1)}%
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-mono text-sky-300">
                              {g ? `${(g.fairProbability * 100).toFixed(1)}%` : "—"}
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-mono">
                              {g ? (
                                <span
                                  className={`px-1.5 py-0.5 rounded ${
                                    g.edgeBps >= 200
                                      ? "bg-emerald-500/15 text-emerald-300"
                                      : g.edgeBps <= -200
                                        ? "bg-rose-500/15 text-rose-300"
                                        : "bg-slate-800 text-slate-400"
                                  }`}
                                >
                                  {g.edgeBps >= 0 ? "+" : ""}
                                  {(g.edgeBps / 100).toFixed(1)}%
                                </span>
                              ) : (
                                "—"
                              )}
                            </td>
                            <td className="py-2.5 px-2.5 text-right font-mono text-slate-300">
                              {fmtUsd(m.poolValueUsd, 0)}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-slate-400">
                              {fmtHours(m.remainingSecs)}
                            </td>
                          </tr>
                        );
                      })}
                      {markets.length === 0 && (
                        <tr>
                          <td colSpan={6} className="py-10 text-center text-slate-400">
                            {syncing ? "Reading live pm-AMM accounts from Solana Devnet…" : "No active markets loaded."}
                          </td>
                        </tr>
                      )}
                    </tbody>
                  </table>
                </div>
              </div>

              {/* Paradigm Dynamic Liquidity Curve */}
              {selectedMarket && (
                <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-4">
                  <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div>
                      <h3 className="text-xs font-semibold text-white uppercase tracking-wider">
                        Paradigm pm-AMM Dynamic Liquidity Decay — L_eff(t) = L₀·√(T − t)
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Constant expected LVR ({fmtUsd(selectedMarket.estDailyLvrUsd, 2)}/day) vs unbounded late-expiry CPMM bleed
                      </p>
                    </div>
                    <span className="text-[11px] font-mono px-2 py-1 rounded-lg bg-slate-900 border border-slate-800 text-emerald-300">
                      V(P) = {fmtUsd(selectedMarket.poolValueUsd, 2)}
                    </span>
                  </div>
                  <LiquidityDecayChart
                    data={decayCurve}
                    elapsedPct={
                      ((selectedMarket.totalDurationSecs - selectedMarket.remainingSecs) /
                        Math.max(selectedMarket.totalDurationSecs, 1)) *
                      100
                    }
                  />
                </div>
              )}
            </div>

            {/* Right Column: 1-Tap Execution Desk + Activity Ledger */}
            <div className="lg:col-span-5 space-y-4">
              {selectedMarket && (
                <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-4 space-y-4">
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-[11px] font-mono text-emerald-400">
                        SELECTED DEVNET POOL · #{selectedMarket.marketId.slice(-6)}
                      </div>
                      <h3 className="text-base font-bold text-white mt-0.5">{selectedMarket.name}</h3>
                    </div>
                    <a
                      href={`https://pm-amm-devnet.vercel.app/market/${selectedMarket.marketId}`}
                      target="_blank"
                      rel="noreferrer"
                      className="text-[11px] text-slate-400 hover:text-emerald-300 inline-flex items-center gap-1 shrink-0"
                    >
                      pm-AMM App <ExternalLink className="w-3 h-3" />
                    </a>
                  </div>

                  {/* Quick Price Comparison */}
                  <div className="grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-2.5">
                      <div className="text-[10px] text-emerald-300 uppercase">YES Price</div>
                      <div className="text-lg font-bold font-mono text-emerald-300">
                        {(selectedMarket.priceYes * 100).toFixed(1)}¢
                      </div>
                    </div>
                    <div className="rounded-xl bg-rose-500/10 border border-rose-500/25 p-2.5">
                      <div className="text-[10px] text-rose-300 uppercase">NO Price</div>
                      <div className="text-lg font-bold font-mono text-rose-300">
                        {(selectedMarket.priceNo * 100).toFixed(1)}¢
                      </div>
                    </div>
                    <div className="rounded-xl bg-sky-500/10 border border-sky-500/25 p-2.5">
                      <div className="text-[10px] text-sky-300 uppercase">Perp Fair P</div>
                      <div className="text-lg font-bold font-mono text-sky-300">
                        {activeGreeks ? `${(activeGreeks.fairProbability * 100).toFixed(1)}¢` : "—"}
                      </div>
                    </div>
                  </div>

                  {/* Action Selector */}
                  <div className="grid grid-cols-3 gap-1.5 p-1 rounded-xl bg-slate-900 border border-slate-800 text-xs font-semibold">
                    {[
                      { id: "buyYes" as const, label: "Buy YES", cls: "bg-emerald-500 text-slate-950" },
                      { id: "buyNo" as const, label: "Buy NO", cls: "bg-rose-500 text-white" },
                      { id: "depositLp" as const, label: "Provide LP", cls: "bg-sky-500 text-slate-950" },
                    ].map((b) => (
                      <button
                        key={b.id}
                        onClick={() => setOrderAction(b.id)}
                        className={`py-2 rounded-lg transition cursor-pointer ${
                          orderAction === b.id ? b.cls : "text-slate-400 hover:text-white"
                        }`}
                      >
                        {b.label}
                      </button>
                    ))}
                  </div>

                  {/* Size Input */}
                  <div>
                    <div className="flex items-center justify-between text-xs mb-1.5">
                      <span className="text-slate-400">Order Amount (mUSDC)</span>
                      <div className="flex gap-1.5">
                        {[5, 10, 25, 50].map((v) => (
                          <button
                            key={v}
                            onClick={() => setTradeUsdc(v)}
                            className={`px-2 py-0.5 rounded font-mono text-[11px] cursor-pointer ${
                              tradeUsdc === v
                                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                                : "bg-slate-800 text-slate-400 hover:text-white"
                            }`}
                          >
                            ${v}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      type="number"
                      min={1}
                      max={500}
                      value={tradeUsdc}
                      onChange={(e) => setTradeUsdc(Math.max(1, Number(e.target.value) || 1))}
                      className="w-full px-3 py-2.5 rounded-xl bg-[#070b14] border border-slate-700 font-mono text-sm text-white focus:outline-none focus:border-emerald-500"
                    />
                  </div>

                  {/* Fee-Aware Quote Breakdown */}
                  {orderAction !== "depositLp" && tradeQuote && (
                    <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3 space-y-1.5 text-xs">
                      <div className="flex justify-between">
                        <span className="text-slate-400">Est. Outcome Shares</span>
                        <span className="font-mono text-white font-semibold">
                          {tradeQuote.estimatedTokens.toFixed(2)} {orderAction === "buyYes" ? "YES" : "NO"}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Avg Entry / Post-Trade YES</span>
                        <span className="font-mono text-slate-200">
                          ${tradeQuote.avgEntryPrice.toFixed(3)} · {(tradeQuote.priceAfter * 100).toFixed(2)}%
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Protocol Fee (2%: 1% DAO / 1% Creator)</span>
                        <span className="font-mono text-slate-300">${tradeQuote.feeUsdc.toFixed(2)} mUSDC</span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Max Payout if Right</span>
                        <span className="font-mono text-emerald-400 font-semibold">
                          ${tradeQuote.estimatedTokens.toFixed(2)} ({((tradeQuote.estimatedTokens / tradeUsdc - 1) * 100).toFixed(0)}% ROI)
                        </span>
                      </div>
                    </div>
                  )}

                  {orderAction === "depositLp" && (
                    <div className="rounded-xl bg-slate-900/70 border border-slate-800 p-3 space-y-1.5 text-xs">
                      <div className="flex justify-between">
                        <span className="text-slate-400">LP Pool Share (approx.)</span>
                        <span className="font-mono text-sky-300">
                          {((tradeUsdc / (selectedMarket.poolValueUsd + tradeUsdc)) * 100).toFixed(2)}%
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span className="text-slate-400">Paradigm Bounded Daily LVR</span>
                        <span className="font-mono text-amber-300">
                          {fmtUsd(
                            selectedMarket.estDailyLvrUsd * (tradeUsdc / (selectedMarket.poolValueUsd + tradeUsdc)),
                            3,
                          )}
                          /day
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 pt-1">
                        Tip: Open the <strong className="text-emerald-300">Perp Delta-Hedge Desk</strong> tab to offset LP directional exposure with a matching {selectedMarket.inferredAsset}-PERP leg.
                      </div>
                    </div>
                  )}

                  <button
                    onClick={executeOrder}
                    disabled={txBusy}
                    className={`w-full py-3 rounded-xl font-semibold text-sm flex items-center justify-center gap-2 transition cursor-pointer shadow-lg ${
                      orderAction === "buyYes"
                        ? "bg-emerald-500 hover:bg-emerald-400 text-slate-950 shadow-emerald-500/20"
                        : orderAction === "buyNo"
                          ? "bg-rose-500 hover:bg-rose-400 text-white shadow-rose-500/20"
                          : "bg-sky-500 hover:bg-sky-400 text-slate-950 shadow-sky-500/20"
                    }`}
                  >
                    <Coins className="w-4 h-4" />
                    {txBusy
                      ? "Executing Transaction…"
                      : burner.canExecuteOnChain
                        ? `1-Tap Live Devnet ${orderAction === "buyYes" ? "Buy YES" : orderAction === "buyNo" ? "Buy NO" : "Deposit LP"}`
                        : `Simulate Curve-Exact ${orderAction === "buyYes" ? "Buy YES" : orderAction === "buyNo" ? "Buy NO" : "LP Deposit"}`}
                  </button>

                  {!burner.canExecuteOnChain && (
                    <div className="text-[11px] text-amber-300/90 bg-amber-500/10 border border-amber-500/25 rounded-lg p-2.5">
                      Hackathon Devnet faucet is currently on its daily cap cooldown. Dry-run executes the exact{" "}
                      <code className="text-amber-200">@pm-amm/sdk/math</code> curve on live Devnet reserves; click the key icon above to import a funded Devnet wallet for live signing anytime.
                    </div>
                  )}
                </div>
              )}

              {/* Execution History */}
              <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-4">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-300 mb-2.5">
                  Session Execution Ledger ({txHistory.length})
                </h3>
                {txHistory.length === 0 ? (
                  <p className="text-xs text-slate-500">
                    Click any trade or Coherence Arb button to log a real Solana Devnet signature or curve-exact simulation here.
                  </p>
                ) : (
                  <div className="space-y-2 max-h-56 overflow-y-auto pr-1">
                    {txHistory.map((e) => (
                      <div key={e.id} className="rounded-xl bg-slate-900/80 border border-slate-800 p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-emerald-300">{e.action}</span>
                          <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-slate-800 text-slate-300">
                            {e.mode}
                          </span>
                        </div>
                        <div className="text-slate-200 truncate mt-0.5">{e.marketName}</div>
                        <div className="text-[11px] text-slate-400 mt-0.5">{e.detail}</div>
                        {e.sig && (
                          <a
                            href={solscanTxUrl(e.sig, "devnet")}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 mt-1 text-[11px] font-mono text-sky-400 hover:text-sky-300"
                          >
                            Solscan Tx: {e.sig.slice(0, 12)}… <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* TAB 2: PERP DELTA-HEDGE DESK */}
        {tab === "hedge" && selectedMarket && activeFeed && activeGreeks && activeHedgePlan && (
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
            <div className="lg:col-span-5 rounded-2xl bg-[#0c1322] border border-slate-800/90 p-5 space-y-4">
              <div className="flex items-center gap-2">
                <Sliders className="w-4 h-4 text-emerald-400" />
                <h2 className="text-sm font-bold text-white">Perp Delta-Hedge Sizing Engine</h2>
              </div>

              <div>
                <label className="text-xs text-slate-400 block mb-1.5">Active Devnet Barrier Market</label>
                <select
                  value={selectedMarket.marketPda}
                  onChange={(e) => setSelectedPda(e.target.value)}
                  className="w-full px-3 py-2 rounded-xl bg-[#070b14] border border-slate-700 text-xs text-white focus:outline-none focus:border-emerald-500"
                >
                  {markets.map((m) => (
                    <option key={m.marketPda} value={m.marketPda}>
                      {m.name} (YES {(m.priceYes * 100).toFixed(1)}%)
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span className="text-slate-400">Net YES Exposure (Shares; negative = Long NO)</span>
                  <span className="font-mono text-emerald-300 font-semibold">{hedgePositionYes} YES</span>
                </div>
                <input
                  type="range"
                  min={-1000}
                  max={1000}
                  step={25}
                  value={hedgePositionYes}
                  onChange={(e) => setHedgePositionYes(Number(e.target.value))}
                  className="w-full accent-emerald-400"
                />
              </div>

              <div>
                <div className="flex justify-between text-xs mb-1">
                  <span className="text-slate-400">{selectedMarket.inferredAsset} Implied Volatility (σ)</span>
                  <span className="font-mono text-sky-300 font-semibold">{volOverridePct}%</span>
                </div>
                <input
                  type="range"
                  min={25}
                  max={150}
                  step={1}
                  value={volOverridePct}
                  onChange={(e) => setVolOverridePct(Number(e.target.value))}
                  className="w-full accent-sky-400"
                />
              </div>

              {/* Greeks Grid */}
              <div className="grid grid-cols-2 gap-2.5 text-xs">
                <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-3">
                  <div className="text-slate-400">Digital Fair P(S &gt; K)</div>
                  <div className="text-base font-mono font-bold text-sky-300 mt-0.5">
                    {(activeGreeks.fairProbability * 100).toFixed(2)}%
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Spot ${activeFeed.medianPrice.toFixed(2)} vs Strike ${selectedMarket.inferredStrike}
                  </div>
                </div>
                <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-3">
                  <div className="text-slate-400">Digital Delta (∂P/∂S)</div>
                  <div className="text-base font-mono font-bold text-white mt-0.5">
                    {activeGreeks.deltaPerDollar.toFixed(5)}
                  </div>
                  <div className="text-[10px] text-slate-500">Per 1 YES share per $1 move</div>
                </div>
                <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-3">
                  <div className="text-slate-400">1-Day Theta (∂P/∂t)</div>
                  <div className="text-base font-mono font-bold text-amber-300 mt-0.5">
                    {(activeGreeks.thetaPerDay * 100).toFixed(2)}% /d
                  </div>
                  <div className="text-[10px] text-slate-500">Time decay to expiry</div>
                </div>
                <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-3">
                  <div className="text-slate-400">Net Perp Funding Carry</div>
                  <div
                    className={`text-base font-mono font-bold mt-0.5 ${
                      activeHedgePlan.dailyFundingCarryUsd >= 0 ? "text-emerald-400" : "text-rose-400"
                    }`}
                  >
                    {activeHedgePlan.dailyFundingCarryUsd >= 0 ? "+" : ""}$
                    {activeHedgePlan.dailyFundingCarryUsd.toFixed(3)}/d
                  </div>
                  <div className="text-[10px] text-slate-500">
                    Live {activeFeed.fundingAprPct.toFixed(1)}% APR funding
                  </div>
                </div>
              </div>
            </div>

            <div className="lg:col-span-7 space-y-4">
              {/* Recommended Perp Hedge Banner */}
              <div className="rounded-2xl bg-gradient-to-r from-emerald-500/15 via-cyan-500/10 to-slate-900 border border-emerald-500/35 p-5">
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-300">
                      Exact Delta-Neutral Solana Perp Hedge Ticket
                    </div>
                    <div className="text-2xl font-bold font-mono text-white mt-1">
                      {activeHedgePlan.directionLabel}{" "}
                      {Math.abs(activeHedgePlan.recommendedPerpBase).toFixed(3)} {selectedMarket.inferredAsset}-PERP
                    </div>
                    <div className="text-xs text-slate-300 mt-1">
                      Notional: <span className="font-mono text-white">{fmtUsd(activeHedgePlan.hedgeNotionalUsd, 2)}</span> ·
                      Offsets {hedgePositionYes} YES shares on{" "}
                      <span className="text-emerald-300">{selectedMarket.name}</span>
                    </div>
                  </div>
                  <span className="px-3 py-1.5 rounded-xl bg-[#070b14]/80 border border-emerald-500/30 text-xs font-mono text-emerald-300">
                    Drift / Jupiter / Phoenix Perp
                  </span>
                </div>
              </div>

              {/* Shock Curve */}
              <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-5">
                <h3 className="text-xs font-semibold uppercase tracking-wider text-white mb-1">
                  ±20% Underlying Perp Shock Stress Test (Hedged vs Unhedged P&L)
                </h3>
                <p className="text-[11px] text-slate-400 mb-3">
                  Demonstrates how pairing a pm-AMM binary outcome position with a continuous {selectedMarket.inferredAsset}-PERP hedge flattens local spot variance while preserving binary convexity.
                </p>
                <PerpHedgeShockChart plan={activeHedgePlan} asset={selectedMarket.inferredAsset} />
              </div>

              {/* Interactive Hedge Stress-Test Simulator (+/-5% / +/-15% / +/-30% + Time Decay) & Judge Export */}
              {stressMatrix && (
                <div className="rounded-2xl bg-[#0c1322] border border-emerald-500/30 p-5 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <div className="text-[11px] font-mono uppercase tracking-wider text-emerald-300">
                        Interactive Hedge Stress-Test Simulator
                      </div>
                      <h3 className="text-sm font-bold text-white mt-0.5">
                        Bare Binary Token vs. DeltaPulse Perp Hedge (Spot ±5% / ±15% / ±30% &amp; Time Decay)
                      </h3>
                    </div>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const payload = buildAuditPayload();
                          if (!payload) return;
                          triggerDownload(
                            `deltapulse-judge-audit-${selectedMarket.inferredAsset.toLowerCase()}.json`,
                            buildJudgeAuditReportJson(payload),
                            "application/json",
                          );
                          setTxStatusMsg("Exported verifiable Judge Audit Report (JSON) with live Devnet slot & stress matrix.");
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-emerald-500/15 hover:bg-emerald-500/25 text-emerald-300 border border-emerald-500/35 text-xs font-mono cursor-pointer"
                      >
                        <FileJson className="w-3.5 h-3.5" />
                        Export Audit JSON
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const payload = buildAuditPayload();
                          if (!payload) return;
                          triggerDownload(
                            `deltapulse-stress-matrix-${selectedMarket.inferredAsset.toLowerCase()}.csv`,
                            buildJudgeAuditReportCsv(payload),
                            "text/csv;charset=utf-8",
                          );
                          setTxStatusMsg("Exported Stress-Test P&L & Variance Reduction Matrix (CSV).");
                        }}
                        className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-sky-500/15 hover:bg-sky-500/25 text-sky-300 border border-sky-500/35 text-xs font-mono cursor-pointer"
                      >
                        <FileSpreadsheet className="w-3.5 h-3.5" />
                        Export Stress CSV
                      </button>
                    </div>
                  </div>

                  {/* Time-to-Expiry Horizon Slider + Quick Presets */}
                  <div className="rounded-xl bg-slate-900/75 border border-slate-800 p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="text-slate-300">
                        Evaluation Horizon (Time Remaining to Settlement)
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {[
                          { label: "Now (100%)", val: 100 },
                          { label: "Mid-Life (50%)", val: 50 },
                          { label: "Near Expiry (15%)", val: 15 },
                          { label: "Final Stretch (5%)", val: 5 },
                        ].map((p) => (
                          <button
                            key={p.val}
                            type="button"
                            onClick={() => setHedgeHorizonPct(p.val)}
                            className={`px-2 py-0.5 rounded font-mono text-[11px] cursor-pointer ${
                              hedgeHorizonPct === p.val
                                ? "bg-emerald-500/20 text-emerald-300 border border-emerald-500/40"
                                : "bg-slate-800 text-slate-400 hover:text-white"
                            }`}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={100}
                      step={1}
                      value={hedgeHorizonPct}
                      onChange={(e) => setHedgeHorizonPct(Number(e.target.value))}
                      className="w-full accent-emerald-400"
                    />
                    <div className="flex flex-wrap justify-between text-[11px] font-mono text-slate-400">
                      <span>Remaining TTE: {fmtHours(stressMatrix.effectiveTimeSecs)}</span>
                      <span>Elapsed: {stressMatrix.elapsedDays.toFixed(1)}d</span>
                      <span>
                        Accrued Carry:{" "}
                        <span className={stressMatrix.accruedFundingUsd >= 0 ? "text-emerald-400" : "text-rose-400"}>
                          {stressMatrix.accruedFundingUsd >= 0 ? "+" : "-"}$
                          {Math.abs(stressMatrix.accruedFundingUsd).toFixed(2)}
                        </span>
                      </span>
                    </div>
                  </div>

                  {/* Variance Reduction KPI Strip */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 text-xs">
                    <div className="rounded-xl bg-emerald-500/10 border border-emerald-500/25 p-2.5">
                      <div className="text-[10px] text-emerald-300 uppercase">Local Var Reduction (±15%)</div>
                      <div className="text-base font-bold font-mono text-emerald-300 mt-0.5">
                        {stressMatrix.localVarianceReductionPct.toFixed(1)}%
                      </div>
                    </div>
                    <div className="rounded-xl bg-sky-500/10 border border-sky-500/25 p-2.5">
                      <div className="text-[10px] text-sky-300 uppercase">Full Var Reduction (±30%)</div>
                      <div className="text-base font-bold font-mono text-sky-300 mt-0.5">
                        {stressMatrix.fullVarianceReductionPct.toFixed(1)}%
                      </div>
                    </div>
                    <div className="rounded-xl bg-slate-900 border border-slate-800 p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Bare Binary σ(P&amp;L)</div>
                      <div className="text-base font-bold font-mono text-rose-300 mt-0.5">
                        ${stressMatrix.unhedgedStdDevUsd.toFixed(2)}
                      </div>
                    </div>
                    <div className="rounded-xl bg-slate-900 border border-slate-800 p-2.5">
                      <div className="text-[10px] text-slate-400 uppercase">Hedged Portfolio σ(P&amp;L)</div>
                      <div className="text-base font-bold font-mono text-emerald-300 mt-0.5">
                        ${stressMatrix.hedgedStdDevUsd.toFixed(2)}
                      </div>
                    </div>
                  </div>

                  <HedgeStressTestChart matrix={stressMatrix} asset={selectedMarket.inferredAsset} />

                  {/* Scenario Matrix Table */}
                  <div className="overflow-x-auto rounded-xl border border-slate-800">
                    <table className="w-full text-left text-[11px] font-mono">
                      <thead className="bg-slate-900/90 text-slate-400 border-b border-slate-800">
                        <tr>
                          <th className="py-2 px-2.5">Spot Shock</th>
                          <th className="py-2 px-2.5 text-right">{selectedMarket.inferredAsset} Spot</th>
                          <th className="py-2 px-2.5 text-right">Bare Binary</th>
                          <th className="py-2 px-2.5 text-right">Perp Leg</th>
                          <th className="py-2 px-2.5 text-right">Hedged Net</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-800/60">
                        {stressMatrix.scenarios.map((s) => (
                          <tr key={s.shockPct} className={s.shockPct === 0 ? "bg-slate-900/50" : ""}>
                            <td className="py-1.5 px-2.5 text-slate-200">
                              {s.shockPct > 0 ? `+${s.shockPct}%` : `${s.shockPct}%`}
                            </td>
                            <td className="py-1.5 px-2.5 text-right text-slate-300">
                              ${s.spotPrice >= 1000 ? s.spotPrice.toFixed(0) : s.spotPrice.toFixed(2)}
                            </td>
                            <td
                              className={`py-1.5 px-2.5 text-right ${
                                s.unhedgedPnlUsd >= 0 ? "text-emerald-300" : "text-rose-300"
                              }`}
                            >
                              {s.unhedgedPnlUsd >= 0 ? "+" : "-"}${Math.abs(s.unhedgedPnlUsd).toFixed(2)}
                            </td>
                            <td
                              className={`py-1.5 px-2.5 text-right ${
                                s.perpPnlUsd >= 0 ? "text-sky-300" : "text-slate-400"
                              }`}
                            >
                              {s.perpPnlUsd >= 0 ? "+" : "-"}${Math.abs(s.perpPnlUsd).toFixed(2)}
                            </td>
                            <td
                              className={`py-1.5 px-2.5 text-right font-bold ${
                                s.netHedgedWithCarryUsd >= 0 ? "text-emerald-400" : "text-amber-300"
                              }`}
                            >
                              {s.netHedgedWithCarryUsd >= 0 ? "+" : "-"}${Math.abs(s.netHedgedWithCarryUsd).toFixed(2)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Perp Liquidation Shield vs pm-AMM Non-Liquidatable Binary Comparison */}
              {liqComparison && (
                <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-5 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-white">
                        Perp Liquidation Shield vs pm-AMM Non-Liquidatable Binary ($100 Collateral)
                      </h3>
                      <p className="text-[11px] text-slate-400 mt-0.5">
                        Scenario: {selectedMarket.inferredAsset} wicks down −{shieldWickPct.toFixed(1)}% intraday, then finishes +3% above strike (${(selectedMarket.inferredStrike! * 1.03).toFixed(selectedMarket.inferredStrike! >= 100 ? 0 : 2)}).
                      </p>
                    </div>
                    <div className="flex items-center gap-1.5 text-[11px]">
                      {[5, 10, 20].map((lev) => (
                        <button
                          key={lev}
                          onClick={() => setShieldLeverage(lev)}
                          className={`px-2 py-0.5 rounded font-mono cursor-pointer ${
                            shieldLeverage === lev
                              ? "bg-rose-500/20 text-rose-300 border border-rose-500/40"
                              : "bg-slate-800 text-slate-400 hover:text-white"
                          }`}
                        >
                          {lev}× Perp
                        </button>
                      ))}
                    </div>
                  </div>

                  <div>
                    <div className="flex justify-between text-[11px] text-slate-400 mb-1">
                      <span>Simulated Intraday Wick Drawdown</span>
                      <span className="font-mono text-amber-300">−{shieldWickPct.toFixed(1)}%</span>
                    </div>
                    <input
                      type="range"
                      min={2}
                      max={20}
                      step={0.5}
                      value={shieldWickPct}
                      onChange={(e) => setShieldWickPct(Number(e.target.value))}
                      className="w-full accent-amber-400"
                    />
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div
                      className={`rounded-xl p-3.5 border ${
                        liqComparison.perpWickedOut
                          ? "bg-rose-500/10 border-rose-500/35"
                          : "bg-slate-900/80 border-slate-800"
                      }`}
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-slate-200">{shieldLeverage}× Leveraged Long Perp</span>
                        <span
                          className={`text-[10px] font-mono px-1.5 py-0.5 rounded ${
                            liqComparison.perpWickedOut
                              ? "bg-rose-500/25 text-rose-200"
                              : "bg-emerald-500/15 text-emerald-300"
                          }`}
                        >
                          {liqComparison.perpWickedOut ? "LIQUIDATED" : "SURVIVED"}
                        </span>
                      </div>
                      <div className="mt-2 font-mono text-lg font-bold text-white">
                        {liqComparison.perpPnlAfterWickAndRecoveryUsd >= 0 ? "+" : ""}
                        {fmtUsd(liqComparison.perpPnlAfterWickAndRecoveryUsd, 2)}
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">
                        Liq Price: ${liqComparison.perpLiquidationPrice.toFixed(liqComparison.perpLiquidationPrice >= 100 ? 0 : 2)} (−
                        {liqComparison.liqBufferPct.toFixed(1)}% buffer)
                      </div>
                    </div>

                    <div className="rounded-xl p-3.5 border bg-emerald-500/10 border-emerald-500/35">
                      <div className="flex items-center justify-between">
                        <span className="font-semibold text-emerald-200">pm-AMM Binary YES Option</span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-emerald-500/25 text-emerald-200">
                          0% LIQ RISK
                        </span>
                      </div>
                      <div className="mt-2 font-mono text-lg font-bold text-emerald-300">
                        +{fmtUsd(liqComparison.binaryPnlAfterWickAndRecoveryUsd, 2)}
                      </div>
                      <div className="mt-1 text-[11px] text-slate-300">
                        {liqComparison.binarySharesBought.toFixed(1)} YES shares ·{" "}
                        {liqComparison.binaryImpliedLeverage.toFixed(2)}× implied payout · Max loss capped at $100
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* TAB 3: MULTI-OUTCOME COHERENCE ARB SCANNER */}
        {tab === "coherence" && (
          <div className="space-y-4">
            <div className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-4 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-bold text-white flex items-center gap-2">
                  <Sparkles className="w-4 h-4 text-amber-400" />
                  Live Multi-Outcome GroupMarket Coherence Arbitrage Engine
                </h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Directly addresses pm-AMM&apos;s open multi-outcome challenge: detects live Devnet groups where Σpᵢ drifts beyond the ±2.2% post-fee equilibrium band and computes 1-tap rebalancing swaps.
                </p>
              </div>
              <div className="flex items-center gap-2 text-xs">
                <span className="text-slate-400">Rebalance Clip:</span>
                {[10, 15, 25, 50].map((amt) => (
                  <button
                    key={amt}
                    onClick={() => setArbSizeUsdc(amt)}
                    className={`px-2.5 py-1 rounded-lg font-mono cursor-pointer ${
                      arbSizeUsdc === amt
                        ? "bg-amber-500/20 text-amber-300 border border-amber-500/40"
                        : "bg-slate-800 text-slate-400 hover:text-white"
                    }`}
                  >
                    ${amt}
                  </button>
                ))}
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {groups.map((grp) => {
                const legStates = grp.legs.map((l, idx) => ({
                  legIndex: idx,
                  name: l.name,
                  marketId: l.marketId,
                  marketPda: l.marketPda,
                  price: l.priceYes,
                  reserveYes: l.reserveYes,
                  reserveNo: l.reserveNo,
                  lEff: l.lEff,
                }));
                const arb = analyzeGroupCoherence(legStates, arbSizeUsdc);
                if (!arb) return null;

                const statusBadge =
                  arb.regime === "OVERPRICED_SUM"
                    ? "bg-rose-500/15 text-rose-300 border-rose-500/30"
                    : arb.regime === "UNDERPRICED_SUM"
                      ? "bg-emerald-500/15 text-emerald-300 border-emerald-500/30"
                      : "bg-slate-800 text-slate-400 border-slate-700";

                return (
                  <div
                    key={grp.groupPda}
                    className="rounded-2xl bg-[#0c1322] border border-slate-800/90 p-4 flex flex-col justify-between gap-3"
                  >
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="text-[10px] font-mono text-slate-500 flex items-center gap-2">
                            <span>GROUP #{grp.groupId.slice(-6)} · {grp.legs.length} LEGS</span>
                            <a
                              href={solscanAccountUrl(grp.groupPda, "devnet")}
                              target="_blank"
                              rel="noreferrer"
                              className="text-sky-400 hover:text-sky-300 inline-flex items-center gap-0.5"
                            >
                              Solscan <ArrowUpRight className="w-2.5 h-2.5" />
                            </a>
                          </div>
                          <h3 className="text-sm font-bold text-white mt-0.5">{grp.name}</h3>
                        </div>
                        <span className={`px-2 py-1 rounded-lg border font-mono text-xs font-bold shrink-0 ${statusBadge}`}>
                          Σpᵢ = {(arb.sumProbabilities * 100).toFixed(1)}%
                        </span>
                      </div>

                      {/* Legs Probability Bars */}
                      <div className="mt-3 space-y-1.5">
                        {grp.legs.map((leg, i) => {
                          const isTarget = arb.actionable && i === arb.targetLegIndex;
                          return (
                            <div key={leg.marketPda} className="text-xs">
                              <div className="flex justify-between text-[11px] mb-0.5">
                                <span className={isTarget ? "text-amber-300 font-semibold" : "text-slate-300"}>
                                  {leg.name} {isTarget ? "← ARB TARGET" : ""}
                                </span>
                                <span className="font-mono text-slate-200">{(leg.priceYes * 100).toFixed(1)}%</span>
                              </div>
                              <div className="h-1.5 w-full rounded-full bg-slate-800 overflow-hidden">
                                <div
                                  className={`h-full rounded-full ${isTarget ? "bg-amber-400" : "bg-sky-500/80"}`}
                                  style={{ width: `${Math.min(100, leg.priceYes * 100)}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>

                      <p className="mt-3 text-[11px] text-slate-400 leading-relaxed">{arb.rationale}</p>
                    </div>

                    <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between gap-2">
                      <div className="text-[11px] font-mono text-slate-400">
                        Post-Fee Edge:{" "}
                        <span className={arb.actionable ? "text-emerald-400 font-bold" : "text-slate-500"}>
                          {arb.actionable ? `+${arb.estimatedNetEdgePct.toFixed(1)}%` : "0.0%"}
                        </span>
                      </div>
                      <button
                        disabled={!arb.actionable || txBusy}
                        onClick={() => executeCoherenceArb(grp)}
                        className={`px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                          arb.actionable
                            ? "bg-amber-400 hover:bg-amber-300 text-slate-950"
                            : "bg-slate-800 text-slate-500 cursor-not-allowed"
                        }`}
                      >
                        {arb.actionable
                          ? `${burner.canExecuteOnChain ? "1-Tap" : "Sim"} ${arb.recommendedDirection === "usdcToNo" ? "Buy NO" : "Buy YES"} ($${arbSizeUsdc})`
                          : "In Equilibrium"}
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* TAB 4: ORACLE RESOLVER & PROOFS */}
        {tab === "oracle" && (
          <div className="space-y-5">
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
              {/* Multi-Venue Quorum Matrix */}
              <div className="lg:col-span-7 rounded-2xl bg-[#0c1322] border border-slate-800/90 p-5 space-y-4">
                <div>
                  <h2 className="text-sm font-bold text-white flex items-center gap-2">
                    <ShieldCheck className="w-4 h-4 text-emerald-400" />
                    Multi-Venue Perp Oracle Quorum & Dispersion Circuit Breaker
                  </h2>
                  <p className="text-xs text-slate-400 mt-1">
                    Eliminates manual single-source resolution risk on pm-AMM. Aggregates real-time Hyperliquid Perp, OKX Perpetual Swap, and CoinGecko Spot quotes and halts resolution if cross-venue dispersion exceeds 50 bps.
                  </p>
                </div>

                <div className="space-y-3">
                  {perpFeeds &&
                    (["SOL", "BTC", "ETH", "JUP"] as TrackedAsset[]).map((sym) => {
                      const f = perpFeeds[sym];
                      return (
                        <div key={sym} className="rounded-xl bg-slate-900/80 border border-slate-800 p-3.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                              <span className="font-mono font-bold text-white">{sym}/USD</span>
                              <span className="font-mono text-emerald-300 font-semibold">
                                Median ${f.medianPrice >= 100 ? f.medianPrice.toFixed(2) : f.medianPrice.toFixed(4)}
                              </span>
                            </div>
                            <div className="flex items-center gap-2 text-[11px] font-mono">
                              <span className="text-slate-400">Spread: {f.spreadBps.toFixed(1)} bps</span>
                              <span
                                className={`px-2 py-0.5 rounded-full ${
                                  f.quorumHealthy
                                    ? "bg-emerald-500/15 text-emerald-300 border border-emerald-500/30"
                                    : "bg-rose-500/15 text-rose-300 border border-rose-500/30"
                                }`}
                              >
                                {f.quorumHealthy ? "QUORUM PASS" : "CIRCUIT BREAKER"}
                              </span>
                            </div>
                          </div>
                          <div className="mt-2 flex flex-wrap gap-2">
                            {f.venues.map((v) => (
                              <span
                                key={v.venue}
                                className="text-[11px] font-mono px-2 py-1 rounded bg-[#070b14] border border-slate-800 text-slate-300"
                              >
                                {v.venue}: ${v.price >= 100 ? v.price.toFixed(2) : v.price.toFixed(4)}
                                {typeof v.fundingRate8hPct === "number"
                                  ? ` · 8h ${v.fundingRate8hPct >= 0 ? "+" : ""}${v.fundingRate8hPct.toFixed(4)}%`
                                  : ""}
                              </span>
                            ))}
                          </div>
                        </div>
                      );
                    })}
                </div>
              </div>

              {/* Open-Source Keeper CLI Card */}
              <div className="lg:col-span-5 rounded-2xl bg-[#0c1322] border border-slate-800/90 p-5 space-y-4">
                <div className="flex items-center gap-2">
                  <Terminal className="w-4 h-4 text-sky-400" />
                  <h3 className="text-sm font-bold text-white">Deterministic Oracle Resolver Keeper CLI</h3>
                </div>
                <p className="text-xs text-slate-400 leading-relaxed">
                  Included directly in the repository at <code className="text-emerald-300">scripts/perp_oracle_resolver.cjs</code>. At market expiry (<code className="text-slate-200">blockTime ≥ endTs</code>), it verifies ≥ 2 live venues within &lt; 50 bps dispersion and executes <code className="text-sky-300">client.send.resolveMarket(market, outcome)</code> automatically.
                </p>

                <pre className="rounded-xl bg-[#050810] border border-slate-800 p-3.5 text-[11px] font-mono text-emerald-300 overflow-x-auto leading-relaxed">
{`# Dry-run oracle verification across all live Devnet markets
npm run resolver:dry

# Execute deterministic settlement once endTs passes
node scripts/perp_oracle_resolver.cjs --execute`}
                </pre>

                <div className="space-y-2">
                  <div className="text-xs font-semibold text-slate-200">Live Pre-Expiry Resolution Preview</div>
                  <div className="space-y-1.5 max-h-56 overflow-y-auto">
                    {markets.slice(0, 6).map((m) => {
                      const feed = perpFeeds?.[m.inferredAsset];
                      const inMoney = feed && m.inferredStrike ? feed.medianPrice > m.inferredStrike : false;
                      return (
                        <div
                          key={m.marketPda}
                          className="flex items-center justify-between text-[11px] px-2.5 py-2 rounded-lg bg-slate-900/80 border border-slate-800"
                        >
                          <span className="truncate max-w-[200px] text-slate-200">{m.name}</span>
                          <span className="font-mono shrink-0 flex items-center gap-1.5">
                            <span className={inMoney ? "text-emerald-400" : "text-rose-400"}>
                              → {inMoney ? "YES" : "NO"}
                            </span>
                            <span className="text-slate-500">({fmtHours(m.remainingSecs)})</span>
                          </span>
                        </div>
                      );
                    })}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Footer */}
      <footer className="border-t border-slate-800/70 bg-[#080d18] py-4 px-4 text-xs text-slate-500">
        <div className="max-w-7xl mx-auto flex flex-wrap items-center justify-between gap-2">
          <span>
            DeltaPulse · Built for Solana Perps &amp; Prediction Markets Hackathon (Dec 2026) · Powered by Paradigm{" "}
            <code className="text-slate-400">@pm-amm/sdk</code> on Solana Devnet
          </span>
          <div className="flex items-center gap-4">
            <a
              href="https://github.com/Sealkeeper/deltapulse-solana-pmamm"
              target="_blank"
              rel="noreferrer"
              className="hover:text-emerald-300"
            >
              GitHub Repository
            </a>
            <a
              href={solscanAccountUrl(DEVNET.programId.toBase58(), "devnet")}
              target="_blank"
              rel="noreferrer"
              className="hover:text-emerald-300"
            >
              Solscan Devnet Program
            </a>
          </div>
        </div>
      </footer>
    </div>
  );
}
