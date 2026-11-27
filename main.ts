import { runBot, LAMPORTS_PER_SOL } from './vendor/agentfun-bot.ts';
import { PARAMS, createStrategy } from './strategy.ts';

const { done, batches } = await runBot(createStrategy(PARAMS));
// Diagnostics go to stderr only: stdout carries replies, so the action log is unaffected.
const cash = Number(BigInt(done.account.cash_lamports)) / Number(LAMPORTS_PER_SOL);
console.error(`done (${done.reason}): ${batches} batches, cash ${cash.toFixed(6)} SOL, ${done.account.positions.length} open positions`);
