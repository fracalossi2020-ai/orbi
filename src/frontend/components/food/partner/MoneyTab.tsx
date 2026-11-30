"use client";
import { useMemo } from "react";
import { Badge, Note } from "@/frontend/components/ui";
import { FoodCalculator } from "@/frontend/components/food/FoodCalculator";
import { InterestButton } from "@/frontend/components/food/InterestButton";
import { ORBI_FOOD_BPS } from "@/shared/food/demo-data";
import { commissionCents, subtotalCents } from "@/shared/food/pricing";
import { brt } from "@/shared/food/store-status";
import { brl } from "@/shared/pricing";
import type { PartnerCtx } from "./ctx";
import { money0, stamp, Stat, Title } from "./bits";
import { historyFor, moneyOf } from "./stats";

type Row = { id: string; code: string; at: number; gross: number };
const pct = (ORBI_FOOD_BPS / 100).toLocaleString("pt-BR");

/** Seu dinheiro: extrato por pedido (bruto, comissão, líquido), repasse a definir e a calculadora iFood x Orbi. */
export function MoneyTab({ ctx }: { ctx: PartnerCtx }) {
  const day = brt(ctx.now).dayKey;
  const month = useMemo(() => { const h = historyFor(ctx.store, day, 30); return { count: h.orders.length, gross: h.orders.reduce((s, o) => s + o.grossCents, 0) }; }, [ctx.store, day]);
  const rows = useMemo(() => {
    const h = historyFor(ctx.store, day, 7).orders.filter((o) => o.atMs <= ctx.now).map<Row>((o) => ({ id: o.id, code: o.code, at: o.atMs, gross: o.grossCents }));
    const live = ctx.orders.filter((o) => o.status !== "cancelled").map<Row>((o) => ({ id: o.id, code: o.code, at: o.createdAt, gross: subtotalCents(o.lines) }));
    return [...live, ...h].sort((a, b) => b.at - a.at);
  }, [ctx.store, ctx.orders, ctx.now, day]);
  const total = moneyOf(rows.length, rows.reduce((s, r) => s + r.gross, 0));

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3"><Title sub={ctx.store.name}>Seu dinheiro</Title><Badge tone="warn">Dados fictícios</Badge></div>

      <p className="rounded-2xl bg-tint px-4 py-3 font-semibold" data-testid="no-discount">Nenhum desconto é tirado de você sem você criar. Cupom e promoção só existem se você criar.</p>

      <section aria-label="Resumo dos últimos 7 dias" className="space-y-2">
        <h2 className="font-bold">Últimos 7 dias</h2>
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Pedidos" value={String(total.count)} />
          <Stat label="Vendas (bruto)" value={money0(total.grossCents)} testId="money-gross" />
          <Stat label={`Comissão Orbi ${pct}%`} value={money0(total.commissionCents)} hint="Pagamento online incluso" />
          <Stat label="Você recebe" value={money0(total.netCents)} testId="money-net" />
        </div>
      </section>

      <section aria-label="Repasse" className="card space-y-1 p-4">
        <h2 className="font-bold">Repasse</h2>
        <p className="text-sm" data-testid="payout">Prazo de repasse: <strong>a definir</strong>.</p>
        <p className="text-sm text-muted">Ainda não prometemos um dia de pagamento. Quando o Orbi Food abrir na sua cidade, o prazo fica combinado no contrato, por escrito.</p>
      </section>

      <section aria-label="Extrato por pedido" className="space-y-2">
        <h2 className="font-bold">Extrato por pedido</h2>
        <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface" data-testid="statement">
          {rows.slice(0, 20).map((r) => {
            const c = commissionCents(r.gross, ORBI_FOOD_BPS);
            return (
              <li key={r.id} className="px-4 py-3 text-sm">
                <p className="flex justify-between gap-2"><span className="font-semibold">{r.code}</span><span className="text-muted tabular-nums">{stamp(r.at)}</span></p>
                <dl className="mt-1 grid grid-cols-3 gap-2">
                  <div><dt className="text-xs text-muted">Bruto</dt><dd className="font-semibold tabular-nums">{brl(r.gross)}</dd></div>
                  <div><dt className="text-xs text-muted">Comissão {pct}%</dt><dd className="font-semibold tabular-nums">- {brl(c)}</dd></div>
                  <div><dt className="text-xs text-muted">Você recebe</dt><dd className="font-bold tabular-nums">{brl(r.gross - c)}</dd></div>
                </dl>
              </li>
            );
          })}
        </ul>
        <p className="text-xs text-muted">Mostrando os 20 mais recentes. Bruto = valor dos itens; a taxa de entrega da loja com entrega própria fica toda com você.</p>
      </section>

      <section aria-label="Quanto sobra" className="space-y-3">
        <h2 className="font-bold">iFood x Orbi Food, em reais por mês</h2>
        <p className="text-sm text-muted">Já preenchido com os pedidos e o ticket médio dos últimos 30 dias (fictícios). Troque pelos seus números.</p>
        <FoodCalculator key={ctx.store.id} initialOrders={month.count} initialTicketCents={month.count ? Math.round(month.gross / month.count) : 4500} />
      </section>
      <InterestButton />
      <Note>Orbi Food na demonstração: nenhum valor aqui é pago ou cobrado de verdade.</Note>
    </div>
  );
}
