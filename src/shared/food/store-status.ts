import { toMinutes } from "./hours";
import type { Turn } from "./types";

/**
 * Situação da loja do Orbi Food (demonstração): aberta, fechada ou pausada.
 * Precedência: pausa > manual > automático (pelo horário da semana). Tudo no horário de Brasília (sem horário de verão desde 2019,
 * então o deslocamento fixo de -3 h é exato) e puro: o relógio chega por parâmetro.
 */

export type WeekHours = Turn[][]; // 7 listas, índice 0 = domingo
export type DayException = { date: string; label: string; closed: boolean; turns: Turn[] };
export type Pause = { untilMs: number; sinceMs: number; reason: string };
export type StoreConfig = { mode: "auto" | "manual"; manualOpen: boolean; week: WeekHours; exceptions: DayException[]; pause: Pause | null };

export const WEEKDAYS = ["domingo", "segunda", "terça", "quarta", "quinta", "sexta", "sábado"] as const;
export const WEEKDAYS_SHORT = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"] as const;
export const PAUSE_REASONS = ["Cozinha cheia", "Falta de ingrediente", "Falta de entregador", "Outro motivo"] as const;

const MIN = 60_000;
const DAY = 86_400_000;
const BRT = -3 * 3_600_000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/** Dia (AAAA-MM-DD), dia da semana (0 = domingo) e minutos do dia em Brasília. */
export function brt(ms: number) {
  const d = new Date(ms + BRT);
  return { dayKey: d.toISOString().slice(0, 10), weekday: d.getUTCDay(), minutes: d.getUTCHours() * 60 + d.getUTCMinutes(), hour: d.getUTCHours() };
}

/** Meia-noite de Brasília do dia (AAAA-MM-DD), em ms. */
export const dayStartMs = (dayKey: string) => Date.parse(`${dayKey}T00:00:00-03:00`);
export const addDays = (dayKey: string, n: number) => brt(dayStartMs(dayKey) + n * DAY + 12 * 3_600_000).dayKey;

/** Mesmo horário todos os dias da semana. */
export function defaultConfig(turns: Turn[]): StoreConfig {
  return { mode: "auto", manualOpen: false, week: Array.from({ length: 7 }, () => turns.map((t) => ({ ...t }))), exceptions: [], pause: null };
}

const validTurn = (t: Turn) => { const a = toMinutes(t.open), b = toMinutes(t.close); return a !== null && b !== null && a !== b; };

function turnsFor(cfg: StoreConfig, dayKey: string, weekday: number): Turn[] {
  const ex = cfg.exceptions.find((e) => e.date === dayKey);
  const list = ex ? (ex.closed ? [] : ex.turns) : (cfg.week[weekday] ?? []);
  return list.filter(validTurn);
}

/** O horário da semana (com exceções) manda abrir neste instante? Turno que passa da meia-noite continua no dia seguinte. */
export function scheduleOpenAt(cfg: StoreConfig, ms: number): boolean {
  const t = brt(ms), p = brt(ms - DAY);
  const m = t.minutes;
  const today = turnsFor(cfg, t.dayKey, t.weekday).some((x) => { const a = toMinutes(x.open)!, b = toMinutes(x.close)!; return a < b ? m >= a && m < b : m >= a; });
  if (today) return true;
  return turnsFor(cfg, p.dayKey, p.weekday).some((x) => { const a = toMinutes(x.open)!, b = toMinutes(x.close)!; return a > b && m < b; });
}

export type ScheduleChange = { atMs: number; opens: boolean };

/** Próxima mudança do horário (abre ou fecha) nos próximos 7 dias, ou null se o horário nunca muda. */
export function nextScheduleChange(cfg: StoreConfig, nowMs: number): ScheduleChange | null {
  const start = Math.floor(nowMs / MIN) * MIN;
  const cur = scheduleOpenAt(cfg, start);
  for (let i = 1; i <= 7 * 24 * 60; i++) {
    const t = start + i * MIN;
    if (scheduleOpenAt(cfg, t) !== cur) return { atMs: t, opens: !cur };
  }
  return null;
}

/** "14h", "14h30". */
export const hourText = (minutes: number) => { const h = Math.floor(minutes / 60), m = minutes % 60; return m ? `${h}h${String(m).padStart(2, "0")}` : `${h}h`; };

/** "às 14h", "amanhã às 11h", "seg às 11h". */
export function whenText(atMs: number, nowMs: number): string {
  const a = brt(atMs), n = brt(nowMs);
  const clock = `às ${hourText(a.minutes)}`;
  if (a.dayKey === n.dayKey) return clock;
  if (a.dayKey === addDays(n.dayKey, 1)) return `amanhã ${clock}`;
  return `${WEEKDAYS_SHORT[a.weekday]} ${clock}`;
}

export type StoreStatus = {
  state: "open" | "closed" | "paused";
  source: "pause" | "manual" | "schedule";
  /** O horário da semana manda abrir agora? (independe de pausa e de modo manual) */
  scheduleOpen: boolean;
  /** Aviso para o lojista (manual fora do horário). */
  warning: string | null;
  /** Próxima mudança do horário da semana. */
  next: ScheduleChange | null;
  /** Frase curta para o lojista: "Fecha às 14h", "Pausada até 15h10", "Modo manual: você decide". */
  text: string;
  /** Frase para o cliente: "Aberta · fecha às 14h" ou "Fechada · abre às 11h". */
  customerText: string;
};

export function storeStatus(cfg: StoreConfig, nowMs: number): StoreStatus {
  const scheduleOpen = scheduleOpenAt(cfg, nowMs);
  const next = nextScheduleChange(cfg, nowMs);
  const nextPhrase = next ? `${next.opens ? "abre" : "fecha"} ${whenText(next.atMs, nowMs)}` : null;
  const paused = !!cfg.pause && cfg.pause.untilMs > nowMs;

  if (paused) {
    const until = `até ${hourText(brt(cfg.pause!.untilMs).minutes)}`;
    return { state: "paused", source: "pause", scheduleOpen, warning: null, next, text: `Pausada ${until}`, customerText: `Pausada ${until}` };
  }
  if (cfg.mode === "manual") {
    const open = cfg.manualOpen;
    const warning = open && !scheduleOpen ? "Loja aberta fora do seu horário." : !open && scheduleOpen ? "Loja fechada dentro do seu horário." : null;
    return { state: open ? "open" : "closed", source: "manual", scheduleOpen, warning, next, text: "Modo manual: só muda quando você mudar", customerText: open ? "Aberta" : next?.opens ? `Fechada · abre ${whenText(next.atMs, nowMs)}` : "Fechada" };
  }
  const open = scheduleOpen;
  return {
    state: open ? "open" : "closed", source: "schedule", scheduleOpen, warning: null, next,
    text: nextPhrase ? nextPhrase[0].toUpperCase() + nextPhrase.slice(1) : "Sem horário cadastrado",
    customerText: open ? (nextPhrase ? `Aberta · ${nextPhrase}` : "Aberta") : nextPhrase ? `Fechada · ${nextPhrase}` : "Fechada",
  };
}

export type PauseOption = 15 | 30 | 60 | "next-turn";

/** Fim da pausa em ms. "next-turn": até a abertura do próximo turno (sem horário, 60 min). */
export function pauseUntilMs(cfg: StoreConfig, nowMs: number, option: PauseOption): number {
  if (option !== "next-turn") return nowMs + option * MIN;
  let c = nextScheduleChange(cfg, nowMs);
  if (c && !c.opens) c = nextScheduleChange(cfg, c.atMs); // aberta agora: vai até depois de fechar e abrir de novo
  return c && c.opens ? c.atMs : nowMs + 60 * MIN;
}

export const startPause = (cfg: StoreConfig, nowMs: number, reason: string, option: PauseOption): StoreConfig =>
  ({ ...cfg, pause: { sinceMs: nowMs, untilMs: pauseUntilMs(cfg, nowMs, option), reason: reason.slice(0, 60) } });
export const endPause = (cfg: StoreConfig): StoreConfig => ({ ...cfg, pause: null });
/** Abrir ou fechar na mão liga o modo manual e encerra a pausa. */
export const setManualOpen = (cfg: StoreConfig, open: boolean): StoreConfig => ({ ...cfg, mode: "manual", manualOpen: open, pause: null });
export const setMode = (cfg: StoreConfig, mode: "auto" | "manual", openNow: boolean): StoreConfig => (mode === "auto" ? { ...cfg, mode } : { ...cfg, mode, manualOpen: openNow });

// ------------------------------------------------------------------ leitura segura do localStorage

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const turnList = (v: unknown, max: number): Turn[] | null => {
  if (!Array.isArray(v) || v.length > max) return null;
  const out: Turn[] = [];
  for (const t of v) { if (!isObj(t) || typeof t.open !== "string" || typeof t.close !== "string") return null; out.push({ open: t.open, close: t.close }); }
  return out;
};

/** Valida o que veio do localStorage; o que estiver fora do formato volta para o horário da loja. */
export function sanitizeConfig(raw: unknown, fallbackTurns: Turn[]): StoreConfig {
  const base = defaultConfig(fallbackTurns);
  if (!isObj(raw)) return base;
  const week = Array.isArray(raw.week) && raw.week.length === 7 ? raw.week.map((d) => turnList(d, 3)) : null;
  const exceptions: DayException[] = [];
  if (Array.isArray(raw.exceptions)) {
    for (const e of raw.exceptions.slice(0, 40)) {
      if (!isObj(e) || typeof e.date !== "string" || !DATE_RE.test(e.date) || typeof e.closed !== "boolean") continue;
      const turns = turnList(e.turns ?? [], 3);
      if (!turns) continue;
      exceptions.push({ date: e.date, label: typeof e.label === "string" ? e.label.slice(0, 40) : "", closed: e.closed, turns });
    }
  }
  const p = raw.pause;
  const pause = isObj(p) && Number.isFinite(p.untilMs) && Number.isFinite(p.sinceMs) && typeof p.reason === "string"
    ? { untilMs: Number(p.untilMs), sinceMs: Number(p.sinceMs), reason: p.reason.slice(0, 60) } : null;
  return {
    mode: raw.mode === "manual" ? "manual" : "auto",
    manualOpen: raw.manualOpen === true,
    week: week && week.every((d) => d !== null) ? (week as Turn[][]) : base.week,
    exceptions, pause,
  };
}
