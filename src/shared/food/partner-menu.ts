import type { FoodItem } from "./types";

/**
 * Cardápio editado no painel do vendedor (demonstração): preço e descrição, itens novos, ordem e o "prato do dia".
 * Puro: o painel guarda só as EDIÇÕES, e `effectiveMenu` devolve o cardápio que o cliente vê.
 */
export type ItemEdit = { priceCents?: number; description?: string };
export type MenuEdits = { items: Record<string, ItemEdit>; custom: FoodItem[]; order: string[]; sectionOrder: string[] };
export const EMPTY_MENU: MenuEdits = { items: {}, custom: [], order: [], sectionOrder: [] };

export const MAX_PRICE_CENTS = 1_000_000;
const rank = (list: string[], key: string) => { const i = list.indexOf(key); return i < 0 ? Infinity : i; };

/** Cardápio com as edições aplicadas, agrupado por categoria na ordem escolhida. */
export function effectiveMenu(base: FoodItem[], e: MenuEdits): FoodItem[] {
  const items = [...base, ...e.custom].map((i) => {
    const ed = e.items[i.id];
    return ed ? { ...i, priceCents: ed.priceCents ?? i.priceCents, description: ed.description ?? i.description } : i;
  });
  const sections: string[] = [];
  for (const i of items) if (!sections.includes(i.section)) sections.push(i.section);
  const sectionsSorted = sections.map((s, idx) => ({ s, idx })).sort((a, b) => rank(e.sectionOrder, a.s) - rank(e.sectionOrder, b.s) || a.idx - b.idx).map((x) => x.s);
  const out: FoodItem[] = [];
  for (const s of sectionsSorted) {
    const mine = items.map((i, idx) => ({ i, idx })).filter((x) => x.i.section === s);
    mine.sort((a, b) => rank(e.order, a.i.id) - rank(e.order, b.i.id) || a.idx - b.idx);
    out.push(...mine.map((x) => x.i));
  }
  return out;
}

const swap = <T,>(list: T[], i: number, j: number) => { const c = [...list]; [c[i], c[j]] = [c[j], c[i]]; return c; };

/** Sobe (-1) ou desce (+1) um item dentro da categoria. Devolve as edições com a nova ordem (ids de todos os itens). */
export function moveItem(base: FoodItem[], e: MenuEdits, itemId: string, dir: -1 | 1): MenuEdits {
  const menu = effectiveMenu(base, e);
  const me = menu.find((i) => i.id === itemId);
  if (!me) return e;
  const inSection = menu.filter((i) => i.section === me.section).map((i) => i.id);
  const at = inSection.indexOf(itemId), to = at + dir;
  if (to < 0 || to >= inSection.length) return e;
  const moved = swap(inSection, at, to);
  const others = menu.map((i) => i.id).filter((id) => !inSection.includes(id));
  return { ...e, order: [...others, ...moved] };
}

/** Sobe ou desce uma categoria. */
export function moveSection(base: FoodItem[], e: MenuEdits, section: string, dir: -1 | 1): MenuEdits {
  const sections = [...new Set(effectiveMenu(base, e).map((i) => i.section))];
  const at = sections.indexOf(section), to = at + dir;
  if (at < 0 || to < 0 || to >= sections.length) return e;
  return { ...e, sectionOrder: swap(sections, at, to) };
}

// ------------------------------------------------------------------ prato do dia

export type DailyDish = { date: string; name: string; description: string; priceCents: number; qty: number; soldManual: number };
export const DAILY_ID = "prato-do-dia";
export const DAILY_SECTION = "Cardápio de hoje";

/** O prato só vale no dia em que foi cadastrado. */
export const dailyActive = (d: DailyDish | null | undefined, todayKey: string): DailyDish | null => (d && d.date === todayKey ? d : null);

/** Quantas porções restam: total menos as baixas manuais e as vendidas pelo app. */
export const dailyRemaining = (d: DailyDish, orderedQty: number) => Math.max(0, d.qty - d.soldManual - Math.max(0, orderedQty));

export const dailyAsItem = (d: DailyDish): FoodItem => ({ id: DAILY_ID, section: DAILY_SECTION, name: d.name, description: d.description, priceCents: d.priceCents });

/** Porções de um item já pedidas pelo app desde `sinceMs` (pedido cancelado não conta). */
export function orderedQty(orders: { storeId: string; createdAt: number; cancelledAt?: number; lines: { itemId: string; qty: number }[] }[], storeId: string, itemId: string, sinceMs: number): number {
  return orders.filter((o) => o.storeId === storeId && o.createdAt >= sinceMs && !o.cancelledAt).reduce((t, o) => t + o.lines.filter((l) => l.itemId === itemId).reduce((n, l) => n + l.qty, 0), 0);
}

/** Texto do selo: "Restam 7", "Última porção", "Esgotou". */
export function dailyBadge(remaining: number): string {
  return remaining <= 0 ? "Esgotou" : remaining === 1 ? "Última porção" : `Restam ${remaining}`;
}

// ------------------------------------------------------------------ leitura segura do localStorage

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const price = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1 && (v as number) <= MAX_PRICE_CENTS;
const strs = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length <= 80).slice(0, max) : []);

export function sanitizeMenuEdits(raw: unknown): MenuEdits {
  if (!isObj(raw)) return { ...EMPTY_MENU };
  const items: MenuEdits["items"] = {};
  if (isObj(raw.items)) {
    for (const [id, v] of Object.entries(raw.items).slice(0, 300)) {
      if (!isObj(v)) continue;
      const ed: ItemEdit = {};
      if (price(v.priceCents)) ed.priceCents = v.priceCents;
      if (typeof v.description === "string") ed.description = v.description.slice(0, 200);
      items[id] = ed;
    }
  }
  const custom: FoodItem[] = [];
  if (Array.isArray(raw.custom)) {
    for (const c of raw.custom.slice(0, 30)) {
      if (isObj(c) && typeof c.id === "string" && typeof c.section === "string" && typeof c.name === "string" && c.name.trim() && price(c.priceCents) && typeof c.description === "string") {
        custom.push({ id: c.id.slice(0, 40), section: c.section.slice(0, 40) || "Outros", name: c.name.slice(0, 60), description: c.description.slice(0, 200), priceCents: c.priceCents });
      }
    }
  }
  return { items, custom, order: strs(raw.order, 400), sectionOrder: strs(raw.sectionOrder, 40) };
}

export function sanitizeDaily(raw: unknown): DailyDish | null {
  if (!isObj(raw) || typeof raw.date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(raw.date) || typeof raw.name !== "string" || !raw.name.trim() || !price(raw.priceCents)) return null;
  const qty = Number.isInteger(raw.qty) ? (raw.qty as number) : 0, sold = Number.isInteger(raw.soldManual) ? (raw.soldManual as number) : 0;
  if (qty < 1 || qty > 999 || sold < 0 || sold > 999) return null;
  return { date: raw.date, name: raw.name.slice(0, 60), description: typeof raw.description === "string" ? raw.description.slice(0, 200) : "", priceCents: raw.priceCents, qty, soldManual: sold };
}
