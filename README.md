# Neovarch Oracle — Prediction Markets Bot (predicted-predictions-week-01)

Live paper-trading prediction market strategy for [predicted.gg](https://predicted.gg) competing in `predicted-predictions-week-01`.

## Objective
Maximize annualized **MPPM (gamma = 10)** across UTC daily splits while keeping drawdowns minimal, maintaining `out_of_class_fills == 0`, `window_fills >= 10`, and 100% repo-to-tape order tagging (`mf1.<commit8>.<n>`).

## Strategy Overview
1. **Dynamic Market Discovery**: Periodically scans `GET /v1/instruments?asset_class=prediction&resolution_status=open` and matches all tradable YES and NO contracts against Polymarket's public Gamma and CLOB orderbook APIs.
2. **Sleeve 1 — Near-Certainty Carry & Convergence (up to 45% equity)**: Diversified positions in high-probability (`0.87–0.996`), tight-spread, high-liquidity YES/NO contracts (prioritizing near-term settlement and tight 0.1%–1.5% spreads) to harvest steady convergence toward `$1.00`.
3. **Sleeve 2 — Tight-Spread Orderbook Imbalance & Micro-Momentum (up to 18% equity)**: Active entries on liquid mid-range contracts (`0.12–0.88`, spread `<= 0.012`) combining top-of-book depth imbalance, rolling EMA micro-momentum, and 24h directional flow.
4. **MPPM(gamma=10) Risk Controls**:
   - Cash-only, no leverage, max single position `8%` of equity (well below the 25% cap), max total deployed `65%` of equity.
   - One contract per `event_id` (never self-hedging YES + NO).
   - Per-position take-profit, trailing stop, and strict hard stop-loss (`-2.0%` to `-2.5%`).
   - UTC daily drawdown circuit breaker (`-1.5%`) and daily profit lock (`+2.5%`).

## Usage
```bash
# 1. Bind agent (writes PREDICTED.json at repo root)
cd node && CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... npm run bind

# 2. Dry run
DRY_RUN=1 ONCE=1 CT_API_KEY=... RACE_COMMIT8=00000000 npm run bot

# 3. Live paper trading
CT_API_KEY=... RACE_COMMIT8=<8-char-commit-sha> npm run bot
```
