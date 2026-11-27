[![make.fun · u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![rank](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/tanakatsu33/pumpfun-sharpe-sprint-bot/rank.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)
[![reward](https://make.fun/badge/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532/tanakatsu33/pumpfun-sharpe-sprint-bot/reward.svg)](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532?utm_source=github&utm_medium=readme&utm_campaign=u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532)

# pumpfun-sharpe-sprint-bot

A deterministic graduation-flow paper-trading bot for the
[pump.fun Sharpe sprint bounty on make.fun](https://make.fun/bounty/u-jackxyz72-pump-fun-sharpe-sprint-cleanest-03e4f532).
It replays pump.fun bonding-curve events through the `agent-fun/replay/v2` protocol and decides orders batch by batch.

The bounty is ranked by **hourly Sharpe ratio**, not by total profit. The design therefore aims for steady,
controlled, low-drawdown returns: small clean positions, tight exits, and a hard cap on total exposure, rather
than chasing the largest possible gain.

> **Honest status:** on the development window this strategy **lost money** (net about -0.143 SOL, max drawdown
> about 1.52%). It met the guardrails, but it is **not proven profitable**. See [NOTES.md](NOTES.md) for the
> validation numbers.

## Running

```sh
node main.ts   # speaks agent-fun/replay/v2 on stdin/stdout; Node 22+ strips the types, no build step
```

- `main.ts` runs the strategy via `runBot` and prints a one-line summary to stderr at the end.
- `strategy.ts` exports `PARAMS` and `createStrategy(p)`.
- `vendor/agentfun-bot.ts` is the protocol shim (SDK).

The bot never reads the clock, the environment or `Math.random`, and it iterates only insertion-ordered
Maps and Sets, so two runs produce byte-identical action logs.

## How the strategy works

1. **Tapes.** For each mint the bot records its birth slot (from `CreateEvent`) and a rolling tape of trades.
   Each tick holds the slot, the signed SOL amount (positive for buys), the price (virtual quote / virtual token
   reserves), the real SOL reserve, the user and the side. Ticks older than 650 slots are dropped.
2. **Confirmation.** The last 180 slots are split into three 60-slot buckets. A signal needs all of these:
   - every bucket has net flow ≥ 0.5 SOL and at least 2 distinct buyers;
   - no single buyer has more than 65% of buy volume;
   - bucket price highs rise strictly;
   - price is up at least 3% from the first tick to the last.
3. **Graduation projection.** The bot estimates how many slots remain until the curve reaches the 85.00536 SOL
   graduation reserve, from reserve growth over the window. The estimate is infinite when the reserve isn't growing.
4. **Entries.**
   - *Main*: reserve 60–83 SOL, the last bucket's flow is at least the middle bucket's, projection < 2400 slots.
     Buys 0.25 SOL.
   - *Scout*: reserve 25–60 SOL, mint younger than 6000 slots, more distinct buyers in the last bucket than in the
     first, projection < 1800 slots. Buys 0.03 SOL.
   - *Top-up*: if a main signal fires on a held non-probe position whose marked value is ≥ 1.03× its cost, the
     bot tops it up to 0.25 SOL total.
5. **Exits.** The whole position is sold with 100% slippage tolerance when any of these triggers:
   - stop loss: marked value < 0.90× cost;
   - flow fade: 30-slot net flow < -0.5 SOL;
   - stall: age > 90 slots and 90-slot net flow ≤ 0;
   - trailing stop: marked value 8% below its peak ratio to cost;
   - maximum hold: 900 slots.

   Marked value is the curve's sell output, capped by the real reserve, less the 1.25% sell fee and the
   transaction fee.
6. **Fallback probes.** To guarantee coin coverage, the bot paces 24 distinct completed round trips over the first
   60,000 slots, with the target growing linearly. When it is behind target, it buys 0.0101 SOL on an active mint
   with a 3–70 SOL reserve and ≥ 0.1 SOL of 30-slot net inflow, then sells it at the first opportunity.

## Main parameters

All of these live in `PARAMS` in `strategy.ts`.

| Parameter | Value |
|---|---|
| Main / scout / probe buy size | 0.25 / 0.03 / 0.0101 SOL |
| Max total exposure (including pending buys) | 1.4 SOL |
| Buy slippage | 500 bps |
| Stop loss / trailing stop | 0.90× cost / 8% below peak |
| Max hold | 900 slots |
| Entry attempts per mint / cooldown after exit | 2 / 900 slots |
| Probe pacing | 24 coins over 60,000 slots |

The bot also respects the harness caps on open positions and orders per batch, and the per-mint order size cap.

## Guardrails

- **Coverage:** round trips of at least 0.01 SOL on at least 20 distinct coins. The 0.0101 SOL probe pacing
  (target 24) guarantees this even when few signals fire.
- **Max drawdown ≤ 50%:** small position sizes and the 1.4 SOL exposure cap keep drawdown far below this.
  It was about 1.5% on the dev window.

## License

See [LICENSE](LICENSE).
