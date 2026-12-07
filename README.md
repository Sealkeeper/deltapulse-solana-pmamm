# DeltaPulse — Perp-Hedged `pm-AMM` Terminal, Coherence Arb Engine & Oracle Resolver on Solana

[![CI & Pages](https://github.com/Sealkeeper/deltapulse-solana-pmamm/actions/workflows/ci-pages.yml/badge.svg)](https://github.com/Sealkeeper/deltapulse-solana-pmamm/actions/workflows/ci-pages.yml)

**Live App (Solana Devnet):** https://sealkeeper.github.io/deltapulse-solana-pmamm/  
**65s HD Pitch Demo Video:** https://sealkeeper.github.io/deltapulse-solana-pmamm/demo.html  
**94s Technical Code & CLI Walkthrough:** https://sealkeeper.github.io/deltapulse-solana-pmamm/tech-walkthrough.html  
**On-Chain `pm-AMM` Program (Devnet):** [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://explorer.solana.com/address/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet) ([Solscan](https://solscan.io/account/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet))  
**Built for:** Solana Foundation **Perps & Prediction Markets Hackathon** (Dec 2026) + **PREDICT Spark `pm-AMM` Track**

---

## Mathematical Invariants & Core Pricing Model

DeltaPulse strictly enforces Paradigm `pm-AMM` invariants and Black-Scholes funding-carry digital Greeks across every on-chain quote, delta-hedge ticket, and stress-test simulation (`src/lib/quant.ts`, verified by `10/10` Vitest tests):

1. **Dynamic Gaussian Liquidity (`pm-AMM`):**
   $$L_{\text{eff}}(t) = L_0\sqrt{T - t}, \qquad V(P, t) = L_{\text{eff}}(t)\,\phi\!\left(\Phi^{-1}(P)\right)$$
   Bounds expected daily LP Loss-Versus-Rebalancing ($\mathbb{E}[\mathrm{LVR}_t]$) to a constant rate near expiry, eliminating late-expiry static CPMM cliff bleed.
2. **Fee-Exact Curve Execution:**
   $$\Delta_{\text{net}} = \Delta_{\text{gross}} \cdot (1 - 0.02)$$
   Applies the exact 2% USDC-leg protocol fee (`1% DAO + 1% Market Creator`) before calling `@pm-amm/sdk/math.estimateSwapOutput`.
3. **Funding-Adjusted Digital Greeks & Perp Hedge Ratio:**
   $$P_{\text{fair}} = \Phi(d_2), \qquad \Delta_{\text{bin}} = \frac{\partial P_{\text{fair}}}{\partial S} = \frac{\phi(d_2)}{S\sigma\sqrt{\tau}}, \qquad H_{\text{perp}} = -Q \cdot \Delta_{\text{bin}}$$
   Neutralizes local spot variance across $\pm 5\% / \pm 15\% / \pm 30\%$ shocks and time-to-expiry decay, exporting deterministic JSON/CSV Judge Audit Reports.
4. **Multi-Outcome Coherence Equilibrium Band:**
   $$\left|\sum_{i=1}^{n} p_i - 1\right| \le 2.2\% \quad (2\%\text{ fee} + 20\text{ bps slippage buffer})$$
5. **Multi-Venue Oracle Quorum Circuit Breaker:**
   $$\text{Venues}_{\text{live}} \ge 2 \quad \land \quad \frac{\max(P_v) - \min(P_v)}{\mathrm{median}(P_v)} \times 10^4 < 50\text{ bps}$$

---

## Core Architecture

```mermaid
flowchart LR
  A[Solana Devnet RPC<br/>GV1F...N16y pm-AMM] -->|2-Call Batch PDA Sync + Live Slot| B[DeltaPulse Terminal<br/>React 19 + @pm-amm/sdk]
  C[Multi-Venue Perp Feeds<br/>Hyperliquid + OKX + CoinGecko] -->|Mark Px, 8h Funding, Spread bps| B
  B --> D[1-Tap Execution Desk<br/>Auto-Funded Burner Wallet]
  B --> E[Perp Delta-Hedge & Stress Simulator<br/>Spot ±5/15/30% + TTE Decay + JSON/CSV Audit]
  B --> F[Coherence Arb Scanner<br/>Live Σpᵢ Drift + 1-Tap Rebalance]
  B --> H[On-Chain Verifiability Drawer<br/>Explorer Links + Live RPC Latency]
  C --> G[scripts/perp_oracle_resolver.cjs<br/>3-Venue Quorum <50bps -> resolveMarket]
  G -->|Deterministic Settlement| A
```

---

## Live Solana Devnet Pools (`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`)

All 10 binary barrier markets and 7 multi-outcome `GroupMarket` PDAs in [`src/config/devnet-deployments.json`](src/config/devnet-deployments.json) are queried live from Solana Devnet (`getMultipleAccountsInfo`) and verifiable directly inside the app's **On-Chain Verifiability Drawer**:

| Pool / Group | Kind | Devnet PDA | Explorer |
| --- | --- | --- | --- |
| `SOL > $67 on Dec 17 20:00 UTC` | Binary Barrier | `BeXu9LQMbwc7SrVfAJNZzdGsfRD3WeSzs6v4nVD5NhwE` | [Solana Explorer](https://explorer.solana.com/address/BeXu9LQMbwc7SrVfAJNZzdGsfRD3WeSzs6v4nVD5NhwE?cluster=devnet) |
| `BTC > $50,500 on Dec 17 20:00 UTC` | Binary Barrier | `5rLRmseuxS1Y8KcDBbJR77ogjJhLWin9C7i36xye2Giy` | [Solana Explorer](https://explorer.solana.com/address/5rLRmseuxS1Y8KcDBbJR77ogjJhLWin9C7i36xye2Giy?cluster=devnet) |
| `ETH > $1,550 on Dec 17 20:00 UTC` | Binary Barrier | `9TfqREiCKvsHtzSDsDrKQAk3Ls5ANiGSs3HBFRqMp1Yx` | [Solana Explorer](https://explorer.solana.com/address/9TfqREiCKvsHtzSDsDrKQAk3Ls5ANiGSs3HBFRqMp1Yx?cluster=devnet) |
| `SOL > $67 on Dec 14 20:00 UTC` | Binary Barrier | `7AdFzEqPCuGn8BzqEX4aCwLzbsoY11wgte9y7Tjre8vd` | [Solana Explorer](https://explorer.solana.com/address/7AdFzEqPCuGn8BzqEX4aCwLzbsoY11wgte9y7Tjre8vd?cluster=devnet) |
| `SOL Price Band Dec 19` | GroupMarket | `GYHUREXPUe4qc1wsXQxsHQrhrUv2fw4bDMjxXEKkDrH3` | [Solana Explorer](https://explorer.solana.com/address/GYHUREXPUe4qc1wsXQxsHQrhrUv2fw4bDMjxXEKkDrH3?cluster=devnet) |
| `Where will SOL close Friday?` | GroupMarket | `4ujw5MpEAyeSkSW3n1FZ89kSWUsYLvh3J4i8FBExBLVo` | [Solana Explorer](https://explorer.solana.com/address/4ujw5MpEAyeSkSW3n1FZ89kSWUsYLvh3J4i8FBExBLVo?cluster=devnet) |

### Verified Finalized Devnet Transactions (Builder `5vgRnn2v...NFAeyw` -> `GV1FMGHR...N16y`)

| Action | Market Pool | Size | Finalized Slot | Explorer Proof |
| --- | --- | --- | :---: | --- |
| `Swap (usdcToYes)` | `SOL > $67 on Dec 17 20:00 UTC` | `15 mUSDC` | `530550502` | [2sp4qzyF…mgDx](https://explorer.solana.com/tx/2sp4qzyFoUc6UZgUwXV5okVQTmuhMpMzXVYXsUCxcwe5fyFPCcbNeLTEkRH9igSHYLPT1raanCyQxSGCD8zfmgDx?cluster=devnet) |
| `Swap (usdcToNo)` | `BTC > $50,500 on Dec 17 20:00 UTC` | `15 mUSDC` | `530550646` | [5421iDLk…nDDs](https://explorer.solana.com/tx/5421iDLkR35Sfx8gfekfpeko4QCx9r3hrT9G5aNwEbxJfGP3YeKkGfgdgmofETEeodY5deZPJAnMkTwHssMwnDDs?cluster=devnet) |
| `Swap (usdcToYes)` | `ETH > $1,550 on Dec 17 20:00 UTC` | `12 mUSDC` | `530550784` | [Y6JEDMri…jYpN](https://explorer.solana.com/tx/Y6JEDMripUAaHpQBNGAdrFayECURJ4BqGLKdDzie3C2H1qZBrnrYcayWpdrJ8JvUGR5FjAT6vSGtSv4hDSDjYpN?cluster=devnet) |
| `DepositLiquidity` | `SOL > $67 on Dec 17 20:00 UTC` | `20 mUSDC` | `530550920` | [2SvyuiQU…QVLe](https://explorer.solana.com/tx/2SvyuiQUSJcCtBhaSi3KFzgZR81viSAXYimBABHw2RHGhgFfpdLSEKf4MznURMvcc3JAB9eh5VnQRyBD88HnQVLe?cluster=devnet) |
| `InitializeVault` | `JUP-PERP > $0.25 Crowd Vault` ([Gzdb…q4LG](https://explorer.solana.com/address/GzdbixeLMopAi9FfemGkQSYy9xwX2UmN2xvGgy1xq4LG?cluster=devnet)) | `50 mUSDC min` | `530588020` | [tvHjMS5s…8LCb](https://explorer.solana.com/tx/tvHjMS5sL5TVsinoAJTdTQDxCqCwsARwcM1fCArpjmUQhuLHF8LS5nhB24sEiUbvzFAgHbp2oeq2G4nS96Z8LCb?cluster=devnet) |
| `VaultCommit (YES)` | `JUP-PERP > $0.25 Crowd Vault` | `25 mUSDC` | `530588028` | [46j541vG…Xw9K](https://explorer.solana.com/tx/46j541vGm5KqNtBugjkA61rLJGPZ3S8GVfyaUgAsPZpr3vjxPT5xd4f5jsmMNLnqKucDXR5m7nrwdo7MwDVwXw9K?cluster=devnet) |
| `VaultCommit (NO)` | `JUP-PERP > $0.25 Crowd Vault` | `15 mUSDC` | `530588037` | [3nczcavJ…ttaK](https://explorer.solana.com/tx/3nczcavJgYaRFeaF5oPs5CVBLj4m5rmV7VarufSmaYMbq99SrTztKx3Q5mF7hdgeVY7NQtCE5ToRpNgJbBQxttaK?cluster=devnet) |
| `Faucet Funding` | Builder Devnet Wallet | `1000 mUSDC + 0.2 SOL` | `530549353` | [84Y4HWPY…UnDd](https://explorer.solana.com/tx/84Y4HWPYXtnLHkfbP25dnx4oFGtcdSFdM9yTjKh2QNTZwxBo2MWGacoVjLE4cjCcMoWpFYAUaL3PzqLGzLZUnDd?cluster=devnet) |

---

## Single-Command Reproducibility Guide

```bash
# Install, run all 10 Vitest invariant tests, build production bundle, and dry-run the live Devnet 3-venue oracle resolver
npm install && npm test && npm run build && npm run resolver:dry
```

Individual commands:
```bash
npm test              # Run 10/10 Vitest mathematical invariant & audit export tests
npm run build         # TypeScript check (tsc -b) + Vite production bundle
npm run resolver:dry  # Dry-run 3-venue oracle quorum check against live Solana Devnet PDAs
npm run dev           # Start local Vite dev server
```

---

## Key Features Built During the Hackathon

- **Live On-Chain Solana Devnet `pm-AMM` Integration (`@pm-amm/sdk`):** Reads live `reserveYes`, `reserveNo`, `lZero`, `endTs`, `totalLpShares`, and `GroupMarket` legs directly from `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` in 2 batched RPC calls.
- **Interactive Hedge Stress-Test Simulator & One-Click Judge Audit Export:** Compares bare Binary Outcome Token P&L against DeltaPulse Perp-Hedged P&L across $\pm 5\%$, $\pm 15\%$, and $\pm 30\%$ spot shocks as time-to-expiry decays, computes local and full variance reduction rates, and exports verifiable JSON & CSV audit reports.
- **On-Chain Verifiability Drawer & Live Devnet RPC Health:** Displays live confirmed Solana Devnet `Slot` + RPC latency (`ms`), copyable `pm-AMM` Program/Mint/Pool addresses, and one-click Solana Explorer & Solscan links.
- **Perp Liquidation Shield Comparison:** Contrasts 5×/10×/20× leveraged Solana Perps (which liquidate on intraday wicks) against non-liquidatable, path-independent `pm-AMM` binary outcomes.
- **1-Tap Auto-Funded Devnet Burner Wallet (`src/lib/burner.ts`):** Implements the official `pm-AMM` burner pattern (`role: "player"`) with honest curve-exact `@pm-amm/sdk/math` dry-run fallback when the public Devnet faucet is on daily cap cooldown.
- **Multi-Outcome Group Coherence Arb Scanner & Oracle Resolver CLI:** Detects $\sum p_i$ drift outside $\pm 2.2\%$ and ships `scripts/perp_oracle_resolver.cjs` for deterministic `< 50 bps` quorum settlement.

## License

MIT
