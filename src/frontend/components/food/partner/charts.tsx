import { WEEKDAYS, WEEKDAYS_SHORT } from "@/shared/food/store-status";
import { brl } from "@/shared/pricing";

/** Gráficos em SVG próprio (sem biblioteca), com a paleta Orbi (variáveis do tema) e texto alternativo. */

/** Barras: faturamento médio por dia da semana. */
export function WeekdayBars({ values }: { values: number[] }) {
  const max = Math.max(1, ...values);
  const W = 7 * 52, H = 170, base = 140, top = 22;
  const alt = `Faturamento médio por dia da semana: ${values.map((v, i) => `${WEEKDAYS[i]} ${brl(v)}`).join("; ")}.`;
  const best = values.indexOf(Math.max(...values));
  return (
    <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={alt} className="mx-auto h-auto w-full max-w-xl" data-testid="chart-weekday">
      <line x1="0" x2={W} y1={base} y2={base} stroke="var(--line)" />
      {values.map((v, i) => {
        const h = Math.round(((base - top) * v) / max);
        const x = i * 52 + 8;
        return (
          <g key={i}>
            <rect x={x} y={base - h} width="36" height={h} rx="6" fill="var(--primary)" opacity={i === best ? 1 : 0.55}><title>{`${WEEKDAYS[i]}: ${brl(v)}`}</title></rect>
            <text x={x + 18} y={base - h - 6} textAnchor="middle" fontSize="11" fontWeight="700" fill="var(--ink)">R$ {Math.round(v / 100).toLocaleString("pt-BR")}</text>
            <text x={x + 18} y={base + 18} textAnchor="middle" fontSize="12" fontWeight="600" fill="var(--muted)">{WEEKDAYS_SHORT[i]}</text>
          </g>
        );
      })}
    </svg>
  );
}

/** Mapa de calor 7 x 24: pedidos por dia da semana e hora. */
export function HeatMap({ heat }: { heat: number[][] }) {
  const max = Math.max(1, ...heat.flat());
  const cell = 22, left = 34, topPad = 18;
  const W = left + 24 * cell, H = topPad + 7 * cell;
  let best = { d: 0, h: 0, v: -1 };
  heat.forEach((row, d) => row.forEach((v, h) => { if (v > best.v) best = { d, h, v }; }));
  const alt = `Mapa de calor de pedidos por dia da semana e hora. O horário mais cheio é ${WEEKDAYS[best.d]}, ${best.h}h, com ${best.v} pedidos no período.`;
  return (
    <div className="-mx-1 overflow-x-auto px-1" tabIndex={0} aria-label="Mapa de calor, role para o lado para ver todas as horas">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={alt} className="h-auto w-full min-w-[520px]" data-testid="chart-heat">
        {Array.from({ length: 24 }, (_, h) => h % 3 === 0 && <text key={h} x={left + h * cell + cell / 2} y={12} textAnchor="middle" fontSize="11" fill="var(--muted)">{h}h</text>)}
        {heat.map((row, d) => (
          <g key={d}>
            <text x={left - 6} y={topPad + d * cell + cell / 2 + 4} textAnchor="end" fontSize="11" fontWeight="600" fill="var(--muted)">{WEEKDAYS_SHORT[d]}</text>
            {row.map((v, h) => (
              <rect key={h} x={left + h * cell + 1} y={topPad + d * cell + 1} width={cell - 2} height={cell - 2} rx="4" fill={v ? "var(--primary)" : "var(--surface-2)"} opacity={v ? 0.12 + 0.88 * (v / max) : 1}>
                <title>{`${WEEKDAYS[d]}, ${h}h: ${v} ${v === 1 ? "pedido" : "pedidos"}`}</title>
              </rect>
            ))}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** Lista com barra horizontal (mais vendidos). */
export function RankBars({ rows, label }: { rows: { name: string; value: number; text: string }[]; label: string }) {
  const max = Math.max(1, ...rows.map((r) => r.value));
  return (
    <ol aria-label={label} className="space-y-3">
      {rows.map((r, i) => (
        <li key={r.name}>
          <div className="flex items-baseline justify-between gap-3 text-sm"><span className="min-w-0 truncate font-semibold">{i + 1}. {r.name}</span><span className="shrink-0 tabular-nums text-muted">{r.text}</span></div>
          <div className="mt-1 h-2 overflow-hidden rounded-full bg-surface-2" aria-hidden="true"><div className="h-full rounded-full bg-[var(--primary)]" style={{ width: `${Math.max(4, (r.value / max) * 100)}%` }} /></div>
        </li>
      ))}
    </ol>
  );
}
