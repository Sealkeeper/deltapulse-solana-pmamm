const fs = require("fs");
const path = require("path");
const { Connection, Keypair, PublicKey, LAMPORTS_PER_SOL } = require("@solana/web3.js");
const { AnchorProvider, Wallet } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");
const { i80f48ToNumber, priceFromReserves, estimateSwapOutput } = require("@pm-amm/sdk/math");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const FAUCET_URL = "https://pm-amm-devnet.vercel.app/api/faucet";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");

const ROOT_DIR = path.resolve(__dirname, "..");
const KEY_DIR = path.join(ROOT_DIR, ".keys");
const WALLET_FILE = path.join(KEY_DIR, "devnet-builder.json");
const OUT_FILE = path.join(ROOT_DIR, "src", "config", "devnet-deployments.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function loadOrCreateBuilder() {
  fs.mkdirSync(KEY_DIR, { recursive: true });
  if (fs.existsSync(WALLET_FILE)) {
    const arr = JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"));
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  }
  const kp = Keypair.generate();
  fs.writeFileSync(WALLET_FILE, JSON.stringify(Array.from(kp.secretKey)), "utf8");
  console.log("Created new Devnet builder keypair at .keys/devnet-builder.json");
  return kp;
}

async function getUsdcBalance(conn, owner) {
  const ata = getAssociatedTokenAddressSync(USDC_MINT, owner);
  try {
    const b = await conn.getTokenAccountBalance(ata);
    return Number(b.value.uiAmount || 0);
  } catch {
    return 0;
  }
}

async function fundBuilder(conn, owner) {
  let sol = (await conn.getBalance(owner)) / LAMPORTS_PER_SOL;
  let usdc = await getUsdcBalance(conn, owner);
  console.log(`Initial balance: ${sol.toFixed(4)} SOL | ${usdc.toFixed(2)} mUSDC`);

  if (usdc < 500 || sol < 0.15) {
    console.log("Claiming Devnet mUSDC + SOL from pm-AMM hackathon faucet...");
    const res = await fetch(FAUCET_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ wallet: owner.toBase58() }),
    });
    const body = await res.json();
    console.log("Faucet response:", res.status, JSON.stringify(body));
    if (res.ok && body.signature) {
      await conn.confirmTransaction(body.signature, "confirmed");
      await sleep(1500);
    }
  }

  sol = (await conn.getBalance(owner)) / LAMPORTS_PER_SOL;
  if (sol < 0.35) {
    console.log(`SOL is ${sol.toFixed(4)}; attempting 1 polite Devnet SOL airdrop (1 SOL)...`);
    try {
      const sig = await conn.requestAirdrop(owner, 1 * LAMPORTS_PER_SOL);
      await conn.confirmTransaction(sig, "confirmed");
      await sleep(1500);
    } catch (e) {
      console.log("Public airdrop unavailable (expected if rate-limited):", e.message.split("\n")[0]);
    }
  }

  sol = (await conn.getBalance(owner)) / LAMPORTS_PER_SOL;
  usdc = await getUsdcBalance(conn, owner);
  console.log(`Funded balance: ${sol.toFixed(4)} SOL | ${usdc.toFixed(2)} mUSDC`);
  return { sol, usdc };
}

function readMarketPrice(m) {
  const now = Math.floor(Date.now() / 1000);
  const endTs = m.endTs.toNumber();
  const lZero = i80f48ToNumber(m.lZero);
  const lEff = lZero * Math.sqrt(Math.max(endTs - now, 1));
  const x = i80f48ToNumber(m.reserveYes);
  const y = i80f48ToNumber(m.reserveNo);
  return { x, y, lEff, lZero, endTs, price: priceFromReserves(x, y, lEff) };
}

async function execSafeSwap(client, marketPubkey, direction, amountMicro) {
  const m = await client.fetchMarket(marketPubkey);
  const st = readMarketPrice(m);
  const side = direction === "usdcToYes" ? "yes" : "no";
  const { output } = estimateSwapOutput(st.x, st.y, st.lEff, amountMicro * 0.98, side);
  const minOut = Math.max(1, Math.floor(output * 0.97));
  const sig = await client.send.swap(marketPubkey, direction, amountMicro, minOut);
  await sleep(1200);
  const after = readMarketPrice(await client.fetchMarket(marketPubkey));
  return { sig, priceBefore: st.price, priceAfter: after.price };
}

async function main() {
  const conn = new Connection(RPC, "confirmed");
  const kp = loadOrCreateBuilder();
  console.log("Builder Pubkey:", kp.publicKey.toBase58());

  const { sol, usdc } = await fundBuilder(conn, kp.publicKey);
  if (sol < 0.08 || usdc < 150) {
    throw new Error(`Insufficient Devnet balance (${sol} SOL, ${usdc} mUSDC)`);
  }

  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  const DURATION_10D = 10 * 86400; // Expires Dec 17, 2026 — live throughout Dec 8-15 judging
  const manifest = {
    network: "devnet",
    rpcUrl: RPC,
    programId: PROGRAM_ID.toBase58(),
    collateralMint: USDC_MINT.toBase58(),
    builderPubkey: kp.publicKey.toBase58(),
    deployedAtIso: new Date().toISOString(),
    expiresAtIso: new Date(Date.now() + DURATION_10D * 1000).toISOString(),
    binaryMarkets: [],
    groupMarket: null,
    commitmentVault: null,
    seededSwaps: [],
  };

  // 1. Binary Perp-Barrier & Funding Derivative Markets
  const binarySpecs = [
    {
      name: "SOL-PERP > $66.00 by Dec 17",
      asset: "SOL",
      kind: "perp_barrier",
      strike: 66.0,
      comparator: ">",
      initialPriceBps: 4200,
      depositUsdc: 120,
      swapDir: "usdcToYes",
      swapMicro: 14_000_000,
    },
    {
      name: "BTC-PERP > $50,000 by Dec 17",
      asset: "BTC",
      kind: "perp_barrier",
      strike: 50000,
      comparator: ">",
      initialPriceBps: 4600,
      depositUsdc: 120,
      swapDir: "usdcToNo",
      swapMicro: 12_000_000,
    },
    {
      name: "SOL-PERP 8h Funding > 0% Dec 17",
      asset: "SOL",
      kind: "perp_funding",
      strike: 0.0,
      comparator: ">",
      initialPriceBps: 5500,
      depositUsdc: 90,
      swapDir: "usdcToYes",
      swapMicro: 10_000_000,
    },
  ];

  // Add ETH market if we have comfortable SOL (>0.35 SOL)
  if (sol >= 0.35) {
    binarySpecs.push({
      name: "ETH-PERP > $1,600 by Dec 17",
      asset: "ETH",
      kind: "perp_barrier",
      strike: 1600,
      comparator: ">",
      initialPriceBps: 4100,
      depositUsdc: 90,
      swapDir: "usdcToYes",
      swapMicro: 10_000_000,
    });
  }

  for (const spec of binarySpecs) {
    const curSol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
    console.log(`\nCreating binary market: ${spec.name} (SOL left: ${curSol.toFixed(4)})`);
    if (curSol < 0.045) {
      console.log("Stopping binary market creation to preserve SOL for group/swaps.");
      break;
    }
    const created = await client.send.createMarket({
      name: spec.name,
      durationSecs: DURATION_10D,
      initialPriceBps: spec.initialPriceBps,
      depositUsdc: spec.depositUsdc,
    });
    console.log("  Created:", created);
    await sleep(1500);
    const swapRes = await execSafeSwap(
      client,
      new PublicKey(created.marketPda),
      spec.swapDir,
      spec.swapMicro,
    );
    console.log(
      `  Seeded swap (${spec.swapDir} ${spec.swapMicro / 1e6} mUSDC): ${(swapRes.priceBefore * 100).toFixed(2)}% -> ${(swapRes.priceAfter * 100).toFixed(2)}% | tx ${swapRes.sig}`,
    );
    manifest.binaryMarkets.push({
      ...spec,
      marketId: created.marketId,
      marketPda: created.marketPda,
      createSig: created.signature,
      seedSwapSig: swapRes.sig,
      seededPrice: swapRes.priceAfter,
    });
    manifest.seededSwaps.push({
      marketName: spec.name,
      marketPda: created.marketPda,
      direction: spec.swapDir,
      amountUsdc: spec.swapMicro / 1e6,
      sig: swapRes.sig,
    });
  }

  // 2. Multi-Outcome Group Market (SOL Perp Range Band)
  const solBeforeGroup = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  console.log(`\nSOL before GroupMarket: ${solBeforeGroup.toFixed(4)}`);
  if (solBeforeGroup >= 0.14) {
    const legNames =
      solBeforeGroup >= 0.24
        ? ["SOL < $58", "SOL $58 - $64", "SOL $64 - $70", "SOL > $70"]
        : ["SOL < $60", "SOL $60 - $68", "SOL > $68"];
    console.log(`Creating ${legNames.length}-leg GroupMarket: SOL-PERP Dec 17 Price Band...`);
    const grp = await client.flows.createGroup(
      {
        name: "SOL-PERP Dec 17 Price Band",
        legNames,
        durationSecs: DURATION_10D,
        budgetPerLegUsdc: 40,
      },
      (label, step) => console.log(`  [group step ${step}] ${label}`),
    );
    console.log("  Created GroupMarket:", grp);
    await sleep(2000);

    // Fetch group account to get exact leg PDAs and seed controlled realistic dislocation (sum p_i > 1.05)
    const grpAcc = await client.fetchGroup(new PublicKey(grp.groupPda));
    const legEntries = [];
    for (let i = 0; i < grp.legMarketIds.length; i++) {
      const legPda = client.marketPda(grp.legMarketIds[i]);
      legEntries.push({
        legIndex: i,
        name: legNames[i],
        marketId: grp.legMarketIds[i],
        marketPda: legPda.toBase58(),
      });
    }

    // Buy YES on Leg 1 and Leg 2 to create live realistic >1.00 sum-of-probabilities dislocation for Coherence Arb Engine
    if (legEntries.length >= 2) {
      for (const idx of [0, 1]) {
        const leg = legEntries[idx];
        const amt = idx === 1 ? 18_000_000 : 12_000_000;
        const sw = await execSafeSwap(client, new PublicKey(leg.marketPda), "usdcToYes", amt);
        console.log(
          `  Seeded Group Leg ${idx} (${leg.name}): ${(sw.priceBefore * 100).toFixed(2)}% -> ${(sw.priceAfter * 100).toFixed(2)}% | tx ${sw.sig}`,
        );
        manifest.seededSwaps.push({
          marketName: `Group Leg ${idx}: ${leg.name}`,
          marketPda: leg.marketPda,
          direction: "usdcToYes",
          amountUsdc: amt / 1e6,
          sig: sw.sig,
        });
      }
    }

    manifest.groupMarket = {
      name: "SOL-PERP Dec 17 Price Band",
      asset: "SOL",
      groupId: grp.groupId,
      groupPda: grp.groupPda,
      legCount: legEntries.length,
      legs: legEntries,
      totalSeededBps: grpAcc ? grpAcc.totalSeededBps : 10000,
    };
  }

  // 3. Crowd Commitment Vault (if SOL permits)
  const solBeforeVault = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  console.log(`\nSOL before CommitmentVault: ${solBeforeVault.toFixed(4)}`);
  if (solBeforeVault >= 0.03) {
    console.log("Creating live Commitment Vault: JUP-PERP > $0.25 Crowd Vault...");
    const v = await client.send.createVault({
      name: "JUP-PERP > $0.25 Crowd Vault",
      commitDurationSecs: 8 * 86400,
      marketDurationSecs: DURATION_10D,
      minTotalUsdc: 50,
    });
    await sleep(1200);
    const sigYes = await client.send.vaultCommit(new PublicKey(v.vaultPda), "yes", 25);
    await sleep(1200);
    const sigNo = await client.send.vaultCommit(new PublicKey(v.vaultPda), "no", 15);
    console.log("  Created & seeded Vault:", v, sigYes, sigNo);
    manifest.commitmentVault = {
      name: "JUP-PERP > $0.25 Crowd Vault",
      asset: "JUP",
      strike: 0.25,
      vaultId: v.vaultId,
      vaultPda: v.vaultPda,
      createSig: v.signature,
      commitYesSig: sigYes,
      commitNoSig: sigNo,
    };
  }

  const finalSol = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  const finalUsdc = await getUsdcBalance(conn, kp.publicKey);
  manifest.builderFinalBalances = { sol: Number(finalSol.toFixed(4)), usdc: Number(finalUsdc.toFixed(2)) };

  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(manifest, null, 2), "utf8");
  console.log(`\nDONE! Saved live Devnet deployment manifest to ${OUT_FILE}`);
  console.log(`Final builder balances: ${finalSol.toFixed(4)} SOL | ${finalUsdc.toFixed(2)} mUSDC`);
}

main().catch((err) => {
  console.error("SEED FAILED:", err);
  process.exit(1);
});
