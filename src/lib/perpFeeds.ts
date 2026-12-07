export type TrackedAsset = "SOL" | "BTC" | "ETH" | "JUP";

export interface VenueQuote {
  venue: string;
  price: number;
  fundingRate8hPct?: number;
  openInterestUsd?: number;
  volume24hUsd?: number;
  updatedAt: number;
}

export interface PerpAssetFeed {
  asset: TrackedAsset;
  medianPrice: number;
  change24hPct: number;
  fundingRate8hPct: number;
  fundingAprPct: number;
  openInterestUsd: number;
  volume24hUsd: number;
  spreadBps: number;
  quorumHealthy: boolean;
  defaultIvPct: number;
  venues: VenueQuote[];
  fetchedAt: number;
}

const DEFAULT_IV: Record<TrackedAsset, number> = {
  SOL: 78,
  BTC: 55,
  ETH: 68,
  JUP: 95,
};

const OKX_SWAP_IDS: Record<TrackedAsset, string> = {
  SOL: "SOL-USDT-SWAP",
  BTC: "BTC-USDT-SWAP",
  ETH: "ETH-USDT-SWAP",
  JUP: "JUP-USDT-SWAP",
};

const COINGECKO_IDS: Record<TrackedAsset, string> = {
  SOL: "solana",
  BTC: "bitcoin",
  ETH: "ethereum",
  JUP: "jupiter-exchange-solana",
};

// Live snapshot fallback only used if all 3 external CORS endpoints fail simultaneously
const SNAPSHOT_FALLBACK: Record<TrackedAsset, { price: number; change24h: number; funding8hPct: number; oiUsd: number; volUsd: number }> = {
  SOL: { price: 62.75, change24h: 5.5, funding8hPct: 0.008, oiUsd: 185_000_000, volUsd: 420_000_000 },
  BTC: { price: 48165, change24h: 7.87, funding8hPct: 0.01, oiUsd: 1_920_000_000, volUsd: 4_850_000_000 },
  ETH: { price: 1504.28, change24h: 6.86, funding8hPct: 0.009, oiUsd: 980_000_000, volUsd: 2_310_000_000 },
  JUP: { price: 0.2132, change24h: 9.45, funding8hPct: 0.012, oiUsd: 24_000_000, volUsd: 48_000_000 },
};

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

async function fetchHyperliquid(): Promise<Partial<Record<TrackedAsset, VenueQuote & { change24hPct?: number }>>> {
  const out: Partial<Record<TrackedAsset, VenueQuote & { change24hPct?: number }>> = {};
  try {
    const res = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
      signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) return out;
    const data = await res.json();
    const universe = data?.[0]?.universe as Array<{ name: string }> | undefined;
    const ctxs = data?.[1] as Array<Record<string, string>> | undefined;
    if (!universe || !ctxs) return out;
    const now = Date.now();
    for (let i = 0; i < universe.length; i++) {
      const name = universe[i]?.name as TrackedAsset;
      if (!(name in DEFAULT_IV)) continue;
      const c = ctxs[i];
      if (!c) continue;
      const mark = Number(c.markPx || c.midPx || c.oraclePx);
      const prev = Number(c.prevDayPx || mark);
      const funding1h = Number(c.funding || 0);
      const oi = Number(c.openInterest || 0) * mark;
      const vol = Number(c.dayNtlVlm || 0);
      if (Number.isFinite(mark) && mark > 0) {
        out[name] = {
          venue: "Hyperliquid Perp",
          price: mark,
          fundingRate8hPct: funding1h * 8 * 100,
          openInterestUsd: oi,
          volume24hUsd: vol,
          change24hPct: prev > 0 ? ((mark - prev) / prev) * 100 : 0,
          updatedAt: now,
        };
      }
    }
  } catch {
    // Graceful fallback handled by aggregator
  }
  return out;
}

async function fetchOkxPerps(): Promise<Partial<Record<TrackedAsset, VenueQuote>>> {
  const out: Partial<Record<TrackedAsset, VenueQuote>> = {};
  const assets: TrackedAsset[] = ["SOL", "BTC", "ETH", "JUP"];
  await Promise.all(
    assets.map(async (asset) => {
      try {
        const instId = OKX_SWAP_IDS[asset];
        const [tickRes, fundRes] = await Promise.all([
          fetch(`https://www.okx.com/api/v5/market/ticker?instId=${instId}`, { signal: AbortSignal.timeout(6000) }),
          fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${instId}`, { signal: AbortSignal.timeout(6000) }),
        ]);
        const tickJson = tickRes.ok ? await tickRes.json() : null;
        const fundJson = fundRes.ok ? await fundRes.json() : null;
        const t = tickJson?.data?.[0];
        const f = fundJson?.data?.[0];
        const last = Number(t?.last);
        if (Number.isFinite(last) && last > 0) {
          out[asset] = {
            venue: "OKX Perp Swap",
            price: last,
            fundingRate8hPct: f?.fundingRate ? Number(f.fundingRate) * 100 : undefined,
            updatedAt: Date.now(),
          };
        }
      } catch {
        // Ignore single-venue error
      }
    }),
  );
  return out;
}

async function fetchCoinGeckoSpot(): Promise<Partial<Record<TrackedAsset, VenueQuote & { change24hPct?: number }>>> {
  const out: Partial<Record<TrackedAsset, VenueQuote & { change24hPct?: number }>> = {};
  try {
    const ids = Object.values(COINGECKO_IDS).join(",");
    const res = await fetch(
      `https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true`,
      { signal: AbortSignal.timeout(6500) },
    );
    if (!res.ok) return out;
    const json = await res.json();
    const now = Date.now();
    (Object.keys(COINGECKO_IDS) as TrackedAsset[]).forEach((asset) => {
      const entry = json?.[COINGECKO_IDS[asset]];
      if (entry?.usd && Number.isFinite(Number(entry.usd))) {
        out[asset] = {
          venue: "CoinGecko Spot",
          price: Number(entry.usd),
          change24hPct: Number(entry.usd_24h_change ?? 0),
          updatedAt: now,
        };
      }
    });
  } catch {
    // Graceful fallback
  }
  return out;
}

export async function fetchAllPerpFeeds(): Promise<Record<TrackedAsset, PerpAssetFeed>> {
  const [hl, okx, cg] = await Promise.all([fetchHyperliquid(), fetchOkxPerps(), fetchCoinGeckoSpot()]);
  const now = Date.now();
  const result = {} as Record<TrackedAsset, PerpAssetFeed>;

  (["SOL", "BTC", "ETH", "JUP"] as TrackedAsset[]).forEach((asset) => {
    const venues: VenueQuote[] = [];
    if (hl[asset]) venues.push(hl[asset]!);
    if (okx[asset]) venues.push(okx[asset]!);
    if (cg[asset]) venues.push(cg[asset]!);

    const fb = SNAPSHOT_FALLBACK[asset];
    const prices = venues.map((v) => v.price);
    const med = prices.length > 0 ? median(prices) : fb.price;
    const spreadBps =
      prices.length >= 2 && med > 0
        ? ((Math.max(...prices) - Math.min(...prices)) / med) * 10_000
        : 0;

    const fundingCandidates = venues
      .map((v) => v.fundingRate8hPct)
      .filter((x): x is number => typeof x === "number" && Number.isFinite(x));
    const funding8hPct = fundingCandidates.length > 0 ? median(fundingCandidates) : fb.funding8hPct;
    const fundingAprPct = funding8hPct * 3 * 365;

    const change24hPct =
      hl[asset]?.change24hPct ?? cg[asset]?.change24hPct ?? fb.change24h;

    result[asset] = {
      asset,
      medianPrice: med,
      change24hPct,
      fundingRate8hPct: funding8hPct,
      fundingAprPct,
      openInterestUsd: hl[asset]?.openInterestUsd ?? fb.oiUsd,
      volume24hUsd: hl[asset]?.volume24hUsd ?? fb.volUsd,
      spreadBps,
      quorumHealthy: venues.length >= 1 && spreadBps < 50,
      defaultIvPct: DEFAULT_IV[asset],
      venues:
        venues.length > 0
          ? venues
          : [{ venue: "Cached Reference", price: fb.price, fundingRate8hPct: fb.funding8hPct, updatedAt: now }],
      fetchedAt: now,
    };
  });

  return result;
}
