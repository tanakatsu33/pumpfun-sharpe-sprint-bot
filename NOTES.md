# Development validation notes

All numbers below were measured on the same development replay window.

## Candidate designs (reference implementation)

| Design | Net PnL (SOL) | Max drawdown | Fills | Coins |
|---|---:|---:|---:|---:|
| Graduation flow, full size (main 0.45 SOL) | -0.2282 | 2.40% | 144 | 63 |
| Confirmed-momentum entries | -0.3569 | 3.71% | 180 | 79 |
| **Clean-sized graduation flow** (main 0.25 SOL, shorter hold, tighter trailing stop, lower exposure cap) | **-0.1487** | **1.57%** | 143 | 63 |

## This repository's implementation

The clean-sized graduation design as implemented here (`strategy.ts`):

- net PnL **-0.143449724 SOL**
- max drawdown **1.5216520%**
- 149 fills over 66 coins, 74 round trips
- guardrails met (round trips ≥ 0.01 SOL on ≥ 20 coins; max drawdown ≤ 50%)

## Selection rationale

This competition ranks by **hourly Sharpe ratio**. Among the tested offensive designs, the clean-sized graduation
flow was chosen because it pairs the smallest loss with the smallest drawdown and the lowest fee drag. That makes it
the steadiest return profile of the three.

Both offensive entry types (graduation flow and confirmed momentum) were **negative on the dev window**. The
strategy is therefore not proven profitable.

A probe-only defensive design was considered and rejected: it can satisfy the guardrails, but it has no path to a
positive score.

## Final parameters

- Main entry 0.25 SOL: reserve 60–83 SOL, projection < 2400 slots.
- Scout entry 0.03 SOL: reserve 25–60 SOL, mint age < 6000 slots, projection < 1800 slots.
- Top-up to 0.25 SOL when the marked value is ≥ 1.03× cost.
- Confirmation: 180-slot window in 3×60-slot buckets.
  - Each bucket: net flow ≥ 0.5 SOL and ≥ 2 buyers.
  - Top buyer ≤ 65% of buy volume.
  - Rising bucket highs and a ≥ 3% price rise.
- Exits:
  - stop at 0.90× cost;
  - flow fade when 30-slot net flow < -0.5 SOL;
  - stall when age > 90 slots and 90-slot net flow ≤ 0;
  - 8% trailing stop;
  - 900-slot max hold.
- Risk:
  - 1.4 SOL exposure cap (including pending buys);
  - 500 bps buy slippage;
  - 2 entry attempts per mint;
  - 900-slot cooldown after an exit.
- Probes: 0.0101 SOL, paced to 24 coins over 60,000 slots, sold at the first opportunity.
