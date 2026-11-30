import { describe, expect, it } from "vitest";
import { FOOD_STORES } from "@/shared/food/demo-data";
import { analyze, demoHistory, demoOrdersForDay, insight, topByCents, topByQty } from "@/shared/food/history";
import { DAILY_ID, dailyActive, dailyAsItem, dailyBadge, dailyRemaining, EMPTY_MENU, effectiveMenu, moveItem, moveSection, sanitizeDaily, sanitizeMenuEdits } from "@/shared/food/partner-menu";
import { nextOrderNumber, sanitizePanelOrders, seedPanelOrders } from "@/shared/food/partner-orders";

const store = FOOD_STORES.find((s) => s.id === "forno-da-serra")!;

describe("Orbi Food: histórico fictício do painel do vendedor", () => {
  it("o mesmo dia da mesma loja gera sempre os mesmos pedidos", () => {
    const a = demoOrdersForDay(store, "2026-11-20"), b = demoOrdersForDay(store, "2026-11-20");
    expect(a).toEqual(b);
    expect(a.length).toBeGreaterThan(10);
    expect(demoOrdersForDay(store, "2026-11-21")).not.toEqual(a);
    expect(demoOrdersForDay(FOOD_STORES[1], "2026-11-20")).not.toEqual(a);
  });
  it("valores consistentes: horário no dia, ordem crescente, bruto = soma das linhas", () => {
    const day = demoOrdersForDay(store, "2026-11-20");
    const start = Date.parse("2026-11-20T00:00:00-03:00");
    for (const o of day) {
      expect(o.atMs).toBeGreaterThanOrEqual(start);
      expect(o.atMs).toBeLessThan(start + 86_400_000);
      expect(o.grossCents).toBe(o.lines.reduce((s, l) => s + l.cents, 0));
      expect(o.grossCents).toBeGreaterThan(0);
    }
    expect(day.map((o) => o.atMs)).toEqual([...day.map((o) => o.atMs)].sort((x, y) => x - y));
  });
  it("loja só de retirada nunca tem pedido de entrega", () => {
    const pickupOnly = FOOD_STORES.find((s) => s.deliveryFeeCents === null)!;
    expect(demoOrdersForDay(pickupOnly, "2026-11-20").every((o) => o.fulfillment === "pickup")).toBe(true);
  });
  it("período, análise, mais vendidos e a frase de pico", () => {
    const { dayKeys, orders } = demoHistory(store, "2026-11-29", 30);
    expect(dayKeys).toHaveLength(30);
    expect(dayKeys[29]).toBe("2026-11-29");
    const a = analyze(orders, dayKeys);
    expect(a.count).toBe(orders.length);
    expect(a.ticketCents).toBe(Math.round(a.grossCents / a.count));
    expect(a.heat.flat().reduce((s, n) => s + n, 0)).toBe(a.count);
    const q = topByQty(a, 5), c = topByCents(a, 5);
    expect(q).toHaveLength(5);
    expect(q[0].qty).toBeGreaterThanOrEqual(q[4].qty);
    expect(c[0].cents).toBeGreaterThanOrEqual(c[4].cents);
    const text = insight(a)!;
    expect(text).toMatch(/^Seu pico é (domingo|segunda|terça|quarta|quinta|sexta|sábado), \d{1,2}h às \d{1,2}h\.$/);
    // pizzaria: o pico é no fim de semana, à noite
    expect(text).toMatch(/sexta|sábado/);
    expect(insight(analyze([], dayKeys))).toBeNull();
  });
});

describe("Orbi Food: cardápio editado no painel", () => {
  const base = store.menu;
  it("sem edições devolve o cardápio, agrupado por categoria", () => {
    expect(effectiveMenu(base, EMPTY_MENU).map((i) => i.id)).toEqual(base.map((i) => i.id));
  });
  it("aplica preço e descrição, acrescenta itens novos e reordena", () => {
    const e = { ...EMPTY_MENU, items: { marg: { priceCents: 5900, description: "Nova" } }, custom: [{ id: "x1", section: "Bebidas", name: "Cerveja", description: "", priceCents: 1200 }] };
    const m = effectiveMenu(base, e);
    expect(m.find((i) => i.id === "marg")).toMatchObject({ priceCents: 5900, description: "Nova" });
    expect(m.filter((i) => i.section === "Bebidas").map((i) => i.id)).toEqual(["refri", "suco", "x1"]);
    const up = moveItem(base, e, "x1", -1);
    expect(effectiveMenu(base, up).filter((i) => i.section === "Bebidas").map((i) => i.id)).toEqual(["refri", "x1", "suco"]);
    expect(moveItem(base, e, "refri", -1)).toBe(e); // já é o primeiro
    const sec = moveSection(base, EMPTY_MENU, "Bebidas", -1);
    expect([...new Set(effectiveMenu(base, sec).map((i) => i.section))]).toEqual(["Pizzas grandes", "Bebidas", "Doces"]);
  });
  it("descarta o que veio quebrado", () => {
    const e = sanitizeMenuEdits({ items: { a: { priceCents: -5, description: 7 }, b: { priceCents: 1000 } }, custom: [{ id: "c", name: "", section: "x", priceCents: 100, description: "" }, "lixo"], order: ["a", 3] });
    expect(e.items.a).toEqual({});
    expect(e.items.b).toEqual({ priceCents: 1000 });
    expect(e.custom).toHaveLength(0);
    expect(e.order).toEqual(["a"]);
    expect(sanitizeMenuEdits(null)).toEqual(EMPTY_MENU);
  });
});

describe("Orbi Food: prato do dia", () => {
  const d = { date: "2026-11-25", name: "Feijoada", description: "Com couve", priceCents: 2500, qty: 10, soldManual: 2 };
  it("vale só no dia, conta o que restou e vira um item da loja", () => {
    expect(dailyActive(d, "2026-11-25")).toBe(d);
    expect(dailyActive(d, "2026-11-26")).toBeNull();
    expect(dailyRemaining(d, 3)).toBe(5);
    expect(dailyRemaining(d, 99)).toBe(0);
    expect(dailyBadge(5)).toBe("Restam 5");
    expect(dailyBadge(1)).toBe("Última porção");
    expect(dailyBadge(0)).toBe("Esgotou");
    expect(dailyAsItem(d)).toMatchObject({ id: DAILY_ID, section: "Cardápio de hoje", priceCents: 2500 });
  });
  it("recusa dados inválidos", () => {
    expect(sanitizeDaily(d)).toEqual(d);
    expect(sanitizeDaily({ ...d, qty: 0 })).toBeNull();
    expect(sanitizeDaily({ ...d, priceCents: 0 })).toBeNull();
    expect(sanitizeDaily({ ...d, date: "hoje" })).toBeNull();
    expect(sanitizeDaily(null)).toBeNull();
  });
});

describe("Orbi Food: pedidos simulados do painel", () => {
  it("sementes, próximo número e leitura segura", () => {
    const seed = seedPanelOrders("forno-da-serra", 1_000_000);
    expect(seed.map((o) => o.code)).toEqual(["F4207", "F4214", "F4221"]);
    expect(nextOrderNumber(seed, "forno-da-serra")).toBe(10);
    expect(nextOrderNumber([...seed, { ...seed[0], id: "forno-da-serra-14" }], "forno-da-serra")).toBe(15);
    expect(sanitizePanelOrders(JSON.parse(JSON.stringify(seed)))).toHaveLength(3);
    expect(sanitizePanelOrders([{ id: 1 }, null, "x"])).toEqual([]);
    expect(sanitizePanelOrders("x")).toBeNull();
  });
});
