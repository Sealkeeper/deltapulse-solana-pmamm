# DeltaPulse — Perp-Hedged `pm-AMM` Terminal, Coherence Arb Engine & Oracle Resolver on Solana

[![CI & Pages](https://github.com/Sealkeeper/deltapulse-solana-pmamm/actions/workflows/ci-pages.yml/badge.svg)](https://github.com/Sealkeeper/deltapulse-solana-pmamm/actions/workflows/ci-pages.yml)

**Live App (Solana Devnet):** https://sealkeeper.github.io/deltapulse-solana-pmamm/  
**65s HD Pitch Demo Video:** https://sealkeeper.github.io/deltapulse-solana-pmamm/demo.html  
**94s Technical Code & CLI Walkthrough:** https://sealkeeper.github.io/deltapulse-solana-pmamm/tech-walkthrough.html  
**On-Chain `pm-AMM` Program (Devnet):** [`GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`](https://solscan.io/account/GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y?cluster=devnet)  
**Built for:** Solana Foundation **Perps & Prediction Markets Hackathon** (Dec 2026) + **PREDICT Spark `pm-AMM` Track**

---

## Why DeltaPulse Exists

Prediction markets on Solana (powered by Paradigm's dynamic liquidity `pm-AMM`, where $L_{\text{eff}}(t) = L_0\sqrt{T-t}$) and perpetual futures DEXs (Drift, Jupiter Perps, Phoenix) solve complementary halves of the same pricing problem—yet currently operate in complete silos:

1. **Unpriced Perp-Barrier Edge & Unhedged Exposure:** Crypto binary markets on Solana (`SOL > $67`, `BTC > $50,500`, `ETH > $1,550`) trade without live perp mark-price fair values, funding-adjusted digital Greeks ($\Delta, \Gamma, \Theta$), or continuous Solana perp delta-hedge sizing.
2. **Multi-Outcome Group Dislocations ($\sum p_i \neq 1$):** As documented in `sparkfun-labs/pm-amm`, multi-outcome `GroupMarket` legs leave probability coherence to arbitrageurs—causing live Solana Devnet groups to drift anywhere from `66%` to `135%+`.
3. **Manual Single-Source Resolution Risk:** `pm-AMM` currently relies on manual authority resolution with no built-in multi-venue oracle guard.

**DeltaPulse** unifies all three into a single live Solana Devnet trading desk with **zero wallet-setup friction** (official Devnet Burner Wallet kit) and **zero mock numbers**.

---

## Core Architecture

```mermaid
flowchart LR
  A[Solana Devnet RPC<br/>GV1F...N16y pm-AMM] -->|Live Market & GroupMarket PDAs| B[DeltaPulse Terminal<br/>React + @pm-amm/sdk]
  C[Live Multi-Venue Perp Feeds<br/>Hyperliquid + OKX + CoinGecko] -->|Mark Px, 8h Funding, Spread bps| B
  B --> D[1-Tap Execution Desk<br/>Auto-Funded Burner Wallet]
  B --> E[Perp Delta-Hedge Engine<br/>Digital Greeks + ±20% Shock P&L]
  B --> F[Coherence Arb Scanner<br/>Live Σpᵢ Drift + 1-Tap Rebalance]
  C --> G[scripts/perp_oracle_resolver.cjs<br/>3-Venue Quorum <50bps -> resolveMarket]
  G -->|Deterministic Settlement| A
```

### Key Features Built During the Hackathon
- **Live On-Chain Solana Devnet `pm-AMM` Integration (`@pm-amm/sdk`):** Reads live `reserveYes`, `reserveNo`, `lZero`, `endTs`, `totalLpShares`, and `GroupMarket` legs directly from `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y` in `< 500ms`.
- **1-Tap Auto-Funded Devnet Burner Wallet (`src/lib/burner.ts`):** Implements the official `pm-AMM` burner pattern (`role: "player"`) with graceful curve-exact dry-run fallback if the public Devnet faucet hits its daily cap, plus base58 key import/export for Phantom/Solflare Devnet.
- **Paradigm Dynamic Liquidity Visualizer (`src/components/Charts.tsx`):** Plots exact $L_{\text{eff}}(t) = L_0\sqrt{T-t}$ and $V(P,t) = L_{\text{eff}}\phi(\Phi^{-1}(P))$ decay curves alongside bounded daily LVR versus static CPMM cliff risk.
- **Black-Scholes Digital Pricing & Perp Delta-Hedge Desk (`src/lib/quant.ts`):** Computes funding-carry-adjusted digital fair probability $\Phi(d_2)$, analytical $\Delta_{\text{bin}} = \frac{\phi(d_2)}{S\sigma\sqrt{\tau}}$, exact Solana Perp hedge size ($H_{\text{perp}} = -Q \cdot \Delta_{\text{bin}}$), live funding carry, and interactive $\pm 20\%$ shock P&L curves.
- **Multi-Outcome Group Coherence Arb Scanner:** Monitors live Solana Devnet `GroupMarket` PDAs (e.g. `SOL Price Band Dec 19`, `Where will SOL close Friday?`, `Which asset performs best through Dec 25?`), evaluates post-2%-fee edge, and routes 1-tap rebalancing swaps to the most dislocated leg.
- **Deterministic Multi-Venue Oracle Resolver CLI (`scripts/perp_oracle_resolver.cjs`):** Aggregates live Hyperliquid Perp, OKX Perpetual Swap, and CoinGecko Spot quotes, enforces a `< 50 bps` cross-venue dispersion circuit breaker, and submits `client.send.resolveMarket(market, outcome)` after `endTs`.

---

## Quick Start & Verification

```bash
# Install dependencies
npm install

# Run unit & mathematical invariant tests (Vitest)
npm test

# Run live Multi-Venue Oracle Resolver dry-run against Solana Devnet
npm run resolver:dry

# Start local development server
npm run dev

# Build production static bundle
npm run build
```

---

## Live Solana Devnet Verification (Program `GV1FMGHRYBjQLaghE5fnGuYCuCcpdt3GD5xEX3TwN16y`)

All tracked crypto barrier pools (`SOL > $67`, `BTC > $50,500`, `ETH > $1,550`, etc.) and multi-outcome `GroupMarket` PDAs are listed in [`src/config/devnet-deployments.json`](src/config/devnet-deployments.json) and fetched directly on-chain from Solana Devnet RPC with clickable Solscan Devnet links.

## License

MIT
