const fs = require("fs");
const path = require("path");
const {
  Connection,
  Keypair,
  PublicKey,
  Transaction,
  ComputeBudgetProgram,
  LAMPORTS_PER_SOL,
} = require("@solana/web3.js");
const { AnchorProvider, Wallet, BN } = require("@anchor-lang/core");
const { getAssociatedTokenAddressSync } = require("@solana/spl-token");
const { PmAmmClient } = require("@pm-amm/sdk");

const RPC = process.env.RPC_URL || "https://api.devnet.solana.com";
const PROGRAM_ID = new PublicKey("GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y");
const USDC_MINT = new PublicKey("3WQ8hCqTNwjrh8WzE2XyoZoUrd1miPcwWfMkmFPUMEWZ");
const ROOT_DIR = path.resolve(__dirname, "..");
const WALLET_FILE = path.join(ROOT_DIR, ".keys", "devnet-builder.json");
const DEPLOY_FILE = path.join(ROOT_DIR, "src", "config", "devnet-deployments.json");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function sendAndConfirmHttp(conn, kp, ixs) {
  const tx = new Transaction();
  tx.add(ComputeBudgetProgram.setComputeUnitLimit({ units: 400_000 }));
  for (const ix of ixs) tx.add(ix);
  const { blockhash } = await conn.getLatestBlockhash("confirmed");
  tx.recentBlockhash = blockhash;
  tx.feePayer = kp.publicKey;
  tx.sign(kp);

  const sig = await conn.sendRawTransaction(tx.serialize(), {
    skipPreflight: false,
    preflightCommitment: "confirmed",
  });

  for (let i = 0; i < 30; i++) {
    await sleep(1500);
    const st = await conn.getSignatureStatuses([sig], { searchTransactionHistory: true });
    const info = st && st.value && st.value[0];
    if (info) {
      if (info.err) throw new Error(`Tx ${sig} failed on-chain: ${JSON.stringify(info.err)}`);
      if (info.confirmationStatus === "confirmed" || info.confirmationStatus === "finalized") {
        return { sig, slot: info.slot, confirmationStatus: info.confirmationStatus };
      }
    }
  }
  throw new Error(`Timeout waiting HTTP confirmation for ${sig}`);
}

async function main() {
  const arr = JSON.parse(fs.readFileSync(WALLET_FILE, "utf8"));
  const kp = Keypair.fromSecretKey(Uint8Array.from(arr));
  const conn = new Connection(RPC, "confirmed");
  const provider = new AnchorProvider(conn, new Wallet(kp), { commitment: "confirmed" });
  const client = PmAmmClient.fromProvider(provider, PROGRAM_ID, USDC_MINT);

  const vaultId = Math.floor(Math.random() * 2 ** 42) + 100000;
  const vaultPda = client.vaultPda(vaultId);
  const name = "JUP-PERP > $0.25 Crowd Vault";

  console.log("Creating Commitment Vault:", { vaultId, vaultPda: vaultPda.toBase58(), name });
  const ixInit = await client.ix.initializeVault({
    authority: kp.publicKey,
    vaultId,
    name,
    commitDurationSecs: 6 * 86400,
    marketDurationSecs: 10 * 86400,
    minTotal: new BN(50_000_000),
  });
  const initRes = await sendAndConfirmHttp(conn, kp, [ixInit]);
  console.log("VAULT CREATED:", initRes);

  const ixYes = await client.ix.vaultCommit({
    signer: kp.publicKey,
    vault: vaultPda,
    side: "yes",
    amount: new BN(25_000_000),
  });
  const yesRes = await sendAndConfirmHttp(conn, kp, [ixYes]);
  console.log("VAULT COMMIT YES (25 mUSDC):", yesRes);

  const ixNo = await client.ix.vaultCommit({
    signer: kp.publicKey,
    vault: vaultPda,
    side: "no",
    amount: new BN(15_000_000),
  });
  const noRes = await sendAndConfirmHttp(conn, kp, [ixNo]);
  console.log("VAULT COMMIT NO (15 mUSDC):", noRes);

  const solAfter = (await conn.getBalance(kp.publicKey)) / LAMPORTS_PER_SOL;
  let usdcAfter = 0;
  try {
    const b = await conn.getTokenAccountBalance(getAssociatedTokenAddressSync(USDC_MINT, kp.publicKey));
    usdcAfter = Number(b.value.uiAmount || 0);
  } catch {}

  const manifest = JSON.parse(fs.readFileSync(DEPLOY_FILE, "utf8"));
  manifest.commitmentVault = {
    name,
    asset: "JUP",
    strike: 0.25,
    vaultId: String(vaultId),
    vaultPda: vaultPda.toBase58(),
    minTotalUsdc: 50,
    createSig: initRes.sig,
    createSlot: initRes.slot,
    commitYesSig: yesRes.sig,
    commitYesSlot: yesRes.slot,
    commitNoSig: noRes.sig,
    commitNoSlot: noRes.slot,
  };

  manifest.seededSwaps = [
    ...(Array.isArray(manifest.seededSwaps) ? manifest.seededSwaps : []),
    {
      kind: "createVault",
      marketName: name,
      marketPda: vaultPda.toBase58(),
      direction: "Init Crowd Vault (50 mUSDC min)",
      amountUsdc: 0,
      sig: initRes.sig,
      slot: initRes.slot,
      confirmationStatus: initRes.confirmationStatus,
    },
    {
      kind: "vaultCommit",
      marketName: name,
      marketPda: vaultPda.toBase58(),
      direction: "vaultCommit YES",
      amountUsdc: 25,
      sig: yesRes.sig,
      slot: yesRes.slot,
      confirmationStatus: yesRes.confirmationStatus,
    },
    {
      kind: "vaultCommit",
      marketName: name,
      marketPda: vaultPda.toBase58(),
      direction: "vaultCommit NO",
      amountUsdc: 15,
      sig: noRes.sig,
      slot: noRes.slot,
      confirmationStatus: noRes.confirmationStatus,
    },
  ];
  manifest.builderFinalBalances = { sol: Number(solAfter.toFixed(4)), usdc: Number(usdcAfter.toFixed(2)) };
  fs.writeFileSync(DEPLOY_FILE, JSON.stringify(manifest, null, 2), "utf8");
  console.log(`SUCCESS! Vault + 2 commits saved. Total verified txs: ${manifest.seededSwaps.length} | Balance: ${solAfter.toFixed(4)} SOL | ${usdcAfter.toFixed(2)} mUSDC`);
  process.exit(0);
}

main().catch((e) => {
  console.error("VAULT_SEED_ERR:", e);
  process.exit(1);
});
