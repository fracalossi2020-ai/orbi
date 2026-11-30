"use client";
import { useState } from "react";
import { Badge, ErrorNote } from "@/frontend/components/ui";
import { patchShop } from "@/frontend/lib/food-storage";
import { parseReais } from "@/shared/food/calculator";
import { brt, dayStartMs } from "@/shared/food/store-status";
import { dailyActive, dailyBadge, dailyRemaining, DAILY_ID, effectiveMenu, MAX_PRICE_CENTS, moveItem, moveSection, orderedQty } from "@/shared/food/partner-menu";
import type { FoodItem } from "@/shared/food/types";
import { brl } from "@/shared/pricing";
import type { PartnerCtx } from "./ctx";
import { Switch, Title } from "./bits";

const reais = (cents: number) => (cents / 100).toLocaleString("pt-BR", { minimumFractionDigits: 2, useGrouping: false });
const priceOk = (c: number | null): c is number => c !== null && Number.isInteger(c) && c >= 1 && c <= MAX_PRICE_CENTS;

function DailyCard({ ctx }: { ctx: PartnerCtx }) {
  const { shop, store, state, now, update } = ctx;
  const today = brt(now).dayKey;
  const d = dailyActive(shop.daily, today);
  const [name, setName] = useState(""), [desc, setDesc] = useState(""), [price, setPrice] = useState(""), [qty, setQty] = useState("20");
  const [err, setErr] = useState("");
  const patch = (fn: (d: NonNullable<typeof shop.daily>) => typeof shop.daily) => patchShop(update, store.id, (sh) => (sh.daily ? { ...sh, daily: fn(sh.daily) } : sh));
  const ordered = d ? orderedQty(state.orders, store.id, DAILY_ID, dayStartMs(today)) : 0;
  const left = d ? dailyRemaining(d, ordered) : 0;

  const publish = () => {
    const p = parseReais(price), q = Number(qty.replace(/\D/g, ""));
    if (!name.trim()) return setErr("Dê um nome ao prato do dia.");
    if (!priceOk(p)) return setErr("Informe um preço válido, por exemplo 25,00.");
    if (!Number.isInteger(q) || q < 1 || q > 999) return setErr("Informe quantas porções (1 a 999).");
    setErr("");
    patchShop(update, store.id, (sh) => ({ ...sh, daily: { date: today, name: name.trim().slice(0, 60), description: desc.trim().slice(0, 200), priceCents: p, qty: q, soldManual: 0 } }));
    setName(""); setDesc(""); setPrice("");
  };

  return (
    <section aria-label="Cardápio do dia" className="card space-y-3 p-4" data-testid="daily-card">
      <div className="flex items-center justify-between gap-2"><h2 className="font-bold">Cardápio do dia</h2><Badge tone="brand">Marmitaria</Badge></div>
      {d ? (
        <>
          <div>
            <p className="font-semibold" data-testid="daily-name">{d.name} · {brl(d.priceCents)}</p>
            <p className="text-sm text-muted">{d.description || "Sem descrição."}</p>
            <p className="mt-1 text-lg font-bold" data-testid="daily-left">{dailyBadge(left)}</p>
            <p className="text-xs text-muted">{d.qty} porções no total{ordered ? ` · ${ordered} pedidas pelo app` : ""}{d.soldManual ? ` · ${d.soldManual} com baixa manual` : ""}</p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button type="button" className="btn btn-soft min-w-0 flex-1" disabled={left <= 0} onClick={() => patch((x) => ({ ...x, soldManual: x.soldManual + 1 }))}>Dar baixa em 1 porção</button>
            <button type="button" className="btn btn-soft min-w-0 flex-1" onClick={() => patch((x) => ({ ...x, qty: Math.min(999, x.qty + 5) }))}>+5 porções</button>
            <button type="button" className="btn btn-soft min-w-0 flex-1" disabled={left <= 0} onClick={() => patch((x) => ({ ...x, soldManual: Math.max(0, x.qty - ordered) }))}>Esgotou</button>
            <button type="button" className="btn btn-ghost min-w-0 flex-1" onClick={() => patchShop(update, store.id, (sh) => ({ ...sh, daily: null }))}>Tirar do cardápio</button>
          </div>
        </>
      ) : (
        <>
          <p className="text-sm text-muted">Publique o prato do dia e quantas porções tem. O cliente vê &quot;Restam N&quot; e &quot;Esgotou&quot; na sua loja.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm font-semibold sm:col-span-2">Prato do dia<input className="input mt-1" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} placeholder="Feijoada completa" aria-label="Prato do dia" /></label>
            <label className="block text-sm font-semibold sm:col-span-2">Descrição<input className="input mt-1" value={desc} maxLength={200} onChange={(e) => setDesc(e.target.value)} placeholder="Com arroz, couve e farofa" aria-label="Descrição do prato do dia" /></label>
            <label className="block text-sm font-semibold">Preço (R$)<input className="input mt-1" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} placeholder="25,00" aria-label="Preço do prato do dia" /></label>
            <label className="block text-sm font-semibold">Porções<input className="input mt-1" inputMode="numeric" value={qty} onChange={(e) => setQty(e.target.value)} aria-label="Quantidade de porções" /></label>
          </div>
          <ErrorNote>{err}</ErrorNote>
          <button type="button" className="btn btn-primary w-full sm:w-auto" onClick={publish}>Publicar prato do dia</button>
        </>
      )}
    </section>
  );
}

function ItemRow({ ctx, item, first, last }: { ctx: PartnerCtx; item: FoodItem; first: boolean; last: boolean }) {
  const { store, shop, state, update } = ctx;
  const soldOut = (state.off[store.id] ?? []).includes(item.id);
  const [edit, setEdit] = useState(false);
  const [price, setPrice] = useState(reais(item.priceCents)), [desc, setDesc] = useState(item.description);
  const [err, setErr] = useState("");
  const toggle = () => update((s) => { const cur = new Set(s.off[store.id] ?? []); if (cur.has(item.id)) cur.delete(item.id); else cur.add(item.id); return { ...s, off: { ...s.off, [store.id]: [...cur] } }; });
  const move = (dir: -1 | 1) => patchShop(update, store.id, (sh) => ({ ...sh, menu: moveItem(store.menu, sh.menu, item.id, dir) }));
  const save = () => {
    const p = parseReais(price);
    if (!priceOk(p)) return setErr("Informe um preço válido, por exemplo 25,00.");
    setErr("");
    const isCustom = shop.menu.custom.some((c) => c.id === item.id);
    patchShop(update, store.id, (sh) => ({
      ...sh, menu: { ...sh.menu, items: { ...sh.menu.items, [item.id]: { priceCents: p, description: desc.trim().slice(0, 200) } }, custom: isCustom ? sh.menu.custom.map((c) => (c.id === item.id ? { ...c, priceCents: p, description: desc.trim().slice(0, 200) } : c)) : sh.menu.custom },
    }));
    setEdit(false);
  };
  const arrow = "grid size-11 place-items-center rounded-full bg-surface-2 text-base font-bold disabled:opacity-30";
  return (
    <li className="space-y-3 px-4 py-3" data-testid={`menu-item-${item.id}`}>
      <div className="flex items-center gap-2">
        <span className={`min-w-0 flex-1 ${soldOut ? "opacity-60" : ""}`}>
          <span className="block font-semibold">{item.name}{soldOut && <span className="ml-2 rounded-md bg-surface-2 px-1.5 py-0.5 align-middle text-xs font-semibold text-muted">Esgotado</span>}</span>
          <span className="text-sm text-muted">{brl(item.priceCents)}</span>
        </span>
        <button type="button" className={arrow} aria-label={`Subir ${item.name}`} disabled={first} onClick={() => move(-1)}>↑</button>
        <button type="button" className={arrow} aria-label={`Descer ${item.name}`} disabled={last} onClick={() => move(1)}>↓</button>
      </div>
      <div className="flex items-center justify-between gap-3">
        <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
          <Switch on={soldOut} onChange={toggle} label={`Esgotado: ${item.name}`} />Esgotado
        </label>
        <button type="button" className="min-h-11 text-sm font-semibold text-brand" aria-expanded={edit} onClick={() => setEdit(!edit)}>{edit ? "Fechar" : "Editar"}</button>
      </div>
      {edit && (
        <div className="space-y-3 rounded-2xl bg-surface-2 p-3">
          <label className="block text-sm font-semibold">Preço (R$)<input className="input mt-1 bg-surface" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} aria-label={`Preço de ${item.name}`} /></label>
          <label className="block text-sm font-semibold">Descrição<textarea className="input mt-1 min-h-20 bg-surface" value={desc} maxLength={200} onChange={(e) => setDesc(e.target.value)} aria-label={`Descrição de ${item.name}`} /></label>
          <ErrorNote>{err}</ErrorNote>
          <button type="button" className="btn btn-primary w-full" onClick={save}>Salvar item</button>
        </div>
      )}
    </li>
  );
}

function NewItem({ ctx, sections }: { ctx: PartnerCtx; sections: string[] }) {
  const { store, update } = ctx;
  const [open, setOpen] = useState(false);
  const [name, setName] = useState(""), [section, setSection] = useState(""), [price, setPrice] = useState(""), [desc, setDesc] = useState("");
  const [err, setErr] = useState("");
  const add = () => {
    const p = parseReais(price);
    if (!name.trim()) return setErr("Dê um nome ao item.");
    if (!priceOk(p)) return setErr("Informe um preço válido, por exemplo 25,00.");
    setErr("");
    const id = `n${Date.now().toString(36)}`;
    patchShop(update, store.id, (sh) => ({ ...sh, menu: { ...sh.menu, custom: [...sh.menu.custom, { id, section: section.trim().slice(0, 40) || "Outros", name: name.trim().slice(0, 60), description: desc.trim().slice(0, 200), priceCents: p }].slice(-30) } }));
    setName(""); setPrice(""); setDesc(""); setOpen(false);
  };
  if (!open) return <button type="button" className="btn btn-soft w-full sm:w-auto" onClick={() => setOpen(true)}>+ Novo item</button>;
  return (
    <section aria-label="Novo item" className="card space-y-3 p-4">
      <h2 className="font-bold">Novo item</h2>
      <label className="block text-sm font-semibold">Nome<input className="input mt-1" value={name} maxLength={60} onChange={(e) => setName(e.target.value)} aria-label="Nome do novo item" /></label>
      <label className="block text-sm font-semibold">Categoria
        <input className="input mt-1" list="categorias-loja" value={section} maxLength={40} onChange={(e) => setSection(e.target.value)} placeholder="Escolha ou crie uma" aria-label="Categoria do novo item" />
        <datalist id="categorias-loja">{sections.map((s) => <option key={s} value={s} />)}</datalist>
      </label>
      <label className="block text-sm font-semibold">Preço (R$)<input className="input mt-1" inputMode="decimal" value={price} onChange={(e) => setPrice(e.target.value)} aria-label="Preço do novo item" /></label>
      <label className="block text-sm font-semibold">Descrição<input className="input mt-1" value={desc} maxLength={200} onChange={(e) => setDesc(e.target.value)} aria-label="Descrição do novo item" /></label>
      <ErrorNote>{err}</ErrorNote>
      <div className="flex gap-2"><button type="button" className="btn btn-ghost" onClick={() => setOpen(false)}>Cancelar</button><button type="button" className="btn btn-primary flex-1" onClick={add}>Adicionar item</button></div>
    </section>
  );
}

/** Cardápio: prato do dia, categorias e itens (preço, descrição, esgotado e ordem). */
export function MenuTab({ ctx }: { ctx: PartnerCtx }) {
  const { store, shop, update } = ctx;
  const menu = effectiveMenu(store.menu, shop.menu);
  const sections = [...new Set(menu.map((i) => i.section))];
  const moveSec = (s: string, dir: -1 | 1) => patchShop(update, store.id, (sh) => ({ ...sh, menu: moveSection(store.menu, sh.menu, s, dir) }));
  const arrow = "grid size-11 place-items-center rounded-full bg-surface-2 text-base font-bold disabled:opacity-30";
  return (
    <div className="space-y-5">
      <Title sub="Mudou aqui, muda na loja do cliente (neste aparelho, na demonstração).">Cardápio</Title>
      <DailyCard ctx={ctx} />
      {sections.map((s, si) => {
        const items = menu.filter((i) => i.section === s);
        return (
          <section key={s} aria-label={s} className="space-y-2">
            <div className="flex items-center gap-2">
              <h2 className="min-w-0 flex-1 text-lg font-bold">{s}</h2>
              <button type="button" className={arrow} aria-label={`Subir categoria ${s}`} disabled={si === 0} onClick={() => moveSec(s, -1)}>↑</button>
              <button type="button" className={arrow} aria-label={`Descer categoria ${s}`} disabled={si === sections.length - 1} onClick={() => moveSec(s, 1)}>↓</button>
            </div>
            <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface">
              {items.map((i, k) => <ItemRow key={i.id} ctx={ctx} item={i} first={k === 0} last={k === items.length - 1} />)}
            </ul>
          </section>
        );
      })}
      <NewItem ctx={ctx} sections={sections} />
    </div>
  );
}
