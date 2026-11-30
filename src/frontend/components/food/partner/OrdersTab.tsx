"use client";
import { useEffect, useMemo, useState } from "react";
import { Badge, Note } from "@/frontend/components/ui";
import { commissionBpsFor } from "@/shared/food/demo-data";
import { actionLabel, delayAlert, isFinal, nextStatus, STATUS_LABEL } from "@/shared/food/order-state";
import { BOARD_COLUMNS, type PanelOrder } from "@/shared/food/partner-orders";
import { quoteOrder } from "@/shared/food/pricing";
import type { FoodStatus } from "@/shared/food/types";
import { brl } from "@/shared/pricing";
import type { PartnerCtx } from "./ctx";
import { Segmented, Switch, Title } from "./bits";

const tone = (s: FoodStatus) => (s === "pending" ? "warn" : s === "cancelled" ? "danger" : isFinal(s) ? "ok" : "brand") as "warn" | "danger" | "ok" | "brand";

function OrderCard({ o, ctx }: { o: PanelOrder; ctx: PartnerCtx }) {
  const q = quoteOrder(o.lines, o.fulfillment, ctx.store.deliveryFeeCents, commissionBpsFor(o.fulfillment));
  const late = delayAlert(o.status, ctx.now - o.since);
  const label = actionLabel(o.status, o.fulfillment);
  const done = isFinal(o.status);
  return (
    <li className={`card space-y-2 p-4 ${o.fresh ? "ring-2 ring-[var(--primary)]" : ""} ${late ? "ring-2 ring-[var(--warn)]" : ""}`} data-testid={`order-${o.code}`}>
      <div className="space-y-1.5">
        <div className="flex flex-wrap items-center justify-between gap-x-2 gap-y-1"><p className="font-bold">{o.code}</p><Badge tone={tone(o.status)}>{o.status === "pending" ? "Aguardando você" : STATUS_LABEL[o.status]}</Badge></div>
        <p className="text-sm text-muted">{o.customer} · {o.fulfillment === "delivery" ? "Entrega" : "Retirada no balcão"}</p>
      </div>
      <p className="text-sm">{o.lines.map((l) => `${l.qty}x ${l.name}`).join(", ")}</p>
      <p className="text-sm text-muted">Total {brl(q.totalCents)} · você recebe {brl(q.storeNetCents)}</p>
      {late && <p role="alert" className="rounded-xl bg-[color-mix(in_srgb,var(--warn)_14%,transparent)] px-3 py-2 text-sm font-semibold text-warn">Atraso: {late.text}</p>}
      {!done && (
        <div className="flex gap-2 pt-1">
          {label && <button type="button" className="btn btn-primary min-w-0 flex-1" onClick={() => ctx.act.advance(o.id, nextStatus(o.status, o.fulfillment)!)}>{label}</button>}
          {o.status === "pending" && <button type="button" className="btn btn-ghost" onClick={() => ctx.act.advance(o.id, "cancelled")}>Recusar</button>}
        </div>
      )}
    </li>
  );
}

/** Tela larga (colunas)? Só uma das duas versões vai para a página, para não duplicar os pedidos no DOM. */
function useWide() {
  const [wide, setWide] = useState(false);
  useEffect(() => {
    const m = matchMedia("(min-width: 1024px)");
    const on = () => setWide(m.matches);
    on();
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  return wide;
}

/** Pedidos: colunas no computador, lista com filtro no celular. Pedidos simulados chegam sozinhos. */
export function OrdersTab({ ctx }: { ctx: PartnerCtx }) {
  const { orders, shop, store, act } = ctx;
  const [filter, setFilter] = useState<string>("novos");
  const wide = useWide();
  const cols = useMemo(() => BOARD_COLUMNS.map((c) => ({ ...c, items: orders.filter((o) => c.statuses.includes(o.status)) })), [orders]);
  const current = cols.find((c) => c.id === filter) ?? cols[0];

  const list = (items: PanelOrder[], empty: string) => items.length
    ? <ul className="space-y-3">{items.map((o) => <OrderCard key={o.id} o={o} ctx={ctx} />)}</ul>
    : <p className="rounded-2xl bg-surface-2 px-4 py-6 text-center text-sm text-muted">{empty}</p>;

  return (
    <div className="space-y-5">
      <Title sub="Os pedidos novos são simulados: um chega a cada minuto.">Pedidos</Title>

      <section aria-label="Preparo e avisos" className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><p className="font-semibold">Estou cheio</p><p className="text-sm text-muted" data-testid="busy-text">Preparo mostrado: {store.etaMin + shop.busyExtra} a {store.etaMax + shop.busyExtra} min</p></div>
          <Segmented label="Tempo extra de preparo" value={shop.busyExtra} onChange={act.setBusy} options={[{ id: 0, label: "Normal" }, { id: 10, label: "+10 min" }, { id: 20, label: "+20 min" }]} />
        </div>
        <div className="flex items-center justify-between gap-3 border-t border-line pt-3">
          <div><p className="font-semibold">Som de pedido novo</p><p className="text-sm text-muted">Um aviso sonoro quando chegar pedido.</p></div>
          <Switch on={shop.sound} onChange={act.setSound} label="Som de pedido novo" />
        </div>
        <button type="button" className="btn btn-soft w-full sm:w-auto" onClick={act.simulateOrder} data-testid="simulate-order">Simular um pedido novo</button>
      </section>

      {/* Celular: filtro + lista */}
      {!wide && <div className="space-y-3">
        <div role="tablist" aria-label="Filtrar pedidos" className="-mx-4 flex gap-2 overflow-x-auto px-4 [scrollbar-width:none]">
          {cols.map((c) => (
            <button key={c.id} type="button" role="tab" aria-selected={current.id === c.id} onClick={() => setFilter(c.id)}
              className={`min-h-11 shrink-0 rounded-full px-4 text-sm font-semibold ${current.id === c.id ? "bg-ink text-bg" : "bg-surface-2"}`}>{c.label} ({c.items.length})</button>
          ))}
        </div>
        {list(current.items, "Nenhum pedido aqui. Os novos aparecem com um aviso.")}
      </div>}

      {/* Computador: colunas */}
      {wide && <div className="grid grid-cols-3 items-start gap-4">
        {cols.slice(0, 3).map((c) => (
          <section key={c.id} aria-label={c.label} className="space-y-3">
            <h2 className="text-sm font-bold text-muted">{c.label} ({c.items.length})</h2>
            {list(c.items, "Vazio")}
          </section>
        ))}
      </div>}
      {wide && cols[3].items.length > 0 && (
        <section aria-label="Concluídos" className="space-y-3"><h2 className="text-sm font-bold text-muted">Concluídos ({cols[3].items.length})</h2>{list(cols[3].items, "Vazio")}</section>
      )}
      {orders.length === 0 && <Note>Nenhum pedido ainda.</Note>}
    </div>
  );
}
