"use client";
import { Note } from "@/frontend/components/ui";
import { ORBI_FOOD_BPS } from "@/shared/food/demo-data";
import { brl } from "@/shared/pricing";
import type { PartnerCtx } from "./ctx";
import { money0, Segmented, Stat, Title } from "./bits";
import { todayStats } from "./stats";

const LOOK = {
  open: { label: "ABERTA", box: "bg-[color-mix(in_srgb,var(--ok)_14%,transparent)] text-ok", dot: "bg-[var(--ok)]" },
  closed: { label: "FECHADA", box: "bg-surface-2 text-ink", dot: "bg-[var(--muted)]" },
  paused: { label: "PAUSADA", box: "bg-[color-mix(in_srgb,var(--warn)_16%,transparent)] text-warn", dot: "bg-[var(--warn)]" },
} as const;

/** Início: situação da loja (selo grande + abrir/fechar + modo) e os números de hoje. */
export function TodayTab({ ctx }: { ctx: PartnerCtx }) {
  const { status, config, act, shop, store } = ctx;
  const look = LOOK[status.state];
  const t = todayStats(ctx);
  const waiting = ctx.orders.filter((o) => o.status === "pending").length;
  const pct = (ORBI_FOOD_BPS / 100).toLocaleString("pt-BR");

  return (
    <div className="space-y-5">
      <Title sub={store.name}>Hoje</Title>

      <section aria-label="Situação da loja" className={`rounded-3xl p-5 ${look.box}`} data-testid="store-status">
        <div className="flex items-center gap-3">
          <span className={`size-4 shrink-0 rounded-full ${look.dot}`} aria-hidden="true" />
          <p className="text-4xl font-extrabold tracking-tight" data-testid="status-label">{look.label}</p>
        </div>
        <p className="mt-2 font-semibold" data-testid="status-text">
          {status.state === "paused" && ctx.config.pause ? `${status.text} · ${ctx.config.pause.reason}` : status.text}
        </p>
        {status.warning && <p role="alert" className="mt-2 rounded-xl bg-[var(--surface)] px-3 py-2 text-sm font-semibold text-warn" data-testid="status-warning">{status.warning}</p>}
        <div className="mt-4 flex flex-wrap gap-2">
          {status.state === "paused"
            ? <button type="button" className="btn btn-primary" onClick={act.endPause}>Encerrar pausa</button>
            : status.state === "open"
              ? <button type="button" className="btn btn-primary" onClick={act.close}>Fechar a loja</button>
              : <button type="button" className="btn btn-primary" onClick={act.open}>Abrir a loja</button>}
          {status.state !== "paused" && <button type="button" className="btn btn-soft" onClick={() => ctx.go("horarios")}>Pausar…</button>}
        </div>
      </section>

      <section aria-label="Modo de funcionamento" className="card space-y-3 p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div><p className="font-semibold">Modo</p><p className="text-sm text-muted">{config.mode === "auto" ? "Automático: abre e fecha sozinho pelo seu horário." : "Manual: só muda quando você abrir ou fechar."}</p></div>
          <Segmented label="Modo" value={config.mode} onChange={act.setMode} options={[{ id: "auto", label: "Automático" }, { id: "manual", label: "Manual" }]} />
        </div>
      </section>

      {waiting > 0 && (
        <button type="button" onClick={() => ctx.go("pedidos")} className="flex min-h-14 w-full items-center justify-between rounded-2xl bg-[var(--primary)] px-4 py-3 text-left font-semibold text-white">
          <span>{waiting} {waiting === 1 ? "pedido esperando" : "pedidos esperando"} resposta</span><span aria-hidden="true">Ver →</span>
        </button>
      )}

      <section aria-label="Números de hoje" className="space-y-2">
        <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat label="Pedidos de hoje" value={String(t.count)} testId="today-orders" />
          <Stat label="Faturamento" value={money0(t.grossCents)} testId="today-gross" />
          <Stat label="Ticket médio" value={brl(t.ticketCents)} />
          <Stat label="Você recebe" value={money0(t.netCents)} hint={`${pct}% tudo incluído`} testId="today-net" />
        </div>
        <p className="text-xs text-muted">Dados fictícios da demonstração. Você recebe = faturamento menos a comissão de {pct}% (pagamento online incluso, sem mensalidade).</p>
      </section>

      <section aria-label="Preparo" className="card p-4">
        <p className="font-semibold">Tempo de preparo mostrado ao cliente</p>
        <p className="text-sm text-muted" data-testid="eta-text">{store.etaMin + shop.busyExtra} a {store.etaMax + shop.busyExtra} min{shop.busyExtra ? ` (+${shop.busyExtra} min porque você está cheio)` : ""}</p>
        <button type="button" className="mt-2 min-h-11 text-sm font-semibold text-brand" onClick={() => ctx.go("pedidos")}>Ajustar em Pedidos</button>
      </section>
      <Note>Pedido mínimo da loja: {brl(store.minOrderCents)}.</Note>
    </div>
  );
}
