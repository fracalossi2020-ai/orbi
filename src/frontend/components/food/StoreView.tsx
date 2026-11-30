"use client";
import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { Badge, Empty, Note } from "@/frontend/components/ui";
import { Icon } from "@/frontend/components/Icon";
import { BackLink, BottomBar, FoodArt, Stepper } from "@/frontend/components/food/parts";
import { HeartButton } from "@/frontend/components/food/FoodUi";
import { configOf, shopOf, useFoodState, useNow } from "@/frontend/lib/food-storage";
import { categoryLabel, storeById } from "@/shared/food/demo-data";
import { analyze, demoHistory, topByQty } from "@/shared/food/history";
import { dailyActive, dailyAsItem, dailyBadge, dailyRemaining, DAILY_ID, DAILY_SECTION, effectiveMenu, orderedQty } from "@/shared/food/partner-menu";
import { brt, dayStartMs, storeStatus } from "@/shared/food/store-status";
import { addLine, buildLine, itemCount, selectionErrors, subtotalCents } from "@/shared/food/pricing";
import type { FoodItem, OptionGroup } from "@/shared/food/types";
import { brl } from "@/shared/pricing";

/** Folha inferior do item: opcionais (escolha única ou múltipla, obrigatório, preço extra) e quantidade. */
function ItemSheet({ item, canOrder, onClose, onAdd }: { item: FoodItem; canOrder: boolean; onClose: () => void; onAdd: (sel: Record<string, string[]>, qty: number) => void }) {
  const [sel, setSel] = useState<Record<string, string[]>>({});
  const [qty, setQty] = useState(1);
  const [tried, setTried] = useState(false);
  const errors = selectionErrors(item, sel);
  const line = buildLine(item, sel, qty);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [onClose]);

  const pick = (g: OptionGroup, id: string) => setSel((s) => {
    const cur = s[g.id] ?? [];
    if (g.max === 1) return { ...s, [g.id]: cur[0] === id && !g.required ? [] : [id] };
    return { ...s, [g.id]: cur.includes(id) ? cur.filter((x) => x !== id) : cur.length < g.max ? [...cur, id] : cur };
  });

  return (
    <div className="fixed inset-0 z-[60]" role="dialog" aria-modal="true" aria-label={item.name} data-testid="item-sheet">
      <button type="button" aria-label="Fechar" className="absolute inset-0 bg-black/45" onClick={onClose} tabIndex={-1} />
      <div className="absolute inset-x-0 bottom-0 mx-auto flex max-h-[90svh] max-w-lg flex-col rounded-t-3xl bg-surface md:bottom-8 md:rounded-3xl">
        <div className="flex items-start gap-3 px-5 pt-5">
          <div className="min-w-0 flex-1">
            <h2 className="display text-xl">{item.name}</h2>
            <p className="mt-1 text-sm text-muted">{item.description}</p>
            <p className="mt-2 font-semibold">{brl(item.priceCents)}</p>
          </div>
          <button type="button" onClick={onClose} aria-label="Fechar" className="grid size-11 shrink-0 place-items-center rounded-full bg-surface-2"><Icon name="close" size={20} /></button>
        </div>

        <div className="flex-1 space-y-5 overflow-y-auto px-5 py-5">
          {(item.groups ?? []).map((g) => {
            const cur = sel[g.id] ?? [];
            const full = g.max > 1 && cur.length >= g.max;
            return (
              <fieldset key={g.id}>
                <legend className="mb-2 flex w-full items-center justify-between gap-2 font-semibold">
                  <span>{g.label}</span>
                  <Badge tone="neutral">{g.required ? "Obrigatório" : g.max > 1 ? `Até ${g.max}` : "Opcional"}</Badge>
                </legend>
                <div className="divide-y divide-line rounded-2xl bg-surface-2">
                  {g.options.map((o) => {
                    const on = cur.includes(o.id);
                    return (
                      <label key={o.id} className={`flex min-h-12 cursor-pointer items-center gap-3 px-4 py-2 ${full && !on ? "opacity-50" : ""}`}>
                        <input type={g.max === 1 && g.required ? "radio" : "checkbox"} name={g.id} className="size-5 accent-[var(--primary)]" checked={on}
                          disabled={full && !on} onChange={() => pick(g, o.id)} />
                        <span className="flex-1">{o.label}</span>
                        {o.extraCents > 0 && <span className="text-sm text-muted">+ {brl(o.extraCents)}</span>}
                      </label>
                    );
                  })}
                </div>
                {tried && errors[g.id] && <p role="alert" className="mt-1.5 text-sm font-medium text-danger">{errors[g.id]}</p>}
              </fieldset>
            );
          })}
        </div>

        <div className="flex items-center gap-3 border-t border-line px-5 pt-3 pb-[calc(0.75rem+env(safe-area-inset-bottom))]">
          <Stepper qty={qty} onChange={(n) => setQty(Math.min(20, Math.max(1, n)))} label="Quantidade" />
          <button type="button" className="btn btn-primary min-w-0 flex-1" disabled={!canOrder}
            onClick={() => { if (!line) { setTried(true); return; } onAdd(sel, qty); }}>
            Adicionar · {brl(line ? line.baseCents * qty + line.options.reduce((s, o) => s + o.extraCents, 0) * qty : item.priceCents * qty)}
          </button>
        </div>
      </div>
    </div>
  );
}

const norm = (t: string) => t.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const anchor = (t: string) => `sec-${norm(t).replace(/[^a-z0-9]+/g, "-")}`;

/** Linha de um item: esgotado fica em cinza (não some) e não abre. */
function ItemRow({ item, soldOut, badge, fav, onFav, onOpen }: { item: FoodItem; soldOut: boolean; badge?: string; fav: boolean; onFav: () => void; onOpen: () => void }) {
  return (
    <li className="flex items-center" data-testid={`item-${item.id}`}>
      <button type="button" onClick={onOpen} disabled={soldOut} className={`flex min-h-16 min-w-0 flex-1 items-center gap-3 py-3 pl-4 text-left ${soldOut ? "opacity-55" : "active:bg-surface-2"}`}>
        <span className="min-w-0 flex-1">
          <span className="block font-semibold">{item.name}</span>
          <span className="mt-0.5 line-clamp-2 block text-sm text-muted">{item.description}</span>
          <span className="mt-1 flex flex-wrap items-center gap-2 text-sm font-semibold">
            {brl(item.priceCents)}
            {soldOut && <span className="rounded-md bg-surface-2 px-1.5 py-0.5 text-xs font-semibold text-muted">Esgotado</span>}
            {badge && !soldOut && <span className="rounded-md bg-tint px-1.5 py-0.5 text-xs font-semibold text-brand">{badge}</span>}
          </span>
        </span>
        {!soldOut && <span aria-hidden="true" className="grid size-9 shrink-0 place-items-center rounded-full bg-surface-2 text-ink"><Icon name="plus" size={18} /></span>}
      </button>
      <HeartButton on={fav} onToggle={onFav} label={item.name} />
    </li>
  );
}

/** Tela da loja: situação (ligada ao painel do vendedor), cardápio por categoria com busca, folha do item e a barra "Ver sacola". */
export function StoreView({ storeId }: { storeId: string }) {
  const store = storeById(storeId);
  const { state, update } = useFoodState();
  const now = useNow(30000);
  const [open, setOpen] = useState<FoodItem | null>(null);
  const [added, setAdded] = useState("");
  const [q, setQ] = useState("");
  const [bar, setBar] = useState("");

  const shop = shopOf(state, storeId);
  const today = now ? brt(now).dayKey : null;
  const daily = today ? dailyActive(shop.daily, today) : null;
  const dailyLeft = daily && state && today ? dailyRemaining(daily, orderedQty(state.orders, storeId, DAILY_ID, dayStartMs(today))) : 0;
  const off = useMemo(() => new Set(state?.off[storeId] ?? []), [state, storeId]);

  const menu = useMemo(() => {
    const base = effectiveMenu(store?.menu ?? [], shop.menu);
    return daily ? [dailyAsItem(daily), ...base] : base;
  }, [store, shop.menu, daily]);
  const soldOut = (i: FoodItem) => (i.id === DAILY_ID ? dailyLeft <= 0 : off.has(i.id));

  const sections = useMemo(() => {
    const t = norm(q.trim());
    const m = new Map<string, FoodItem[]>();
    for (const i of menu) if (!t || norm(i.name).includes(t) || norm(i.description).includes(t)) m.set(i.section, [...(m.get(i.section) ?? []), i]);
    return [...m.entries()];
  }, [menu, q]);

  // "Mais pedidos": os 3 itens mais vendidos do histórico fictício dos últimos 30 dias.
  const popular = useMemo(() => {
    if (!store || !today) return [];
    const h = demoHistory(store, today, 30);
    return topByQty(analyze(h.orders, h.dayKeys), 3).map((t) => menu.find((i) => i.id === t.itemId)).filter((i): i is FoodItem => !!i && i.id !== DAILY_ID);
  }, [store, today, menu]);

  if (!store) return <Empty icon="store" title="Loja não encontrada"><Link href="/passageiro/food" className="font-semibold text-brand">Voltar ao Food</Link></Empty>;

  const status = now ? storeStatus(configOf(state, store), now) : null;
  const canOrder = status ? status.state === "open" : true;
  const lines = state?.carts[store.id] ?? [];
  const count = itemCount(lines);
  const eta = `${store.etaMin + shop.busyExtra}-${store.etaMax + shop.busyExtra} min`;
  const searching = q.trim().length > 0;

  const favStore = !!state?.favStores.includes(store.id);
  const toggleStore = () => update((s) => ({ ...s, favStores: s.favStores.includes(store.id) ? s.favStores.filter((x) => x !== store.id) : [...s.favStores, store.id] }));
  const toggleItem = (id: string) => { const k = `${store.id}:${id}`; update((s) => ({ ...s, favItems: s.favItems.includes(k) ? s.favItems.filter((x) => x !== k) : [...s.favItems, k] })); };

  const add = (item: FoodItem, sel: Record<string, string[]>, qty: number) => {
    if (item.id === DAILY_ID && qty > dailyLeft) { setOpen(null); setAdded(dailyLeft <= 0 ? "O prato do dia esgotou." : `Restam só ${dailyLeft} porções do prato do dia.`); return; }
    const line = buildLine(item, sel, qty);
    if (!line) return;
    update((s) => ({ ...s, carts: { ...s.carts, [store.id]: addLine(s.carts[store.id] ?? [], line) } }));
    setOpen(null);
    setAdded(`${item.name} foi para a sacola.`);
  };
  const go = (id: string) => { setBar(id); document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" }); };
  const chips = [...(popular.length && !searching ? [["Mais pedidos", "sec-mais-pedidos"]] : []), ...sections.map(([t]) => [t, anchor(t)])];
  const tone = status?.state === "open" ? "ok" : status?.state === "paused" ? "warn" : "neutral";

  return (
    <div className={`space-y-5 ${count ? "pb-24" : ""}`}>
      <div className="flex items-center justify-between gap-3">
        <BackLink href="/passageiro/food">← Lojas</BackLink>
      </div>
      <div className="relative">
        <FoodArt store={store} className="h-44 rounded-3xl" />
        <HeartButton on={favStore} onToggle={toggleStore} label={store.name} overlay className="absolute top-2 right-2" />
      </div>
      <div>
        <h1 className="text-2xl font-semibold">{store.name}</h1>
        <p className="mt-1 text-sm text-muted">{store.blurb}</p>
        {status && <p className="mt-2" data-testid="store-open-status"><Badge tone={tone}>{status.customerText}</Badge></p>}
        <p className="mt-2 text-sm">
          {categoryLabel(store.category)} · Preparo <span data-testid="store-eta">{eta}</span> · <span className={store.deliveryFeeCents === 0 ? "font-medium text-ok" : "font-medium"}>{store.deliveryFeeCents === null ? "Só retirada" : store.deliveryFeeCents === 0 ? "Entrega grátis" : `Entrega ${brl(store.deliveryFeeCents)}`}</span>
        </p>
        <p className="mt-1 text-sm text-muted">Pedido mínimo {brl(store.minOrderCents)}</p>
      </div>
      {status && !canOrder && <Note tone="warn">{status.state === "paused" ? "Esta loja pausou os pedidos por um tempo. " : "Esta loja está fechada agora. "}Você pode ver o cardápio, mas só consegue pedir quando ela abrir.</Note>}
      <p role="status" className="sr-only">{added}</p>
      {added && /esgotou|Restam só/.test(added) && <Note tone="warn">{added}</Note>}

      <div className="sticky top-[calc(3.5rem+env(safe-area-inset-top))] z-20 -mx-4 space-y-2 border-b border-line bg-bg px-4 pt-2 pb-2" data-testid="store-bar">
        <label className="relative block"><span className="sr-only">Buscar no cardápio</span>
          <Icon name="search" size={18} className="pointer-events-none absolute top-1/2 left-3.5 -translate-y-1/2 text-muted" />
          <input type="search" className="input pl-10" placeholder={`Buscar em ${store.name}`} value={q} onChange={(e) => setQ(e.target.value)} aria-label="Buscar no cardápio" />
        </label>
        {chips.length > 1 && (
          <div className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]" role="group" aria-label="Categorias">
            {chips.map(([t, id]) => <button key={id} type="button" onClick={() => go(id)} className={`min-h-11 shrink-0 rounded-full px-4 text-sm font-semibold ${bar === id ? "bg-ink text-bg" : "bg-surface-2"}`}>{t}</button>)}
          </div>
        )}
      </div>

      {popular.length > 0 && !searching && (
        <section id="sec-mais-pedidos" aria-label="Mais pedidos" className="scroll-mt-40" data-testid="popular">
          <h2 className="mb-2 text-lg font-semibold">Mais pedidos</h2>
          <ul className="-mx-4 flex gap-3 overflow-x-auto px-4 pb-1 [scrollbar-width:none]">
            {popular.map((i) => (
              <li key={i.id} className="w-44 shrink-0">
                <button type="button" disabled={soldOut(i)} onClick={() => setOpen(i)} className={`card h-full w-full p-3 text-left ${soldOut(i) ? "opacity-55" : ""}`}>
                  <span className="line-clamp-2 block font-semibold">{i.name}</span>
                  <span className="mt-1 block text-sm text-muted">{soldOut(i) ? "Esgotado" : brl(i.priceCents)}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {sections.map(([title, items]) => (
        <section key={title} id={anchor(title)} aria-label={title} className="scroll-mt-40">
          <h2 className="mb-2 flex items-center gap-2 text-lg font-semibold">{title}{title === DAILY_SECTION && <Badge tone="brand">Hoje</Badge>}</h2>
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
            {items.map((i) => (
              <ItemRow key={i.id} item={i} soldOut={soldOut(i)} badge={i.id === DAILY_ID ? dailyBadge(dailyLeft) : undefined}
                fav={!!state?.favItems.includes(`${store.id}:${i.id}`)} onFav={() => toggleItem(i.id)} onOpen={() => setOpen(i)} />
            ))}
          </ul>
        </section>
      ))}
      {sections.length === 0 && <Empty icon="store" title={searching ? "Nada encontrado neste cardápio" : "Cardápio indisponível agora"} />}

      {open && <ItemSheet item={open} canOrder={canOrder} onClose={() => setOpen(null)} onAdd={(sel, qty) => add(open, sel, qty)} />}

      {count > 0 && (
        <BottomBar>
          <Link href={`/passageiro/food/${store.id}/sacola`} className="btn btn-primary w-full justify-between" data-testid="view-bag">
            <span>Ver sacola · {count} {count === 1 ? "item" : "itens"}</span><span>{brl(subtotalCents(lines))}</span>
          </Link>
        </BottomBar>
      )}
    </div>
  );
}
