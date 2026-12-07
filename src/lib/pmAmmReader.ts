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
 * Fast (<500ms) live Solana Devnet sync: directly fetches all curated deep crypto barrier PDAs
 * and multi-outcome GroupMarket PDAs + legs straight from GV1F...N16y on Devnet RPC.
 */
export async function fetchCuratedLiveDevnetState(connection: Connection): Promise<{
  markets: LiveOnChainMarket[];
  groups: LiveOnChainGroup[];
  fetchedAt: number;
}> {
  const client = PmAmmClient.readOnly(connection, DEVNET.programId, DEVNET.usdcMint);
  const now = Math.floor(Date.now() / 1000);

  const marketSpecs = deploymentManifest.binaryMarkets;
  const groupSpecs = deploymentManifest.curatedGroups || [];

  const [marketAccounts, groupAccounts] = await Promise.all([
    Promise.all(
      marketSpecs.map(async (s) => {
        try {
          const acc = await client.fetchMarket(new PublicKey(s.marketPda));
          return acc ? mapDecodedMarket(s.marketPda, acc, now) : null;
        } catch {
          return null;
        }
      }),
    ),
    Promise.all(
      groupSpecs.map(async (g) => {
        try {
          const acc = await client.fetchGroup(new PublicKey(g.groupPda));
          return acc ? { pda: g.groupPda, acc } : null;
        } catch {
          return null;
        }
      }),
    ),
  ]);

  const markets = marketAccounts.filter((m): m is LiveOnChainMarket => m !== null);
  markets.sort((a, b) => b.poolValueUsd - a.poolValueUsd);

  const validGroups = groupAccounts.filter((x): x is NonNullable<typeof x> => x !== null);
  const groups: LiveOnChainGroup[] = [];

  await Promise.all(
    validGroups.map(async ({ pda, acc }) => {
      const legPks: PublicKey[] = [];
      for (let i = 0; i < acc.legCount; i++) {
        const pk = acc.legs[i] as PublicKey | undefined;
        if (pk && pk.toBase58() !== ZERO_PUBKEY) legPks.push(pk);
      }
      const legResults = await Promise.all(
        legPks.map(async (pk) => {
          try {
            const m = await client.fetchMarket(pk);
            return m ? mapDecodedMarket(pk.toBase58(), m, now) : null;
          } catch {
            return null;
          }
        }),
      );
      const legs = legResults.filter((l): l is LiveOnChainMarket => l !== null);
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
    }),
  );

  // Sort largest absolute coherence drift first so top arb opportunities appear immediately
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
