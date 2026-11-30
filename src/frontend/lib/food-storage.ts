"use client";
import { useCallback, useEffect, useState } from "react";
import type { CartLine, FoodCityId, Fulfillment, PaymentChoice, Turn } from "@/shared/food/types";
import type { FoodQuote } from "@/shared/food/pricing";
import { EMPTY_MENU, sanitizeDaily, sanitizeMenuEdits, type DailyDish, type MenuEdits } from "@/shared/food/partner-menu";
import { sanitizePanelOrders, type PanelOrder } from "@/shared/food/partner-orders";
import { defaultConfig, sanitizeConfig, type StoreConfig } from "@/shared/food/store-status";
import type { FoodStore } from "@/shared/food/types";

/**
 * Estado do Orbi Food (demonstração) no aparelho: carrinhos (um por loja), pedidos simulados e os ajustes do painel da loja.
 * Tudo em localStorage, sempre com try/catch (modo privado, cota cheia ou JSON quebrado não podem derrubar a tela).
 * Não há banco nem API de escrita: nada sai do aparelho.
 */
export type FoodOrder = {
  id: string; code: string; storeId: string; storeName: string; lines: CartLine[];
  fulfillment: Fulfillment; payment: PaymentChoice; address: string | null; quote: FoodQuote;
  createdAt: number; cancelledAt?: number;
};
export type FoodState = {
  carts: Record<string, CartLine[]>;
  orders: FoodOrder[];
  /** Horários simples de versões antigas do painel (hoje valem só como ponto de partida da grade da semana). */
  turns: Record<string, Turn[]>;
  /** Itens esgotados no painel do vendedor, por loja (aparecem em cinza na loja do cliente). */
  off: Record<string, string[]>;
  /** Ajustes do painel do vendedor (/parceiro), por loja. */
  shops: Record<string, ShopState>;
  /** Lojas favoritas (ids) e itens favoritos ("lojaId:itemId"). */
  favStores: string[];
  favItems: string[];
  /** Avaliação do pedido (1 a 5 estrelas e comentário), por id do pedido. */
  reviews: Record<string, FoodReview>;
  /** Reclamações da loja, por id do pedido. */
  complaints: Record<string, FoodComplaint>;
  /** Última cidade escolhida na aba Food. */
  city: FoodCityId | null;
};
export type ShopLog = { at: number; by: string; text: string };
export type ShopState = {
  /** null: usa o horário padrão da loja. */
  config: StoreConfig | null;
  log: ShopLog[];
  menu: MenuEdits;
  daily: DailyDish | null;
  /** Minutos a mais no preparo ("estou cheio"). */
  busyExtra: 0 | 10 | 20;
  sound: boolean;
  /** Pedidos simulados do painel; null até o primeiro acesso. */
  orders: PanelOrder[] | null;
};
export const EMPTY_SHOP: ShopState = { config: null, log: [], menu: EMPTY_MENU, daily: null, busyExtra: 0, sound: false, orders: null };

export type FoodReview = { stars: number; comment: string; at: number };
export type FoodComplaint = { reason: string; text: string; at: number };

export const COMPLAINT_REASONS = ["Pedido atrasou", "Item faltando ou errado", "Qualidade da comida", "Atendimento da loja", "Cobrança diferente", "Outro motivo"] as const;

const KEY = "orbi-food-v1";
const EMPTY: FoodState = { carts: {}, orders: [], turns: {}, off: {}, shops: {}, favStores: [], favItems: [], reviews: {}, complaints: {}, city: null };
const CITY_IDS: FoodCityId[] = ["ipatinga", "fabriciano", "timoteo"];
const strings = (v: unknown, max: number) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, max) : []);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isLine = (l: unknown): l is CartLine =>
  isObj(l) && typeof l.key === "string" && typeof l.itemId === "string" && typeof l.name === "string" && Number.isInteger(l.baseCents) && Number.isInteger(l.qty)
  && (l.qty as number) >= 1 && (l.qty as number) <= 20 && Array.isArray(l.options)
  && l.options.every((o) => isObj(o) && typeof o.label === "string" && Number.isInteger(o.extraCents) && typeof o.groupId === "string" && typeof o.optionId === "string");
const isTurn = (t: unknown): t is Turn => isObj(t) && typeof t.open === "string" && typeof t.close === "string";
const isOrder = (o: unknown): o is FoodOrder =>
  isObj(o) && typeof o.id === "string" && typeof o.code === "string" && typeof o.storeId === "string" && typeof o.storeName === "string"
  && Array.isArray(o.lines) && o.lines.every(isLine) && (o.fulfillment === "pickup" || o.fulfillment === "delivery") && (o.payment === "pix" || o.payment === "cash")
  && isObj(o.quote) && typeof o.createdAt === "number";

/** Lê e limpa: o que estiver fora do formato é descartado em vez de quebrar a tela. */
export function readFoodState(): FoodState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "null");
    if (!isObj(raw)) return { ...EMPTY };
    const carts: FoodState["carts"] = {};
    if (isObj(raw.carts)) for (const [k, v] of Object.entries(raw.carts)) if (Array.isArray(v)) { const lines = v.filter(isLine); if (lines.length) carts[k] = lines; }
    const turns: FoodState["turns"] = {};
    if (isObj(raw.turns)) for (const [k, v] of Object.entries(raw.turns)) if (Array.isArray(v) && v.every(isTurn)) turns[k] = v;
    const off: FoodState["off"] = {};
    if (isObj(raw.off)) for (const [k, v] of Object.entries(raw.off)) if (Array.isArray(v)) off[k] = v.filter((x): x is string => typeof x === "string");
    const shops: FoodState["shops"] = {};
    if (isObj(raw.shops)) {
      for (const [k, v] of Object.entries(raw.shops).slice(0, 20)) {
        if (!isObj(v)) continue;
        const log = Array.isArray(v.log) ? v.log.filter((l): l is ShopLog => isObj(l) && Number.isFinite(l.at) && typeof l.by === "string" && typeof l.text === "string").slice(0, 40).map((l) => ({ at: l.at, by: l.by.slice(0, 40), text: l.text.slice(0, 120) })) : [];
        shops[k] = {
          config: v.config ? sanitizeConfig(v.config, turns[k] ?? []) : null, log, menu: sanitizeMenuEdits(v.menu), daily: sanitizeDaily(v.daily),
          busyExtra: v.busyExtra === 10 || v.busyExtra === 20 ? v.busyExtra : 0, sound: v.sound === true, orders: sanitizePanelOrders(v.orders),
        };
      }
    }
    const reviews: FoodState["reviews"] = {};
    if (isObj(raw.reviews)) for (const [k, v] of Object.entries(raw.reviews)) if (isObj(v) && Number.isInteger(v.stars) && (v.stars as number) >= 1 && (v.stars as number) <= 5 && typeof v.comment === "string") reviews[k] = { stars: v.stars as number, comment: v.comment.slice(0, 500), at: Number(v.at) || 0 };
    const complaints: FoodState["complaints"] = {};
    if (isObj(raw.complaints)) for (const [k, v] of Object.entries(raw.complaints)) if (isObj(v) && typeof v.reason === "string" && typeof v.text === "string") complaints[k] = { reason: v.reason.slice(0, 80), text: v.text.slice(0, 1000), at: Number(v.at) || 0 };
    const city = CITY_IDS.find((c) => c === raw.city) ?? null;
    return { carts, orders: Array.isArray(raw.orders) ? raw.orders.filter(isOrder).slice(0, 20) : [], turns, off, shops, favStores: strings(raw.favStores, 100), favItems: strings(raw.favItems, 300), reviews, complaints, city };
  } catch { return { ...EMPTY }; }
}

function writeFoodState(s: FoodState) {
  try { localStorage.setItem(KEY, JSON.stringify(s)); } catch { /* sem armazenamento: o estado vale só nesta tela */ }
}

/** Estado do Food no aparelho. `state` é null até montar (o servidor não conhece o localStorage). */
export function useFoodState() {
  const [state, setState] = useState<FoodState | null>(null);
  useEffect(() => { setState(readFoodState()); }, []);
  // Lê de novo antes de gravar: duas telas abertas não pisam uma na outra.
  const update = useCallback((fn: (s: FoodState) => FoodState) => {
    const next = fn(readFoodState());
    writeFoodState(next);
    setState(next);
  }, []);
  return { state, update };
}

/** Relógio em ms, atualizado a cada `everyMs`; null até montar (evita diferença entre servidor e navegador). */
export function useNow(everyMs = 1000) {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

export function newOrderId() {
  try { return crypto.randomUUID(); } catch { return `o${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`; }
}
export const newOrderCode = () => `F${Math.floor(1000 + Math.random() * 9000)}`;

export const shopOf = (s: FoodState | null, storeId: string): ShopState => s?.shops[storeId] ?? EMPTY_SHOP;

/** Horário de funcionamento da loja: o do painel, ou o padrão dela (mesmo turno todos os dias). */
export const configOf = (s: FoodState | null, store: Pick<FoodStore, "id" | "turns">): StoreConfig =>
  s?.shops[store.id]?.config ?? defaultConfig(s?.turns[store.id] ?? store.turns);

/** Grava um pedaço do estado da loja (lê de novo antes, como o resto). */
export const patchShop = (update: (fn: (s: FoodState) => FoodState) => void, storeId: string, fn: (shop: ShopState) => ShopState) =>
  update((s) => ({ ...s, shops: { ...s.shops, [storeId]: fn(s.shops[storeId] ?? EMPTY_SHOP) } }));
