import { FOOD_STORES } from "./demo-data";
import type { CartLine, FoodStatus, Fulfillment } from "./types";

/** Pedido simulado do painel do vendedor (demonstração). `since` = quando entrou no estado atual; `createdAt` = quando chegou. */
export type PanelOrder = { id: string; code: string; customer: string; lines: CartLine[]; fulfillment: Fulfillment; status: FoodStatus; since: number; createdAt: number; fresh: boolean };

export const CUSTOMERS = ["Marina", "Carlos", "Juliana", "Pedro", "Aline", "Rafael", "Bianca", "Lucas"];
export const MIN = 60_000;

/** Pedido simulado a partir do cardápio da loja (itens e quantidades determinísticos pelo número do pedido). */
export function fakePanelOrder(storeId: string, n: number, status: FoodStatus, ageMs: number, now: number, fresh = false): PanelOrder {
  const store = FOOD_STORES.find((s) => s.id === storeId)!;
  const pick = (k: number): CartLine => {
    const it = store.menu[(n * 2 + k * 3) % store.menu.length];
    return { key: `${it.id}-${n}-${k}`, itemId: it.id, name: it.name, baseCents: it.priceCents, options: [], qty: 1 + ((n + k) % 2) };
  };
  const delivery = store.deliveryFeeCents !== null && n % 3 !== 0;
  return { id: `${storeId}-${n}`, code: `F${4200 + n * 7}`, customer: CUSTOMERS[n % CUSTOMERS.length], lines: [pick(0), pick(1)], fulfillment: delivery ? "delivery" : "pickup", status, since: now - ageMs, createdAt: now - ageMs, fresh };
}

/** Pedidos de exemplo ao abrir o painel: um parado há 7 min, um em preparo há 34 min e um pronto. */
export const seedPanelOrders = (storeId: string, now: number): PanelOrder[] =>
  [fakePanelOrder(storeId, 1, "pending", 7 * MIN, now), fakePanelOrder(storeId, 2, "preparing", 34 * MIN, now), fakePanelOrder(storeId, 3, "ready", 2 * MIN, now)];

/** Próximo número de pedido simulado (maior número usado + 1; começa em 10). */
export function nextOrderNumber(orders: PanelOrder[], storeId: string): number {
  const used = orders.map((o) => (o.id.startsWith(`${storeId}-`) ? Number(o.id.slice(storeId.length + 1)) : 0)).filter(Number.isFinite);
  return Math.max(9, ...used) + 1;
}

const STATUS_ORDER: FoodStatus[] = ["pending", "accepted", "preparing", "ready", "delivered", "picked_up", "cancelled"];
export const statusIndex = (s: FoodStatus) => STATUS_ORDER.indexOf(s);

/** Colunas do quadro de pedidos. Concluídos e cancelados ficam juntos na última. */
export const BOARD_COLUMNS: { id: string; label: string; statuses: FoodStatus[] }[] = [
  { id: "novos", label: "Novos", statuses: ["pending"] },
  { id: "preparo", label: "Em preparo", statuses: ["accepted", "preparing"] },
  { id: "prontos", label: "Prontos", statuses: ["ready"] },
  { id: "fim", label: "Concluídos", statuses: ["delivered", "picked_up", "cancelled"] },
];

export function sanitizePanelOrders(raw: unknown): PanelOrder[] | null {
  if (!Array.isArray(raw)) return null;
  const out: PanelOrder[] = [];
  for (const o of raw.slice(0, 40)) {
    if (typeof o !== "object" || o === null) continue;
    const r = o as Record<string, unknown>;
    if (typeof r.id !== "string" || typeof r.code !== "string" || typeof r.customer !== "string" || !Array.isArray(r.lines)) continue;
    if (!STATUS_ORDER.includes(r.status as FoodStatus) || (r.fulfillment !== "pickup" && r.fulfillment !== "delivery")) continue;
    if (!Number.isFinite(r.since) || !Number.isFinite(r.createdAt)) continue;
    const lines = r.lines.filter((l): l is CartLine => typeof l === "object" && l !== null && typeof (l as CartLine).name === "string" && Number.isInteger((l as CartLine).baseCents) && Number.isInteger((l as CartLine).qty) && Array.isArray((l as CartLine).options));
    if (!lines.length) continue;
    out.push({ id: r.id, code: r.code.slice(0, 12), customer: r.customer.slice(0, 40), lines, fulfillment: r.fulfillment, status: r.status as FoodStatus, since: Number(r.since), createdAt: Number(r.createdAt), fresh: false });
  }
  return out;
}
