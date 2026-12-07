import { Connection, PublicKey } from "@solana/web3.js";
import { PmAmmClient } from "@pm-amm/sdk";
import {
  expectedDailyLvr,
  i80f48ToNumber,
  poolValue,
  priceFromReserves,
} from "@pm-amm/sdk/math";
import { DEVNET } from "./burner";
import type { TrackedAsset } from "./perpFeeds";
import deploymentManifest from "../config/devnet-deployments.json";

export interface LiveOnChainMarket {
  marketId: string;
  marketPda: string;
  name: string;
  authority: string;
  startTs: number;
  endTs: number;
  remainingSecs: number;
  totalDurationSecs: number;
  lZero: number;
  lEff: number;
  reserveYes: number;
  reserveNo: number;
  priceYes: number;
  priceNo: number;
  poolValueUsd: number;
  estDailyLvrUsd: number;
  totalLpShares: number;
  resolved: boolean;
  winningSide: number;
  groupPda: string | null;
  inferredAsset: TrackedAsset;
  inferredStrike: number | null;
  kind: "perp_barrier" | "perp_funding" | "event";
}

export interface LiveOnChainGroup {
  groupId: string;
  groupPda: string;
  name: string;
  endTs: number;
  legCount: number;
  resolved: boolean;
  totalSeededBps: number;
  legs: LiveOnChainMarket[];
}

const ZERO_PUBKEY = "11111111111111111111111111111111";

export function decodeOnChainName(raw: number[] | Uint8Array): string {
  try {
    const bytes = Uint8Array.from(raw);
    const trimmedEnd = bytes.indexOf(0);
    const slice = trimmedEnd >= 0 ? bytes.subarray(0, trimmedEnd) : bytes;
    return new TextDecoder("utf-8").decode(slice).trim() || "Unnamed Market";
  } catch {
    return "Unnamed Market";
  }
}

export function inferPerpMetadata(name: string): {
  asset: TrackedAsset;
  strike: number | null;
  kind: "perp_barrier" | "perp_funding" | "event";
} {
  const upper = name.toUpperCase();
  let asset: TrackedAsset = "SOL";
  if (upper.includes("BTC") || upper.includes("BITCOIN")) asset = "BTC";
  else if (upper.includes("ETH") || upper.includes("ETHEREUM")) asset = "ETH";
  else if (upper.includes("JUP") || upper.includes("JUPITER")) asset = "JUP";

  const isFunding = upper.includes("FUNDING") || upper.includes("APR") || upper.includes("RATE");
  const match = name.match(/\$([0-9][0-9,]*(?:\.[0-9]+)?)(k|K)?/);
  let strike: number | null = null;
  if (match) {
    const base = Number(match[1].replace(/,/g, ""));
    strike = match[2] ? base * 1000 : base;
  }

  return {
    asset,
    strike,
    kind: isFunding ? "perp_funding" : strike !== null ? "perp_barrier" : "event",
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapDecodedMarket(pdaStr: string, a: any, now: number): LiveOnChainMarket | null {
  const endTs = Number(a.endTs.toString());
  const startTs = Number(a.startTs.toString());
  const remainingSecs = Math.max(endTs - now, 1);
  const totalDurationSecs = Math.max(endTs - startTs, 300);
  const lZero = i80f48ToNumber(a.lZero);
  const lEff = lZero * Math.sqrt(remainingSecs);
  const reserveYes = i80f48ToNumber(a.reserveYes);
  const reserveNo = i80f48ToNumber(a.reserveNo);

  if (!Number.isFinite(lEff) || lEff <= 0) return null;

  const priceYes = Math.min(0.995, Math.max(0.005, priceFromReserves(reserveYes, reserveNo, lEff)));
  const pVal = Math.max(0, poolValue(priceYes, lEff) / 1_000_000);
  const dailyLvr = Math.max(0, expectedDailyLvr(priceYes, lEff, remainingSecs) / 1_000_000);
  const name = decodeOnChainName(a.name as unknown as number[]);
  const meta = inferPerpMetadata(name);
  const groupStr = a.group.toBase58();

  return {
    marketId: a.marketId.toString(),
    marketPda: pdaStr,
    name,
    authority: a.authority.toBase58(),
    startTs,
    endTs,
    remainingSecs,
    totalDurationSecs,
    lZero,
    lEff,
    reserveYes,
    reserveNo,
    priceYes,
    priceNo: 1 - priceYes,
    poolValueUsd: pVal,
    estDailyLvrUsd: dailyLvr,
    totalLpShares: i80f48ToNumber(a.totalLpShares),
    resolved: Boolean(a.resolved),
    winningSide: Number(a.winningSide ?? 0),
    groupPda: groupStr === ZERO_PUBKEY ? null : groupStr,
    inferredAsset: meta.asset,
    inferredStrike: meta.strike,
    kind: meta.kind,
  };
}

/**
 * Ultra-efficient 2-RPC-call Solana Devnet batch loader using getMultipleAccountsInfo.
 * Avoids public Devnet rate limits while decoding 100% live reserves from GV1F...N16y.
 */
export async function fetchCuratedLiveDevnetState(connection: Connection): Promise<{
  markets: LiveOnChainMarket[];
  groups: LiveOnChainGroup[];
  fetchedAt: number;
}> {
  const client = PmAmmClient.readOnly(connection, DEVNET.programId, DEVNET.usdcMint);
  const now = Math.floor(Date.now() / 1000);

  const marketPks = deploymentManifest.binaryMarkets.map((s) => new PublicKey(s.marketPda));
  const groupPks = (deploymentManifest.curatedGroups || []).map((g) => new PublicKey(g.groupPda));

  // Batch Call #1: Fetch all 10 binary markets + all 7 group accounts in ONE single RPC call!
  const batch1Pks = [...marketPks, ...groupPks];
  const batch1Infos = await connection.getMultipleAccountsInfo(batch1Pks, "confirmed");

  const markets: LiveOnChainMarket[] = [];
  for (let i = 0; i < marketPks.length; i++) {
    const info = batch1Infos[i];
    if (!info?.data) continue;
    try {
      const decoded = client.program.coder.accounts.decode("market", info.data);
      const mapped = mapDecodedMarket(marketPks[i].toBase58(), decoded, now);
      if (mapped) markets.push(mapped);
    } catch {
      // Skip malformed account
    }
  }
  markets.sort((a, b) => b.poolValueUsd - a.poolValueUsd);

  // Decode all GroupMarket accounts and collect every leg PDA into a single batch!
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const decodedGroups: Array<{ pda: string; acc: any; legPks: PublicKey[] }> = [];
  const allLegPks: PublicKey[] = [];

  for (let j = 0; j < groupPks.length; j++) {
    const info = batch1Infos[marketPks.length + j];
    if (!info?.data) continue;
    try {
      const acc = client.program.coder.accounts.decode("groupMarket", info.data);
      const legPks: PublicKey[] = [];
      for (let k = 0; k < acc.legCount; k++) {
        const pk = acc.legs[k] as PublicKey | undefined;
        if (pk && pk.toBase58() !== ZERO_PUBKEY) {
          legPks.push(pk);
          allLegPks.push(pk);
        }
      }
      decodedGroups.push({ pda: groupPks[j].toBase58(), acc, legPks });
    } catch {
      // Skip malformed group
    }
  }

  // Batch Call #2: Fetch ALL leg Market accounts across all 7 groups in ONE single RPC call!
  const legByPda = new Map<string, LiveOnChainMarket>();
  if (allLegPks.length > 0) {
    const legInfos = await connection.getMultipleAccountsInfo(allLegPks, "confirmed");
    for (let i = 0; i < allLegPks.length; i++) {
      const info = legInfos[i];
      if (!info?.data) continue;
      try {
        const decoded = client.program.coder.accounts.decode("market", info.data);
        const mapped = mapDecodedMarket(allLegPks[i].toBase58(), decoded, now);
        if (mapped) legByPda.set(mapped.marketPda, mapped);
      } catch {
        // Skip malformed leg
      }
    }
  }

  const groups: LiveOnChainGroup[] = [];
  for (const { pda, acc, legPks } of decodedGroups) {
    const legs = legPks
      .map((pk) => legByPda.get(pk.toBase58()))
      .filter((l): l is LiveOnChainMarket => Boolean(l));
    if (legs.length >= 2) {
      groups.push({
        groupId: acc.groupId.toString(),
        groupPda: pda,
        name: decodeOnChainName(acc.name as unknown as number[]),
        endTs: Number(acc.endTs.toString()),
        legCount: acc.legCount,
        resolved: Boolean(acc.resolved),
        totalSeededBps: Number(acc.totalSeededBps ?? 10000),
        legs,
      });
    }
  }

  groups.sort((a, b) => {
    const driftA = Math.abs(a.legs.reduce((s, l) => s + l.priceYes, 0) - 1);
    const driftB = Math.abs(b.legs.reduce((s, l) => s + l.priceYes, 0) - 1);
    return driftB - driftA;
  });

  return { markets, groups, fetchedAt: Date.now() };
}

export async function refreshSingleMarket(
  connection: Connection,
  marketPda: string,
): Promise<LiveOnChainMarket | null> {
  const client = PmAmmClient.readOnly(connection, DEVNET.programId, DEVNET.usdcMint);
  const acc = await client.fetchMarket(new PublicKey(marketPda));
  if (!acc) return null;
  return mapDecodedMarket(marketPda, acc, Math.floor(Date.now() / 1000));
}
