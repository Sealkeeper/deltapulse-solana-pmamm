import { useCallback, useEffect, useMemo, useState } from "react";
import { Connection, Keypair } from "@solana/web3.js";
import type { PmAmmClient } from "@pm-amm/sdk";
import {
  DEVNET,
  type Balances,
  createBurnerClient,
  exportBurner,
  fundBurner,
  getBalances,
  importBurner,
  loadOrCreateBurner,
  resetBurner,
} from "./burner";

export type BurnerStatus = "loading" | "funding" | "ready" | "faucet_cooldown";

export function useBurnerWallet(opts: { storageKey?: string; rpc?: string } = {}) {
  const { storageKey, rpc = DEVNET.rpc } = opts;
  const connection = useMemo(() => new Connection(rpc, "confirmed"), [rpc]);
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  const [balances, setBalances] = useState<Balances>({ sol: 0, usdc: 0 });
  const [status, setStatus] = useState<BurnerStatus>("loading");
  const [faucetNote, setFaucetNote] = useState<string | null>(null);

  useEffect(() => {
    setKeypair(loadOrCreateBurner(storageKey));
  }, [storageKey]);

  const client: PmAmmClient | null = useMemo(
    () => (keypair ? createBurnerClient(connection, keypair) : null),
    [connection, keypair],
  );

  useEffect(() => {
    if (!keypair) return;
    let cancelled = false;
    setStatus("loading");
    getBalances(connection, keypair.publicKey)
      .then((bal) => {
        if (cancelled) return;
        setBalances(bal);
        const canTradeOnChain = bal.sol >= 0.002 && bal.usdc >= 1;
        if (canTradeOnChain) {
          setFaucetNote(null);
          setStatus("ready");
        } else {
          setFaucetNote("Click Fund Devnet to request test SOL + mUSDC, or run curve-exact dry-run");
          setStatus("faucet_cooldown");
        }
      })
      .catch(() => {
        if (!cancelled) setStatus("faucet_cooldown");
      });
    return () => {
      cancelled = true;
    };
  }, [connection, keypair]);

  const refresh = useCallback(async () => {
    if (!keypair) return;
    const bal = await getBalances(connection, keypair.publicKey);
    setBalances(bal);
    if (bal.sol >= 0.002 && bal.usdc >= 1) {
      setStatus("ready");
      setFaucetNote(null);
    }
  }, [connection, keypair]);

  const retryFaucet = useCallback(async () => {
    if (!keypair) return;
    setStatus("funding");
    const fund = await fundBurner(connection, keypair.publicKey);
    const bal = await getBalances(connection, keypair.publicKey);
    setBalances(bal);
    if (bal.sol >= 0.002 && bal.usdc >= 1) {
      setFaucetNote(fund.funded ? `Funded +${fund.usdc} mUSDC & +${fund.sol} SOL` : null);
      setStatus("ready");
    } else {
      setFaucetNote(fund.funded ? null : fund.reason);
      setStatus("faucet_cooldown");
    }
  }, [connection, keypair]);

  return {
    publicKey: keypair?.publicKey ?? null,
    client,
    connection,
    balances,
    status,
    faucetNote,
    canExecuteOnChain: balances.sol >= 0.002 && balances.usdc >= 1,
    refresh,
    retryFaucet,
    exportKey: () => exportBurner(storageKey),
    importKey: (secret: string) => setKeypair(importBurner(secret, storageKey)),
    reset: () => {
      resetBurner(storageKey);
      setKeypair(loadOrCreateBurner(storageKey));
    },
  };
}
