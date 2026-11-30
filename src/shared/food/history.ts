import { addDays, brt, dayStartMs, WEEKDAYS } from "./store-status";
import type { FoodCategoryId, FoodStore, Fulfillment } from "./types";

/**
 * Histórico FICTÍCIO de vendas do painel do vendedor (demonstração). Função pura com semente fixa (loja + dia):
 * o mesmo dia da mesma loja gera sempre os mesmos pedidos. Nada aqui é dado real.
 */
export type HistLine = { itemId: string; name: string; qty: number; cents: number };
export type HistOrder = { id: string; code: string; atMs: number; fulfillment: Fulfillment; lines: HistLine[]; grossCents: number };
type Src = Pick<FoodStore, "id" | "category" | "menu" | "today" | "deliveryFeeCents">;

export function hashSeed(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

// Fator por dia da semana (dom..sáb) e peso por hora do dia, por tipo de loja.
const LUNCH = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.3, 1.5, 4, 5, 3, 1, 0.6, 0.5, 0.8, 1.2, 1.2, 0.8, 0.4, 0.1, 0];
const DINNER = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0.1, 0.5, 1.5, 2, 1, 0.5, 0.4, 0.6, 1.2, 3, 4.5, 4.5, 3, 1.2, 0.3];
const BREAKFAST = [0, 0, 0, 0, 0, 0, 1, 3, 4, 3, 2, 1, 1, 1, 1.5, 2.5, 3, 2, 1, 0.5, 0.2, 0, 0, 0];
const HOURS: Record<FoodCategoryId, number[]> = { marmita: LUNCH, padaria: BREAKFAST, pizza: DINNER, lanches: DINNER, acai: DINNER.map((w, h) => (h >= 14 && h <= 17 ? w + 2 : w)), japones: DINNER, espetinho: DINNER };
const WEEK: Record<FoodCategoryId, number[]> = {
  pizza: [1.2, 0.7, 0.75, 0.85, 1, 1.45, 1.4], lanches: [1.1, 0.75, 0.8, 0.9, 1, 1.35, 1.4], marmita: [0.35, 1.15, 1.15, 1.1, 1.1, 1.05, 0.5],
  acai: [1.1, 0.8, 0.8, 0.9, 1, 1.25, 1.35], japones: [1.1, 0.7, 0.8, 0.9, 1, 1.4, 1.4], padaria: [1.2, 0.9, 0.9, 0.9, 0.95, 1, 1.25], espetinho: [1.2, 0.6, 0.7, 0.85, 1, 1.5, 1.5],
};

/** Peso de cada item (fixo por loja): os primeiros da lista sorteada vendem mais. */
function itemWeights(store: Src): number[] {
  const rnd = mulberry32(hashSeed(`${store.id}:pop`));
  const order = store.menu.map((_, i) => ({ i, k: rnd() })).sort((a, b) => a.k - b.k).map((x) => x.i);
  const w = new Array<number>(store.menu.length).fill(0);
  order.forEach((idx, rank) => { w[idx] = 1 / Math.pow(rank + 1, 0.9); });
  return w;
}

const pick = (weights: number[], r: number) => {
  const total = weights.reduce((s, x) => s + x, 0);
  let acc = r * total;
  for (let i = 0; i < weights.length; i++) { acc -= weights[i]; if (acc < 0) return i; }
  return weights.length - 1;
};

/** Pedidos fictícios de UM dia (AAAA-MM-DD, Brasília), em ordem de horário. */
export function demoOrdersForDay(store: Src, dayKey: string): HistOrder[] {
  if (!store.menu.length) return [];
  const rnd = mulberry32(hashSeed(`${store.id}:${dayKey}`));
  const start = dayStartMs(dayKey);
  const weekday = brt(start + 12 * 3_600_000).weekday;
  const n = Math.max(0, Math.round(store.today.orders * WEEK[store.category][weekday] * (0.85 + rnd() * 0.3)));
  const hours = HOURS[store.category], weights = itemWeights(store);
  const out: HistOrder[] = [];
  for (let k = 0; k < n; k++) {
    const hour = pick(hours, rnd());
    const atMs = start + hour * 3_600_000 + Math.floor(rnd() * 60) * 60_000 + Math.floor(rnd() * 60) * 1000;
    const nLines = 1 + (rnd() < 0.45 ? 1 : 0) + (rnd() < 0.12 ? 1 : 0);
    const lines: HistLine[] = [];
    for (let j = 0; j < nLines; j++) {
      const it = store.menu[pick(weights, rnd())];
      const qty = rnd() < 0.25 ? 2 : 1;
      const same = lines.find((l) => l.itemId === it.id);
      if (same) { same.qty += qty; same.cents += it.priceCents * qty; } else lines.push({ itemId: it.id, name: it.name, qty, cents: it.priceCents * qty });
    }
    const delivery = store.deliveryFeeCents !== null && rnd() < 0.7;
    out.push({ id: `${store.id}-${dayKey}-${k}`, code: `H${(1000 + Math.floor(rnd() * 9000)).toString()}`, atMs, fulfillment: delivery ? "delivery" : "pickup", lines, grossCents: lines.reduce((s, l) => s + l.cents, 0) });
  }
  return out.sort((a, b) => a.atMs - b.atMs);
}

/** Os últimos `days` dias terminando em `endDayKey` (inclusive), do mais antigo ao mais novo. */
export function demoHistory(store: Src, endDayKey: string, days: number): { dayKeys: string[]; orders: HistOrder[] } {
  const dayKeys = Array.from({ length: days }, (_, i) => addDays(endDayKey, i - days + 1));
  return { dayKeys, orders: dayKeys.flatMap((d) => demoOrdersForDay(store, d)) };
}

export type SaleItem = { itemId: string; name: string; qty: number; cents: number };
export type Analysis = {
  count: number; grossCents: number; ticketCents: number;
  /** Média de faturamento por dia da semana (dom..sáb), nos dias do período. */
  weekdayAvgCents: number[];
  /** Pedidos por dia da semana (0..6) e hora (0..23). */
  heat: number[][];
  items: SaleItem[];
};

export function analyze(orders: HistOrder[], dayKeys: string[]): Analysis {
  const sum = new Array<number>(7).fill(0), occ = new Array<number>(7).fill(0);
  const heat = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));
  for (const d of dayKeys) occ[brt(dayStartMs(d) + 12 * 3_600_000).weekday]++;
  const items = new Map<string, SaleItem>();
  let gross = 0;
  for (const o of orders) {
    const t = brt(o.atMs);
    sum[t.weekday] += o.grossCents; heat[t.weekday][t.hour]++; gross += o.grossCents;
    for (const l of o.lines) {
      const cur = items.get(l.itemId) ?? { itemId: l.itemId, name: l.name, qty: 0, cents: 0 };
      cur.qty += l.qty; cur.cents += l.cents; items.set(l.itemId, cur);
    }
  }
  return {
    count: orders.length, grossCents: gross, ticketCents: orders.length ? Math.round(gross / orders.length) : 0,
    weekdayAvgCents: sum.map((s, i) => (occ[i] ? Math.round(s / occ[i]) : 0)), heat, items: [...items.values()],
  };
}

export const topByQty = (a: Analysis, n = 5) => [...a.items].sort((x, y) => y.qty - x.qty || y.cents - x.cents).slice(0, n);
export const topByCents = (a: Analysis, n = 5) => [...a.items].sort((x, y) => y.cents - x.cents || y.qty - x.qty).slice(0, n);

/** "Seu pico é sexta, 19h às 21h." Dia de maior faturamento médio e a janela de 2 horas mais cheia dele. Null sem vendas. */
export function insight(a: Analysis): string | null {
  if (!a.count) return null;
  let wd = 0;
  a.weekdayAvgCents.forEach((v, i) => { if (v > a.weekdayAvgCents[wd]) wd = i; });
  const row = a.heat[wd];
  let best = 0;
  for (let h = 0; h < 23; h++) if (row[h] + row[h + 1] > row[best] + row[best + 1]) best = h;
  const name = WEEKDAYS[wd];
  return `Seu pico é ${name}, ${best}h às ${best + 2}h.`;
}
