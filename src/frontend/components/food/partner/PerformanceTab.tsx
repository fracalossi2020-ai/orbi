"use client";
import { useMemo, useState } from "react";
import { Badge } from "@/frontend/components/ui";
import { analyze, insight, topByCents, topByQty } from "@/shared/food/history";
import { brt } from "@/shared/food/store-status";
import { brl } from "@/shared/pricing";
import type { PartnerCtx } from "./ctx";
import { HeatMap, RankBars, WeekdayBars } from "./charts";
import { money0, Segmented, Stat, Title } from "./bits";
import { historyFor } from "./stats";

/** Desempenho: mais vendidos, dias da semana, horários e a frase do pico. Histórico fictício com semente fixa. */
export function PerformanceTab({ ctx }: { ctx: PartnerCtx }) {
  const [days, setDays] = useState<7 | 30>(30);
  const day = brt(ctx.now).dayKey;
  const a = useMemo(() => { const h = historyFor(ctx.store, day, days); return analyze(h.orders, h.dayKeys); }, [ctx.store, day, days]);
  const phrase = insight(a);
  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <Title sub={ctx.store.name}>Desempenho</Title>
        <Badge tone="warn">Dados fictícios</Badge>
      </div>
      <Segmented label="Período" value={days} onChange={setDays} options={[{ id: 7, label: "7 dias" }, { id: 30, label: "30 dias" }]} />

      {phrase && <p className="rounded-2xl bg-tint px-4 py-3 text-lg font-bold" data-testid="insight">{phrase}</p>}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <Stat label="Pedidos" value={String(a.count)} />
        <Stat label="Faturamento" value={money0(a.grossCents)} />
        <div className="col-span-2 sm:col-span-1"><Stat label="Ticket médio" value={brl(a.ticketCents)} /></div>
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section aria-label="Mais vendidos por quantidade" className="card space-y-3 p-4">
          <h2 className="font-bold">Mais vendidos (quantidade)</h2>
          <RankBars label="Top 5 por quantidade" rows={topByQty(a).map((i) => ({ name: i.name, value: i.qty, text: `${i.qty} un.` }))} />
        </section>
        <section aria-label="Mais vendidos por valor" className="card space-y-3 p-4">
          <h2 className="font-bold">Mais vendidos (R$)</h2>
          <RankBars label="Top 5 por valor" rows={topByCents(a).map((i) => ({ name: i.name, value: i.cents, text: brl(i.cents) }))} />
        </section>
      </div>

      <section aria-label="Vendas por dia da semana" className="card space-y-2 p-4">
        <h2 className="font-bold">Vendas por dia da semana</h2>
        <p className="text-sm text-muted">Média de faturamento em cada dia, nos últimos {days} dias.</p>
        <WeekdayBars values={a.weekdayAvgCents} />
      </section>

      <section aria-label="Vendas por hora" className="card space-y-2 p-4">
        <h2 className="font-bold">Quando seus clientes pedem</h2>
        <p className="text-sm text-muted">Quanto mais forte a cor, mais pedidos naquele dia e hora.</p>
        <HeatMap heat={a.heat} />
      </section>
      <p className="text-xs text-muted">Histórico inventado para a demonstração: nenhum número aqui é de uma loja real.</p>
    </div>
  );
}
