import type { ReactNode } from "react";

export function Stat({ label, value, hint, testId }: { label: string; value: string; hint?: string; testId?: string }) {
  return (
    <div className="card p-4">
      <p className="text-sm text-muted">{label}</p>
      <p className="mt-1 break-words text-xl font-bold tabular-nums sm:text-2xl" data-testid={testId}>{value}</p>
      {hint && <p className="mt-0.5 text-xs text-muted">{hint}</p>}
    </div>
  );
}

export function Title({ children, sub }: { children: ReactNode; sub?: string }) {
  return <div><h1 className="display text-2xl">{children}</h1>{sub && <p className="mt-1 text-sm text-muted">{sub}</p>}</div>;
}

/** Interruptor acessível (role switch), 44 px de altura de toque. */
export function Switch({ on, onChange, label }: { on: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={() => onChange(!on)}
      className={`relative h-8 w-14 shrink-0 rounded-full transition-colors ${on ? "bg-[var(--primary)]" : "bg-line"}`}>
      <span className={`absolute top-1 size-6 rounded-full bg-white transition-all ${on ? "left-7" : "left-1"}`} />
    </button>
  );
}

/** Grupo de botões de escolha única. */
export function Segmented<T extends string | number>({ value, options, onChange, label }: { value: T; options: { id: T; label: string }[]; onChange: (v: T) => void; label: string }) {
  return (
    <div role="radiogroup" aria-label={label} className="inline-flex flex-wrap gap-1 rounded-2xl bg-surface-2 p-1">
      {options.map((o) => (
        <button key={String(o.id)} type="button" role="radio" aria-checked={value === o.id} onClick={() => onChange(o.id)}
          className={`min-h-11 rounded-xl px-4 text-sm font-semibold ${value === o.id ? "bg-ink text-bg" : "text-ink"}`}>{o.label}</button>
      ))}
    </div>
  );
}

/** "R$ 33.592" (sem centavos), para cartões estreitos. */
export const money0 = (cents: number) => `R$ ${Math.round(cents / 100).toLocaleString("pt-BR")}`;
export const pad = (n: number) => String(n).padStart(2, "0");
/** "25/11 12:30" no horário de Brasília. */
export function stamp(ms: number) {
  const d = new Date(ms - 3 * 3_600_000);
  return `${pad(d.getUTCDate())}/${pad(d.getUTCMonth() + 1)} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
export function clock(ms: number) {
  const d = new Date(ms - 3 * 3_600_000);
  return `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}
