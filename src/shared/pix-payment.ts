/**
 * Regras puras do Pix pelo app (Mercado Pago): sem rede e sem banco, testadas em tests/pix-payment.test.ts.
 * O motor impuro fica em src/backend/payments.ts (chamadas ao provedor) e src/backend/rides.ts (estado no banco).
 */
import { isRealProduction, type Env } from "./runtime-config";

/** Estados da linha em `payments` para o Pix pelo app. */
export const PIX_STATES = ["creating", "pending", "paid", "failed", "expired", "refunded", "review"] as const;
export type PixState = (typeof PIX_STATES)[number];

/** Validade do QR Code gerado: depois disso o passageiro gera outro. */
export const PIX_EXPIRATION_MIN = 45;
/** Tentativas de cobrança por corrida (a primeira e as regeradas). */
export const PIX_MAX_ATTEMPTS = 5;
/** Quanto tempo o servidor insiste em criar a cobrança (rede fora do ar) antes de marcar como falha e avisar. */
export const PIX_CREATING_GIVE_UP_MS = 15 * 60_000;
/** Consulta ao provedor pela leitura da corrida: no máximo uma a cada 15 s por corrida, com timeout curto. */
export const PIX_READ_MIN_INTERVAL_MS = 15_000;
export const PIX_READ_TIMEOUT_MS = 4_000;
/** Pagos reconferidos no provedor (estorno, chargeback) por até 90 dias, em lote, no máximo 1 varredura por hora. */
export const PIX_RECONCILE_DAYS = 90;
export const PIX_RECONCILE_EVERY_MS = 60 * 60_000;

export const idempotencyKey = (rideId: string, attempt: number) => `ride-${rideId}-${attempt}`;

/** Endereço da API: o oficial; outro só fora de produção de verdade (servidor falso dos testes). */
export function mercadoPagoBase(env: Env): string {
  const custom = env.MERCADOPAGO_API_BASE?.trim().replace(/\/+$/, "");
  if (custom && !isRealProduction(env)) return custom;
  return "https://api.mercadopago.com";
}

/** O que se espera de `live_mode` na resposta: produção de verdade exige true; token TEST- exige false; senão não confere. */
export function expectedLiveMode(env: Env): boolean | null {
  if (isRealProduction(env)) return true;
  if (env.MERCADOPAGO_ACCESS_TOKEN?.startsWith("TEST-")) return false;
  return null;
}

/** Data de expiração no formato do Mercado Pago (ISO com fuso, aqui -03:00 de Brasília). */
export function mpExpirationIso(now: Date, minutes = PIX_EXPIRATION_MIN): string {
  const at = new Date(now.getTime() + minutes * 60_000);
  const local = new Date(at.getTime() - 3 * 3600_000).toISOString().replace("Z", "");
  return `${local}-03:00`;
}

export type MpKind = "paid" | "pending" | "failed" | "expired" | "refunded" | "charged_back" | "mediation" | "unknown";

/** Todos os status do Mercado Pago. `cancelled` com detalhe "expired" é prazo vencido; os demais cancelamentos são falha. */
export function mapMercadoPagoStatus(status: unknown, detail?: unknown): MpKind {
  switch (status) {
    case "approved": return "paid";
    case "pending": case "in_process": case "authorized": return "pending";
    case "rejected": return "failed";
    case "cancelled": return detail === "expired" ? "expired" : "failed";
    case "refunded": return "refunded";
    case "charged_back": return "charged_back";
    case "in_mediation": return "mediation";
    default: return "unknown";
  }
}

export type MpPayment = {
  id?: unknown; status?: unknown; status_detail?: unknown; transaction_amount?: unknown; currency_id?: unknown;
  external_reference?: unknown; live_mode?: unknown; date_of_expiration?: unknown;
};

/** Confere um pagamento aprovado antes de creditar. Devolve o problema (para revisão da equipe) ou null. */
export function paidPaymentProblem(p: MpPayment, expect: { rideId: string; amountCents: number; liveMode: boolean | null }): string | null {
  const amount = typeof p.transaction_amount === "number" ? p.transaction_amount : Number(p.transaction_amount);
  if (!Number.isFinite(amount) || Math.round(amount * 100) !== expect.amountCents || Math.abs(amount * 100 - expect.amountCents) > 0.001) {
    return `valor pago (${String(p.transaction_amount)}) diferente do cobrado (${(expect.amountCents / 100).toFixed(2)})`;
  }
  if (p.external_reference !== expect.rideId) return "referência da cobrança diferente da corrida";
  if (p.currency_id !== "BRL") return `moeda ${String(p.currency_id)} em vez de BRL`;
  if (expect.liveMode !== null && p.live_mode !== expect.liveMode) return `modo ${p.live_mode === true ? "real" : "de teste"} do provedor não confere com o ambiente`;
  return null;
}

/** Cobrança que ainda vale reaproveitar ao retomar (em vez de criar outra): mesma corrida, mesmo valor, ainda viva ou já paga. */
export function reusableCharge(list: MpPayment[], expect: { rideId: string; amountCents: number }): MpPayment | null {
  const live = list.filter((p) => {
    const kind = mapMercadoPagoStatus(p.status, p.status_detail);
    return (kind === "pending" || kind === "paid")
      && p.external_reference === expect.rideId && Math.round(Number(p.transaction_amount) * 100) === expect.amountCents;
  });
  // Pago primeiro (não pode haver segunda cobrança), depois o mais recente.
  return live.find((p) => mapMercadoPagoStatus(p.status, p.status_detail) === "paid") ?? live[0] ?? null;
}

/** Erro do provedor sem dados pessoais nem o corpo: só o que serve para diagnosticar. */
export class MercadoPagoError extends Error {
  constructor(public httpStatus: number, public code: string, public cause_: string) {
    super(`Mercado Pago: HTTP ${httpStatus}${code ? ` código ${code}` : ""}${cause_ ? ` (${cause_})` : ""}`);
  }
  /** Falha que não adianta repetir (pedido recusado), em oposição a rede, limite ou erro do provedor. */
  get permanent() { return this.httpStatus >= 400 && this.httpStatus < 500 && this.httpStatus !== 408 && this.httpStatus !== 429; }
}

/** Monta o erro a partir da resposta, guardando só status, código e causa curta. */
export function describeMpError(httpStatus: number, body: unknown): MercadoPagoError {
  const b = (body && typeof body === "object" ? body : {}) as { error?: unknown; message?: unknown; cause?: unknown };
  const first = Array.isArray(b.cause) ? (b.cause[0] as { code?: unknown; description?: unknown } | undefined) : undefined;
  const code = String(first?.code ?? b.error ?? "").slice(0, 40);
  const cause = String(first?.description ?? b.message ?? "").slice(0, 120);
  return new MercadoPagoError(httpStatus, code, cause);
}

/** O que fazer com uma linha 'creating' (cobrança ainda não criada no provedor). */
export function creatingAction(createdAt: Date, now: Date): "retry" | "give_up" {
  return now.getTime() - createdAt.getTime() > PIX_CREATING_GIVE_UP_MS ? "give_up" : "retry";
}

/** Passageiro (ou equipe) pode gerar outro Pix: cobrança morta e ainda dentro do limite de tentativas. */
export function canRegenerate(status: string, attempt: number): boolean {
  return (status === "failed" || status === "expired") && attempt < PIX_MAX_ATTEMPTS;
}

/** Linhas que a equipe pode regerar ou dar baixa: tudo que não está pago, devolvido nem pendente de pagamento do passageiro. */
export const STAFF_REGENERATE_FROM: string[] = ["failed", "expired", "creating", "review"];
export const STAFF_MANUAL_PAY_FROM: string[] = ["failed", "expired", "creating", "pending", "review"];

/** Linhas do admin que merecem atenção. */
export const isPixProblem = (status: string) => status === "failed" || status === "expired" || status === "review" || status === "creating";

/** O passageiro tem como pagar o Pix pelo app? Precisa de e-mail (o provedor exige). */
export function pixPayerProblem(email: string | null | undefined): string | null {
  return email && email.trim() ? null : "Para pagar com Pix pelo app, cadastre um e-mail na sua conta.";
}

/** Lançamento negativo no saldo do motorista quando o Pix pago é devolvido ou contestado: o mesmo líquido que foi creditado. */
export const reversalAmountCents = (creditedNetCents: number) => -Math.abs(creditedNetCents);

/** Pedido do total 0 (cupom de 100%): não chama o provedor. */
export const needsCharge = (totalCents: number) => totalCents > 0;

/**
 * Tempos do poller e da reconferência dos pagos. Só os testes automatizados mudam (variáveis PRUMO_PIX_*); em produção de verdade
 * valem sempre os padrões (e a subida recusa as variáveis, ver paymentConfigProblems).
 */
const tunable = (env: Env, name: string, fallback: number) => {
  const n = Number(env[name]);
  return !isRealProduction(env) && Number.isFinite(n) && n >= 100 ? n : fallback;
};
export const pixPollMs = (env: Env) => tunable(env, "PRUMO_PIX_POLL_MS", 20_000);
export const pixReconcileEveryMs = (env: Env) => tunable(env, "PRUMO_PIX_RECONCILE_EVERY_MS", PIX_RECONCILE_EVERY_MS);
export const pixReconcileMinAgeMs = (env: Env) => tunable(env, "PRUMO_PIX_RECONCILE_MIN_AGE_MS", 12 * 3600_000);
