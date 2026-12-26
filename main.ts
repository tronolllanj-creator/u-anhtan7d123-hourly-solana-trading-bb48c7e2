import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

await runBars({
  async onBatch(state: BarsState, batch: Batch): Promise<OrderInput[] | void> {
    type SymState = { symbol: string; price_scale: number; min_notional: bigint };
    const hello = state.hello as {
      symbols: Array<{ symbol: string; price_scale: number }>;
      caps: { max_orders_per_bar: number };
      fees: { min_notional_quote_units: bigint };
    };

    if (!("symbolsMap" in state)) {
      (state as any).symbolsMap = new Map<string, SymState>();
      for (const s of hello.symbols) {
        (state as any).symbolsMap.set(s.symbol, {
          symbol: s.symbol,
          price_scale: s.price_scale,
          min_notional: hello.fees.min_notional_quote_units,
        });
      }
      (state as any).history = new Map<string, number[]>();
      (state as any).positionsMap = new Map<string, { qty: bigint; cost: bigint }>();
      (state as any).peaks = new Map<string, number>();
      (state as any).cooldowns = new Map<string, number>();
      (state as any).pendingBuys = [] as OrderInput[];
      (state as any).tradableCount = 0;
      (state as any).filledCount = 0;
    }

    const symbolsMap = (state as any).symbolsMap as Map<string, SymState>;
    const history = (state as any).history as Map<string, number[]>;
    const positionsMap = (state as any).positionsMap as Map<string, { qty: bigint; cost: bigint }>;
    const peaks = (state as any).peaks as Map<string, number>;
    const cooldowns = (state as any).cooldowns as Map<string, number>;
    let pendingBuys = (state as any).pendingBuys as OrderInput[];

    for (const fill of batch.fills) {
      if (fill.status === "filled") {
        (state as any).filledCount++;
      }
    }

    const barMap = new Map<string, string>();
    for (const bar of batch.bars) {
      barMap.set(bar.symbol, bar.c);
    }

    if (state.warmingUp) {
      for (const [sym, symData] of symbolsMap) {
        const cStr = barMap.get(sym);
        if (!history.has(sym)) history.set(sym, []);
        if (cStr !== undefined) {
          const val = Number(BigInt(cStr)) / Math.pow(10, symData.price_scale);
          history.get(sym)!.push(val);
        }
      }
      return [];
    }

    let tradable = false;
    for (const [sym, symData] of symbolsMap) {
      const cStr = barMap.get(sym);
      if (!history.has(sym)) history.set(sym, []);
      if (cStr !== undefined) {
        tradable = true;
        const val = Number(BigInt(cStr)) / Math.pow(10, symData.price_scale);
        history.get(sym)!.push(val);
      }
    }

    if (tradable) {
      (state as any).tradableCount++;
    }

    const orders: OrderInput[] = [];
    if (pendingBuys.length > 0) {
      orders.push(...pendingBuys);
      pendingBuys = [];
      (state as any).pendingBuys = pendingBuys;
    }

    const currentTradableCount = (state as any).tradableCount;

    for (const [sym, pos] of positionsMap) {
      const closes = history.get(sym) || [];
      const currentClose = closes.length > 0 ? closes[closes.length - 1] : null;
      if (currentClose === null) continue;

      let peak = peaks.get(sym);
      if (peak === undefined || currentClose > peak) {
        peak = currentClose;
        peaks.set(sym, peak);
      }

      const val = state.value(sym, pos.qty);
      const isLoss = val <= (pos.cost * 96n) / 100n;
      const isPeakDrop = currentClose <= peak * 0.965;

      if (isLoss || isPeakDrop) {
        orders.push({
          side: "sell",
          symbol: sym,
          qty: pos.qty,
          max_slippage_bps: 400,
        });
        cooldowns.set(sym, state.seq + 12);
        positionsMap.delete(sym);
        peaks.delete(sym);
      }
    }

    let hasSells = orders.some(o => o.side === "sell");

    let minCloses = Infinity;
    for (const sym of symbolsMap.keys()) {
      const len = (history.get(sym) || []).length;
      if (len < minCloses) minCloses = len;
    }

    if (tradable && minCloses >= 7 && currentTradableCount % 12 === 0) {
      const scores: Array<{ sym: string; score: number }> = [];
      for (const [sym] of symbolsMap) {
        const closes = history.get(sym) || [];
        if (closes.length < 6) continue;
        const cNow = closes[closes.length - 1];
        const c6h = closes[closes.length - 6];
        const ret6h = c6h !== 0 ? (cNow - c6h) / c6h : 0;

        let longRet: number = 0;
        const targetIndex = closes.length - 1 - 18;
        if (targetIndex >= 0) {
          const cLong = closes[targetIndex];
          longRet = cLong !== 0 ? (cNow - cLong) / cLong : 0;
        } else if (closes.length > 1) {
          const cLong = closes[0];
          longRet = cLong !== 0 ? (cNow - cLong) / cLong : 0;
        }

        const score = -ret6h + 0.7 * longRet;
        scores.push({ sym, score });
      }

      scores.sort((a, b) => b.score - a.score);

      const wantSet = new Set<string>();
      for (const item of scores) {
        if (item.score > 0 && wantSet.size < 4) {
          const cd = cooldowns.get(item.sym) || 0;
          if (state.seq >= cd) {
            wantSet.add(item.sym);
          }
        }
      }

      for (const sym of positionsMap.keys()) {
        if (!wantSet.has(sym)) {
          orders.push({
            side: "sell",
            symbol: sym,
            qty: positionsMap.get(sym)!.qty,
            max_slippage_bps: 300,
          });
          positionsMap.delete(sym);
          peaks.delete(sym);
          hasSells = true;
        }
      }

      const wantBuys: string[] = [];
      for (const sym of wantSet) {
        if (!positionsMap.has(sym)) {
          wantBuys.push(sym);
        }
      }

      if (wantBuys.length > 0) {
        const numBuys = wantBuys.length;
        const newBuys: OrderInput[] = [];
        for (const sym of wantBuys) {
          const symData = symbolsMap.get(sym)!;
          const baseAmt = (state.equity * 45n) / 100n / 4n;
          const cashAmt = numBuys > 0 ? state.cash / BigInt(numBuys) : 0n;
          const roomAmt = state.weightRoom(sym);

          let notional = baseAmt;
          if (cashAmt < notional) notional = cashAmt;
          if (roomAmt < notional) notional = roomAmt;

          if (notional >= symData.min_notional) {
            newBuys.push({
              side: "buy",
              symbol: sym,
              notional_quote_units: notional,
              max_slippage_bps: 300,
            });
          }
        }

        if (hasSells) {
          (state as any).pendingBuys = newBuys;
        } else {
          orders.push(...newBuys);
        }
      }
    }

    const filledCount = (state as any).filledCount;
    if (tradable && currentTradableCount > 40 && filledCount < 8 && positionsMap.size === 0 && pendingBuys.length === 0) {
      const scores: Array<{ sym: string; score: number }> = [];
      for (const [sym] of symbolsMap) {
        const closes = history.get(sym) || [];
        if (closes.length < 6) continue;
        const cNow = closes[closes.length - 1];
        const c6h = closes[closes.length - 6];
        const ret6h = c6h !== 0 ? (cNow - c6h) / c6h : 0;
        let longRet = 0;
        const targetIndex = closes.length - 1 - 18;
        if (targetIndex >= 0) {
          const cLong = closes[targetIndex];
          longRet = cLong !== 0 ? (cNow - cLong) / cLong : 0;
        } else if (closes.length > 1) {
          const cLong = closes[0];
          longRet = cLong !== 0 ? (cNow - cLong) / cLong : 0;
        }
        scores.push({ sym, score: -ret6h + 0.7 * longRet });
      }
      scores.sort((a, b) => b.score - a.score);
      const top2 = scores.slice(0, 2);
      for (const item of top2) {
        const symData = symbolsMap.get(item.sym)!;
        const notional = (state.equity * 5n) / 100n;
        if (notional >= symData.min_notional) {
          orders.push({
            side: "buy",
            symbol: item.sym,
            notional_quote_units: notional,
            max_slippage_bps: 300,
          });
        }
      }
    }

    const maxOrders = hello.caps.max_orders_per_bar;
    if (orders.length > maxOrders) {
      return orders.slice(0, maxOrders);
    }

    return orders;
  },
});
