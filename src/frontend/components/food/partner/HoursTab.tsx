"use client";
import { useState } from "react";
import { Badge } from "@/frontend/components/ui";
import { turnError } from "@/shared/food/hours";
import { addDays, brt, PAUSE_REASONS, WEEKDAYS, dayStartMs, type DayException, type PauseOption } from "@/shared/food/store-status";
import type { Turn } from "@/shared/food/types";
import type { PartnerCtx } from "./ctx";
import { Segmented, stamp, Title } from "./bits";

const dateLabel = (key: string) => { const [y, m, d] = key.split("-"); return `${d}/${m}/${y} (${WEEKDAYS[brt(dayStartMs(key) + 12 * 3_600_000).weekday]})`; };
const NEW_TURN: Turn[] = [{ open: "11:00", close: "14:00" }, { open: "18:00", close: "22:00" }, { open: "22:00", close: "23:00" }];

function TurnInputs({ t, label, onChange, onRemove }: { t: Turn; label: string; onChange: (p: Partial<Turn>) => void; onRemove?: () => void }) {
  const err = turnError(t);
  return (
    <div>
      <div className="flex items-end gap-2">
        <label className="block min-w-0 flex-1 text-sm font-semibold">Abre<input type="time" className="input mt-1" value={t.open} onChange={(e) => onChange({ open: e.target.value })} aria-label={`${label}, abre`} /></label>
        <label className="block min-w-0 flex-1 text-sm font-semibold">Fecha<input type="time" className="input mt-1" value={t.close} onChange={(e) => onChange({ close: e.target.value })} aria-label={`${label}, fecha`} /></label>
        {onRemove && <button type="button" className="grid size-12 shrink-0 place-items-center rounded-full text-lg font-bold text-danger" aria-label={`Remover ${label}`} onClick={onRemove}>×</button>}
      </div>
      {err && <p role="alert" className="mt-1 text-sm font-medium text-danger">{err}</p>}
    </div>
  );
}

/** Horários e status: grade da semana, exceções, pausa e o histórico de quem abriu e fechou. */
export function HoursTab({ ctx, userName }: { ctx: PartnerCtx; userName: string }) {
  const { config, status, act, shop, now } = ctx;
  const [draft, setDraft] = useState<Turn[][] | null>(null);
  const [saved, setSaved] = useState(false);
  const week = draft ?? config.week;
  const invalid = week.some((d) => d.some((t) => turnError(t)));
  const editDay = (i: number, fn: (d: Turn[]) => Turn[]) => { setSaved(false); setDraft(week.map((d, j) => (j === i ? fn(d) : d))); };

  const today = brt(now).dayKey;
  const [exDate, setExDate] = useState(addDays(today, 1));
  const [exLabel, setExLabel] = useState("Feriado");
  const [exClosed, setExClosed] = useState(true);
  const [exTurn, setExTurn] = useState<Turn>({ open: "12:00", close: "15:00" });
  const exOk = /^\d{4}-\d{2}-\d{2}$/.test(exDate) && exDate >= today && (exClosed || !turnError(exTurn));
  const saveExceptions = (list: DayException[], text: string) => act.saveConfig({ ...config, exceptions: list.sort((a, b) => a.date.localeCompare(b.date)) }, text);
  const addException = (e: DayException) => saveExceptions([...config.exceptions.filter((x) => x.date !== e.date), e], `${e.closed ? "Fechado" : "Horário especial"} em ${dateLabel(e.date).slice(0, 5)}: ${e.label || "exceção"}`);

  const [reason, setReason] = useState<string>(PAUSE_REASONS[0]);
  const pauseBtn = (label: string, option: PauseOption) => <button key={label} type="button" className="btn btn-soft min-w-0 flex-1" onClick={() => act.pause(reason, option)}>{label}</button>;

  return (
    <div className="space-y-6">
      <Title sub="O modo Automático abre e fecha a loja sozinho por estes horários (horário de Brasília).">Horários e status</Title>

      <section aria-label="Situação atual" className="card flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="space-y-1"><p className="flex items-center gap-2 font-semibold">Agora: <Badge tone={status.state === "open" ? "ok" : status.state === "paused" ? "warn" : "neutral"}>{status.state === "open" ? "Aberta" : status.state === "paused" ? "Pausada" : "Fechada"}</Badge></p><p className="text-sm text-muted">{status.text}</p></div>
        <Segmented label="Modo" value={config.mode} onChange={act.setMode} options={[{ id: "auto", label: "Automático" }, { id: "manual", label: "Manual" }]} />
      </section>

      <section aria-label="Pausa" className="card space-y-3 p-4">
        <h2 className="font-bold">Pausar por um tempo</h2>
        {status.state === "paused" && config.pause ? (
          <div className="space-y-2">
            <p className="text-sm" data-testid="pause-info">{status.text}. Motivo: {config.pause.reason}.</p>
            <button type="button" className="btn btn-primary" onClick={act.endPause}>Encerrar pausa</button>
          </div>
        ) : (
          <>
            <label className="block text-sm font-semibold">Motivo
              <select className="input mt-1" value={reason} onChange={(e) => setReason(e.target.value)} aria-label="Motivo da pausa">{PAUSE_REASONS.map((r) => <option key={r}>{r}</option>)}</select>
            </label>
            <div className="flex flex-wrap gap-2" role="group" aria-label="Duração da pausa">
              {pauseBtn("15 min", 15)}{pauseBtn("30 min", 30)}{pauseBtn("60 min", 60)}{pauseBtn("Até o próximo turno", "next-turn")}
            </div>
            <p className="text-xs text-muted">Durante a pausa o cliente vê a loja pausada e não consegue pedir.</p>
          </>
        )}
      </section>

      <section aria-label="Horário da semana" className="space-y-3">
        <h2 className="font-bold">Horário da semana</h2>
        <ul className="space-y-3">
          {week.map((turns, i) => (
            <li key={i} className="card space-y-3 p-4" data-testid={`day-${i}`}>
              <div className="flex items-center justify-between gap-2">
                <p className="font-semibold capitalize">{WEEKDAYS[i]}</p>
                {turns.length === 0 && <Badge>Fechado</Badge>}
              </div>
              {turns.map((t, k) => (
                <TurnInputs key={k} t={t} label={`${WEEKDAYS[i]}, turno ${k + 1}`} onChange={(p) => editDay(i, (d) => d.map((x, j) => (j === k ? { ...x, ...p } : x)))} onRemove={() => editDay(i, (d) => d.filter((_, j) => j !== k))} />
              ))}
              <div className="flex flex-wrap gap-2">
                {turns.length < 3 && <button type="button" className="min-h-11 text-sm font-semibold text-brand" onClick={() => editDay(i, (d) => [...d, { ...NEW_TURN[d.length] }])}>+ Adicionar turno{turns.length === 0 ? "" : ` (${turns.length === 1 ? "jantar" : "outro"})`}</button>}
                {turns.length > 0 && <button type="button" className="min-h-11 text-sm font-semibold text-muted" onClick={() => { setSaved(false); setDraft(week.map(() => turns.map((t) => ({ ...t })))); }}>Copiar para todos os dias</button>}
              </div>
            </li>
          ))}
        </ul>
        <div className="flex gap-2">
          <button type="button" className="btn btn-ghost" disabled={!draft} onClick={() => setDraft(null)}>Descartar</button>
          <button type="button" className="btn btn-primary flex-1" disabled={!draft || invalid} onClick={() => { act.saveConfig({ ...config, week }, "Atualizou os horários da semana"); setDraft(null); setSaved(true); }}>Salvar horários</button>
        </div>
        {saved && <p role="status" className="text-sm font-semibold text-ok">Horários salvos neste aparelho.</p>}
      </section>

      <section aria-label="Exceções" className="space-y-3">
        <h2 className="font-bold">Feriados e dias especiais</h2>
        <button type="button" className="btn btn-soft w-full sm:w-auto" onClick={() => addException({ date: today, label: "Fechado hoje", closed: true, turns: [] })}>Fechado hoje</button>
        <div className="card space-y-3 p-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <label className="block text-sm font-semibold">Data<input type="date" className="input mt-1" value={exDate} min={today} onChange={(e) => setExDate(e.target.value)} aria-label="Data da exceção" /></label>
            <label className="block text-sm font-semibold">Motivo<input className="input mt-1" value={exLabel} maxLength={40} onChange={(e) => setExLabel(e.target.value)} aria-label="Motivo da exceção" /></label>
          </div>
          <label className="flex min-h-11 items-center gap-3 text-sm font-semibold"><input type="checkbox" className="size-5 accent-[var(--primary)]" checked={exClosed} onChange={(e) => setExClosed(e.target.checked)} />Fechado o dia todo</label>
          {!exClosed && <TurnInputs t={exTurn} label="Horário especial" onChange={(p) => setExTurn({ ...exTurn, ...p })} />}
          <button type="button" className="btn btn-primary w-full sm:w-auto" disabled={!exOk} onClick={() => addException({ date: exDate, label: exLabel.trim(), closed: exClosed, turns: exClosed ? [] : [exTurn] })}>Adicionar exceção</button>
        </div>
        {config.exceptions.length > 0 && (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface" aria-label="Exceções cadastradas">
            {config.exceptions.map((e) => (
              <li key={e.date} className="flex min-h-14 items-center gap-3 px-4 py-2 text-sm">
                <span className="min-w-0 flex-1"><span className="block font-semibold">{dateLabel(e.date)}</span><span className="text-muted">{e.label || "Exceção"} · {e.closed ? "fechado" : e.turns.map((t) => `${t.open} às ${t.close}`).join(" e ")}</span></span>
                <button type="button" className="min-h-11 shrink-0 font-semibold text-danger" aria-label={`Remover exceção de ${dateLabel(e.date)}`} onClick={() => saveExceptions(config.exceptions.filter((x) => x.date !== e.date), `Removeu a exceção de ${dateLabel(e.date).slice(0, 5)}`)}>Remover</button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Histórico" className="space-y-3">
        <h2 className="font-bold">Quem abriu e fechou</h2>
        {shop.log.length === 0 ? <p className="rounded-2xl bg-surface-2 px-4 py-4 text-sm text-muted">Nada registrado ainda. Cada vez que você abrir, fechar ou pausar, aparece aqui com o nome e a hora.</p> : (
          <ul className="divide-y divide-line overflow-hidden rounded-2xl border border-line bg-surface" data-testid="shop-log">
            {shop.log.slice(0, 15).map((l, i) => <li key={i} className="flex gap-3 px-4 py-3 text-sm"><span className="shrink-0 tabular-nums text-muted">{stamp(l.at)}</span><span className="min-w-0"><span className="font-semibold">{l.by || userName}</span> · {l.text}</span></li>)}
          </ul>
        )}
      </section>
    </div>
  );
}
