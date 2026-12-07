const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber, priceFromReserves, estimateSwapOutput } = require("@pm-amm/sdk/math");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const ROOT_DIR = path.resolve(__dirname, "..");
const WALLET_FILE = path.join(ROOT_DIR, ".keys", "devnet-builder.json");
const DEPLOY_FILE = path.join(ROOT_DIR, "src", "config", "devnet-deployments.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function readMarketPrice(m, blockTime) {
  const now = blockTime || Math.floor(Date.now() / 1000);
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const x = i80f48ToNumber(m.reserveYes);
  const y = i80f48ToNumber(m.reserveNo);
  return { x, y, lEff, lZero, endTs, price: priceFromReserves(x, y, lEff) };
}

async function execSafeSwap(conn, client, marketPubkey, direction, amountMicro) {
  const blockTime = await conn.getBlockTime(await conn.getSlot());
  const m = await client.fetchMarket(marketPubkey);
  const st = readMarketPrice(m, blockTime);
  const side = direction === "usdcToYes" ? "yes" : "no";
  const { output } = estimateSwapOutput(st.x, st.y, st.lEff, amountMicro * 0.98, side);
  // On-chain dynamic L / integer math can deliver ~91% of simplified client search estimate; keep 15% slippage guard
  const minOut = Math.max(1, Math.floor(output * 0.85));
  const sig = await client.send.swap(marketPubkey, direction, amountMicro, minOut);
  await sleep(1500);
  const after = readMarketPrice(await client.fetchMarket(marketPubkey), blockTime);
  return { sig, priceBefore: st.price, priceAfter: after.price };
}

async function main() {
  const arr = JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"));
  const kp = Keypair.fromSecretKey(Uint8Array.from(arr));
  const conn = new Connection(RPC, "confirmed");
  const sol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  let usdc = 0;
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey));
    usdc = Number(b.value.uiAmount || 0);
  } catch {}
  console.log(`Builder ${kp.publicKey.toBase58()} | Balance: ${sol.toFixed(4)} SOL | ${usdc.toFixed(2)} mUSDC`);

  if (sol < 0.05 || usdc < 50) {
    throw new Error(`Insufficient balance: ${sol} SOL, ${usdc} mUSDC`);
  }

  const manifest = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  const txRecords = Array.isArray(manifest.seededSwaps) ? [...manifest.seededSwaps] : [];
  const targets = [
    { market: manifest.binaryMarkets[0], direction: "usdcToYes", amountMicro: 15_000_000 },
    { market: manifest.binaryMarkets[1], direction: "usdcToNo", amountMicro: 15_000_000 },
    { market: manifest.binaryMarkets[2], direction: "usdcToYes", amountMicro: 12_000_000 },
  ];

  for (const t of targets) {
    if (!t.market) continue;
    try {
      const sw = await execSafeSwap(conn, client, new PublicKey(t.market.marketPda), t.direction, t.amountMicro);
      console.log(`SWAP OK [${t.market.name}] ${t.direction} ${t.amountMicro / 1e6} mUSDC: ${(sw.priceBefore * 100).toFixed(2)}% -> ${(sw.priceAfter * 100).toFixed(2)}% | tx ${sw.sig}`);
      txRecords.push({
        kind: "swap",
        marketName: t.market.name,
        marketPda: t.market.marketPda,
        direction: t.direction,
        amountUsdc: t.amountMicro / 1e6,
        priceBefore: Number(sw.priceBefore.toFixed(4)),
        priceAfter: Number(sw.priceAfter.toFixed(4)),
        sig: sw.sig,
        executedAtIso: new Date().toISOString(),
      });
    } catch (e) {
      console.error(`SWAP ERR [${t.market.name}]:`, e.message || e);
    }
  }

  // Also execute 1 live LP Deposit on market 0
  try {
    const m0 = manifest.binaryMarkets[0];
    const lpSig = await client.send.depositLiquidity(new PublicKey(m0.marketPda), 20);
    console.log(`LP DEPOSIT OK [${m0.name}] 20 mUSDC | tx ${lpSig}`);
    txRecords.push({
      kind: "depositLiquidity",
      marketName: m0.name,
      marketPda: m0.marketPda,
      direction: "LP +20 mUSDC",
      amountUsdc: 20,
      sig: lpSig,
      executedAtIso: new Date().toISOString(),
    });
  } catch (e) {
    console.error("LP DEPOSIT ERR:", e.message || e);
  }

  const solAfter = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  let usdcAfter = 0;
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey));
    usdcAfter = Number(b.value.uiAmount || 0);
  } catch {}

  manifest.seededSwaps = txRecords;
  manifest.faucetFundedSig = "84Y4HWPYXtnLHkfbP25dnx4oFGtcdSFdM9yTjKh2QNTZwxBo2MWGacoVjLE4cjCcMoWpFYAUaL3PzqLGzLZUnDd";
  manifest.lastVerifiedSwapAtIso = new Date().toISOString();
  manifest.builderFinalBalances = { sol: Number(solAfter.toFixed(4)), usdc: Number(usdcAfter.toFixed(2)) };

  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(manifest, null, 2), "utf8");
  console.log(`Updated ${DEPLOY_FILE} | Total recorded txs: ${txRecords.length} | Final: ${solAfter.toFixed(4)} SOL | ${usdcAfter.toFixed(2)} mUSDC`);
  process.exit(0);
}

main().catch((e) => {
  console.error("LIVE_SWAP_FAILED:", e);
  process.exit(1);
});
