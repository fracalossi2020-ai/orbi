import { demoHistory, demoOrdersForDay, type HistOrder } from "@/shared/food/history";
import { ORBI_FOOD_BPS } from "@/shared/food/demo-data";
import { commissionCents, subtotalCents } from "@/shared/food/pricing";
import { brt } from "@/shared/food/store-status";
import type { PartnerCtx } from "./ctx";

const cache = new Map<string, HistOrder[]>();
/** Pedidos fictícios do dia, com cache (o relógio do painel anda a cada segundo). */
export function dayOrders(store: PartnerCtx["store"], dayKey: string): HistOrder[] {
  const k = `${store.id}:${dayKey}`;
  let v = cache.get(k);
  if (!v) { v = demoOrdersForDay(store, dayKey); cache.set(k, v); }
  return v;
}
const histCache = new Map<string, ReturnType<typeof demoHistory>>();
export function historyFor(store: PartnerCtx["store"], endDayKey: string, days: number) {
  const k = `${store.id}:${endDayKey}:${days}`;
  let v = histCache.get(k);
  if (!v) { v = demoHistory(store, endDayKey, days); histCache.set(k, v); }
  return v;
}

export type Money = { count: number; grossCents: number; ticketCents: number; commissionCents: number; netCents: number };
export const moneyOf = (count: number, grossCents: number): Money => {
  const c = commissionCents(grossCents, ORBI_FOOD_BPS);
  return { count, grossCents, ticketCents: count ? Math.round(grossCents / count) : 0, commissionCents: c, netCents: grossCents - c };
};

/** Hoje até agora: pedidos fictícios do histórico até a hora atual + os pedidos do painel (menos os cancelados). */
export function todayStats(ctx: PartnerCtx): Money {
  const day = brt(ctx.now).dayKey;
  const hist = dayOrders(ctx.store, day).filter((o) => o.atMs <= ctx.now);
  const live = ctx.orders.filter((o) => o.status !== "cancelled" && brt(o.createdAt).dayKey === day);
  const gross = hist.reduce((s, o) => s + o.grossCents, 0) + live.reduce((s, o) => s + subtotalCents(o.lines), 0);
  return moneyOf(hist.length + live.length, gross);
}
