/**
 * DeltaPulse Multi-Venue Perp Oracle Resolver for Solana pm-AMM
 *
 * Solves pm-AMM's open hackathon challenge ("Resolution is manual; there is no oracle"):
 *  1. Fetches real-time perpetual/spot prices & funding rates across 3 independent venues
 *     (Hyperliquid Perps, OKX Perpetual Swaps, CoinGecko Spot).
 *  2. Enforces quorum (>= 2 live venues) and dispersion circuit breaker (< 50 bps spread).
 *  3. Evaluates every deployed DeltaPulse binary barrier / funding market against its strike.
 *  4. In `--execute` mode, submits deterministic `client.send.resolveMarket(market, outcome)`
 *     on Solana Devnet once `blockTime >= market.endTs`.
 */
const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { PmAmmClient } = require("@pm-amm/sdk");

const ROOT_DIR = path.resolve(__dirname, "..");
const MANIFEST_PATH = path.join(ROOT_DIR, "src", "config", "devnet-deployments.json");
const KEY_PATH = path.join(ROOT_DIR, ".keys", "devnet-builder.json");

const DISPERSION_LIMIT_BPS = 50;

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 === 0 ? (s[m - 1] + s[m]) / 2 : s[m];
}

async function fetchMultiVenueSnapshot(asset) {
  const venues = [];

  // 1. Hyperliquid Perp
  try {
    const res = await fetch("https://api.hyperliquid.xyz/info", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ type: "metaAndAssetCtxs" }),
    });
    if (res.ok) {
      const [meta, ctxs] = await res.json();
      const idx = meta.universe.findIndex((u) => u.name === asset);
      if (idx >= 0 && ctxs[idx]) {
        venues.push({
          venue: "Hyperliquid",
          price: Number(ctxs[idx].markPx || ctxs[idx].oraclePx),
          funding8hPct: Number(ctxs[idx].funding || 0) * 8 * 100,
        });
      }
    }
  } catch (e) {
    console.warn(`  [warn] Hyperliquid ${asset} fetch failed: ${e.message}`);
  }

  // 2. OKX Perpetual Swap
  try {
    const inst = `${asset}-USDT-SWAP`;
    const [tRes, fRes] = await Promise.all([
      fetch(`https://www.okx.com/api/v5/market/ticker?instId=${inst}`),
      fetch(`https://www.okx.com/api/v5/public/funding-rate?instId=${inst}`),
    ]);
    const tJson = tRes.ok ? await tRes.json() : null;
    const fJson = fRes.ok ? await fRes.json() : null;
    const px = Number(tJson?.data?.[0]?.last);
    if (Number.isFinite(px) && px > 0) {
      venues.push({
        venue: "OKX-SWAP",
        price: px,
        funding8hPct: fJson?.data?.[0]?.fundingRate ? Number(fJson.data[0].fundingRate) * 100 : null,
      });
    }
  } catch (e) {
    console.warn(`  [warn] OKX ${asset} fetch failed: ${e.message}`);
  }

  // 3. CoinGecko Spot
  const cgMap = { SOL: "solana", BTC: "bitcoin", ETH: "ethereum", JUP: "jupiter-exchange-solana" };
  try {
    const id = cgMap[asset];
    const res = await fetch(`https://api.coingecko.com/api/v3/simple/price?ids=${id}&vs_currencies=usd`);
    if (res.ok) {
      const json = await res.json();
      const px = Number(json?.[id]?.usd);
      if (Number.isFinite(px) && px > 0) {
        venues.push({ venue: "CoinGecko", price: px, funding8hPct: null });
      }
    }
  } catch (e) {
    console.warn(`  [warn] CoinGecko ${asset} fetch failed: ${e.message}`);
  }

  const prices = venues.map((v) => v.price);
  const medPrice = prices.length ? median(prices) : null;
  const spreadBps =
    prices.length >= 2 && medPrice ? ((Math.max(...prices) - Math.min(...prices)) / medPrice) * 10_000 : 9999;

  const fundingVals = venues.map((v) => v.funding8hPct).filter((x) => typeof x === "number");
  const medFunding8hPct = fundingVals.length ? median(fundingVals) : null;

  return {
    asset,
    venues,
    quorumCount: venues.length,
    medianPrice: medPrice,
    medianFunding8hPct: medFunding8hPct,
    spreadBps: Number(spreadBps.toFixed(2)),
    quorumPass: venues.length >= 2 && spreadBps < DISPERSION_LIMIT_BPS,
    timestampUtc: new Date().toISOString(),
  };
}

async function main() {
  const execute = process.argv.includes("--execute");
  if (!fs.existsSync(MANIFEST_PATH)) {
    throw new Error(`Deployment manifest not found at ${MANIFEST_PATH}. Run seed_devnet_markets.cjs first.`);
  }
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, "utf8"));
  const conn = new Connection(manifest.rpcUrl, "confirmed");
  const programId = new PublicKey(manifest.programId);
  const usdcMint = new PublicKey(manifest.collateralMint);

  let client;
  if (execute) {
    if (!fs.existsSync(KEY_PATH)) throw new Error("Builder keypair required for --execute");
    const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(KEY_PATH, "utf8"))));
    const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
    client = PmAmmClient.fromProvider(provider, programId, usdcMint);
  } else {
    client = PmAmmClient.readOnly(conn, programId, usdcMint);
  }

  const assets = [...new Set(manifest.binaryMarkets.map((m) => m.asset))];
  const oracleCache = {};
  for (const asset of assets) {
    oracleCache[asset] = await fetchMultiVenueSnapshot(asset);
  }

  const nowSecs = Math.floor(Date.now() / 1000);
  const report = [];

  for (const spec of manifest.binaryMarkets) {
    const mPda = new PublicKey(spec.marketPda);
    const onchain = await client.fetchMarket(mPda);
    const snap = oracleCache[spec.asset];
    const endTs = onchain ? onchain.endTs.toNumber() : 0;
    const isExpired = nowSecs >= endTs;
    const metricVal = spec.kind === "perp_funding" ? snap.medianFunding8hPct : snap.medianPrice;
    const proposedOutcome = metricVal !== null && metricVal > spec.strike ? "yes" : "no";

    let action = "MONITORING_ACTIVE";
    let txSig = null;

    if (!onchain) {
      action = "ACCOUNT_MISSING";
    } else if (onchain.resolved) {
      action = "ALREADY_RESOLVED";
    } else if (!snap.quorumPass) {
      action = "CIRCUIT_BREAKER_HALT";
    } else if (!isExpired) {
      action = `ACTIVE_PENDING_EXPIRY (${Math.round((endTs - nowSecs) / 3600)}h left)`;
    } else if (execute) {
      txSig = await client.send.resolveMarket(mPda, proposedOutcome);
      action = `RESOLVED_ONCHAIN_${proposedOutcome.toUpperCase()}`;
    } else {
      action = `DRY_RUN_READY_${proposedOutcome.toUpperCase()}`;
    }

    report.push({
      marketId: spec.marketId,
      name: spec.name,
      marketPda: spec.marketPda,
      kind: spec.kind,
      strike: spec.strike,
      oracleMetricValue: metricVal,
      oracleSpreadBps: snap.spreadBps,
      quorumCount: snap.quorumCount,
      quorumPass: snap.quorumPass,
      proposedOutcome,
      action,
      txSig,
    });
  }

  console.log(JSON.stringify({ mode: execute ? "EXECUTE" : "DRY_RUN", checkedAt: new Date().toISOString(), report }, null, 2));
}

main().catch((err) => {
  console.error("RESOLVER ERROR:", err);
  process.exit(1);
});
