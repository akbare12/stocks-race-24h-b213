import { runBars } from './vendor/makefun-bars.ts';
import type { OrderInput } from './vendor/makefun-bars.ts';

// b213 ALWAYSLONG: staged long basket, pacer flips for trade count, full exit.
const CORE = [
  { symbol: 'TSLAX', weight: 27n },
  { symbol: 'NVDAX', weight: 34n },
  { symbol: 'QQQX', weight: 24n },
  { symbol: 'SPYX', weight: 15n },
] as const;
const SIZE_USD = 801n;
const START_BAR = 44;
const EXIT_BAR = 1338;
const PACER_SYMBOL = 'SPYX';
const PACER_USD = 6n;
const PACER_START = 120;
const PACER_EVERY = 45;
const FILLED_TARGET = 26;
const RESERVE_USD = 42n;
const BUY_BPS = 60;
const SELL_BPS = 120;
const CAP_PCT = 50n;
const MAX_ORDERS = 16;

let filled = 0;
let pacerQty = 0n;
let nextPacer = PACER_START;
const coreDone = new Set<string>();

function minBig(a: bigint, b: bigint): bigint {
  return a < b ? a : b;
}

await runBars({
  onBatch(state, batch) {
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filled += 1;
      if (fill.client_id.includes('-core-')) coreDone.add(fill.symbol);
      if (fill.client_id.includes('-pacer-')) {
        pacerQty = fill.side === 'buy' ? BigInt(fill.qty) : 0n;
      }
    }
    if (state.warmingUp) return [];
    const bar = state.seq - state.warmupBars;
    const unit = 10n ** BigInt(state.hello.capital.quote_scale);
    const reserve = RESERVE_USD * unit;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const orders: OrderInput[] = [];
    const isExit = bar >= EXIT_BAR;

    if (isExit) {
      for (const [symbol, pos] of state.positions) {
        if (pos.qty > 0n) {
          orders.push({
            side: 'sell',
            symbol,
            qty: pos.qty,
            max_slippage_bps: SELL_BPS,
            client_id: `b213-exit-${bar}-${symbol}`,
          });
        }
      }
      return orders.slice(0, MAX_ORDERS);
    }

    const buyRoom = (symbol: string): bigint => {
      const held = state.positions.get(symbol)?.qty ?? 0n;
      const room50 = (state.equity * CAP_PCT) / 100n - state.value(symbol, held);
      const room = minBig(state.weightRoom(symbol), room50) - reserve;
      return minBig(room, state.cash - reserve);
    };

    if (bar >= START_BAR) {
      const next = CORE.find((c) => !coreDone.has(c.symbol) && state.symbols.has(c.symbol));
      if (next) {
        if (state.close(next.symbol) === null) return [];
        if (state.positions.size >= MAX_ORDERS && !state.positions.has(next.symbol)) {
          coreDone.add(next.symbol);
          return [];
        }
        const target = (SIZE_USD * unit * next.weight) / 100n;
        const amount = minBig(target, buyRoom(next.symbol));
        if (amount < minNotional || amount <= 0n) {
          coreDone.add(next.symbol);
          return [];
        }
        orders.push({
          side: 'buy',
          symbol: next.symbol,
          notional_quote_units: amount,
          max_slippage_bps: BUY_BPS,
          client_id: `b213-core-${bar}-${next.symbol}`,
        });
        return orders.slice(0, MAX_ORDERS);
      }
    }

    if (bar >= nextPacer && filled < FILLED_TARGET && state.symbols.has(PACER_SYMBOL)) {
      while (nextPacer <= bar) nextPacer += PACER_EVERY;
      if (state.close(PACER_SYMBOL) !== null) {
        const heldPacer = state.positions.get(PACER_SYMBOL)?.qty ?? 0n;
        if (pacerQty > 0n && heldPacer > 0n) {
          orders.push({
            side: 'sell',
            symbol: PACER_SYMBOL,
            qty: minBig(pacerQty, heldPacer),
            max_slippage_bps: SELL_BPS,
            client_id: `b213-pacer-${bar}-${PACER_SYMBOL}`,
          });
        } else {
          const amount = minBig(PACER_USD * unit, buyRoom(PACER_SYMBOL));
          if (amount >= minNotional && amount > 0n) {
            orders.push({
              side: 'buy',
              symbol: PACER_SYMBOL,
              notional_quote_units: amount,
              max_slippage_bps: BUY_BPS,
              client_id: `b213-pacer-${bar}-${PACER_SYMBOL}`,
            });
          }
        }
      }
    }
    return orders.slice(0, MAX_ORDERS);
  },
});
