/**
 * Regras puras do cartão pelo app (Mercado Pago): sem rede e sem banco, testadas em tests/card-payment.test.ts.
 * O número do cartão nunca passa pelo servidor da Orbi: o navegador o troca por um token com o SDK oficial do provedor.
 * O motor impuro fica em src/backend/payments.ts (chamadas ao provedor), src/backend/card.ts (cartões, dívidas) e src/backend/rides.ts.
 *
 * Fluxo: o pedido faz uma RESERVA (capture=false) de estimativa + 30% (teto R$ 150); no fim da corrida captura-se o valor final
 * até o reservado; o que passar vira dívida do passageiro. O motorista é creditado normalmente no fim da corrida (a Orbi absorve
 * o risco de captura recusada), mas o líquido só fica sacável depois de `holdDays` dias.
 */
import { isRealProduction, type Env } from "./runtime-config";
import { MercadoPagoError } from "./pix-payment";

/** Estados da linha em `payments` para o cartão: reserved (reserva ok), paid (capturado), released (reserva cancelada, nada cobrado), capture_failed, expired, refunded, review. */
export const CARD_STATES = ["reserved", "paid", "released", "capture_failed", "expired", "refunded", "review"] as const;
export type CardState = (typeof CARD_STATES)[number];

export const CARD_MAX_SAVED = 2;
/** Teto da reserva por corrida; corrida estimada acima disso não oferece cartão. */
export const CARD_MAX_HOLD_CENTS = 15_000;
export const CARD_HOLD_MARGIN_BPS = 3_000;
/** 5 recusas na janela de 24 h bloqueiam cartão novo e novas reservas (aprovação NÃO zera a contagem: é o teste de cartões roubados). */
export const CARD_DECLINE_LIMIT = 5;
export const CARD_DECLINE_WINDOW_MS = 24 * 3600_000;
/** Tentativas de reserva/guardar cartão por dia (contam também as aprovadas): por conta e por IP. Persistente (rate_limits). */
export const CARD_ATTEMPTS_PER_ACCOUNT = 10;
export const CARD_ATTEMPTS_PER_IP = 30;
export const CARD_ATTEMPTS_WINDOW_MS = 24 * 3600_000;
export const CARD_ATTEMPTS_MESSAGE = "Muitas tentativas com cartão hoje. Tente de novo amanhã ou use outra forma de pagamento.";
export const DEFAULT_CARD_HOLD_DAYS = 7;
export const MAX_CARD_HOLD_DAYS = 30;
/** Prazos de risco (motorista novo, cartão novo, par repetido, captura recusada/em revisão) podem ir até aqui. */
export const MAX_CARD_RISK_DAYS = 60;
/** Cartão salvo há menos que isto conta como cartão novo (crédito do motorista com prazo de risco). */
export const CARD_YOUNG_DAYS = 7;
/** Cartões pagos são reconferidos no provedor (estorno, chargeback, estorno parcial) por esta janela, separada da do Pix (90 dias). */
export const CARD_RECONCILE_DAYS = 180;
/** A reserva do provedor vive poucos dias: agendamento com cartão só até este prazo (a reserva é feita no pedido). */
export const CARD_SCHEDULE_MAX_HOURS = 72;
/** Quanto tempo o servidor insiste em capturar (rede fora do ar) antes de tratar como captura recusada. */
export const CARD_CAPTURE_GIVE_UP_MS = 24 * 3600_000;
export const CARD_CHARGEBACK_WINDOW_DAYS = 90;
export const CARD_CHARGEBACK_REVIEW_AT = 2;
/** Reserva que o provedor já cancelou ou venceu é conferida pelo poller a cada tanto. */
export const CARD_RESERVE_RECHECK_MS = 30 * 60_000;
export const MAX_CANCEL_FEE_CENTS = 5_000;

/**
 * Configuração do painel (só admin, com step-up). holdDays: prazo padrão do líquido (mínimo 1 dia). failedHoldDays: prazo máximo do crédito
 * "a liberar" enquanto a captura recusada/em revisão não é resolvida. riskHoldDays: prazo do motorista novo, do cartão novo e do par repetido.
 * newDriverRides: corridas concluídas para deixar de ser motorista novo. pairMaxPerWeek: corridas no cartão por semana no mesmo par.
 */
export type CardSettings = { holdDays: number; cancelFeeCents: number; failedHoldDays: number; riskHoldDays: number; newDriverRides: number; pairMaxPerWeek: number };
export const DEFAULT_CARD_SETTINGS: CardSettings = { holdDays: DEFAULT_CARD_HOLD_DAYS, cancelFeeCents: 0, failedHoldDays: 30, riskHoldDays: 30, newDriverRides: 20, pairMaxPerWeek: 3 };

const intIn = (v: unknown, min: number, max: number, fallback: number) => {
  const n = Number(v);
  return v !== undefined && v !== null && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
};

/** Configuração salva (pode vir incompleta ou torta): o que falta ou não faz sentido volta ao padrão. */
export function normalizeCardSettings(v: Partial<CardSettings> | null | undefined): CardSettings {
  const d = DEFAULT_CARD_SETTINGS;
  return {
    holdDays: intIn(v?.holdDays, 1, MAX_CARD_HOLD_DAYS, d.holdDays),
    cancelFeeCents: intIn(v?.cancelFeeCents, 0, MAX_CANCEL_FEE_CENTS, d.cancelFeeCents),
    failedHoldDays: intIn(v?.failedHoldDays, 1, MAX_CARD_RISK_DAYS, d.failedHoldDays),
    riskHoldDays: intIn(v?.riskHoldDays, 1, MAX_CARD_RISK_DAYS, d.riskHoldDays),
    newDriverRides: intIn(v?.newDriverRides, 0, 500, d.newDriverRides),
    pairMaxPerWeek: intIn(v?.pairMaxPerWeek, 1, 50, d.pairMaxPerWeek),
  };
}

// ---------------------------------------------------------------- chaves e endereços

/** Chave pública do Mercado Pago (vai para o navegador): lida em tempo de execução, sem precisar refazer o build. */
export const mpPublicKey = (env: Env) => (env["NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY"] ?? env["MERCADOPAGO_PUBLIC_KEY"] ?? "").trim();

/** Cartão pelo app só existe com o token do servidor e a chave pública do navegador. */
export const cardConfigured = (env: Env) => !!env.MERCADOPAGO_ACCESS_TOKEN?.trim() && !!mpPublicKey(env);

/** Endereço do SDK: o oficial; outro só fora de produção de verdade (SDK falso dos testes). */
export function mpSdkUrl(env: Env): string {
  const custom = env.MERCADOPAGO_SDK_URL?.trim();
  if (custom && !isRealProduction(env)) return custom;
  return "https://sdk.mercadopago.com/js/v2";
}

/** O SDK e o formulário só são usados no app do passageiro: o site, o painel e o resto das páginas não ganham as liberações. */
export const mpCspApplies = (path: string) => path === "/passageiro" || path.startsWith("/passageiro/");

/** Acréscimos à CSP para o SDK e o Brick do Mercado Pago (só quando o cartão está configurado). Nada além disto é aberto. */
export function mpCspSources(env: Env): { script: string[]; frame: string[]; connect: string[]; img: string[] } {
  if (!cardConfigured(env)) return { script: [], frame: [], connect: [], img: [] };
  return {
    script: ["https://sdk.mercadopago.com", "https://http2.mlstatic.com"],
    frame: ["https://*.mercadopago.com", "https://*.mercadopago.com.br", "https://*.mercadolibre.com"],
    connect: ["https://api.mercadopago.com", "https://*.mercadopago.com", "https://*.mercadolibre.com", "https://*.mlstatic.com"],
    img: ["https://*.mlstatic.com", "https://*.mercadopago.com"],
  };
}

// ---------------------------------------------------------------- idempotência

export const cardIdempotencyKey = (rideId: string, attempt: number) => `ride-${rideId}-card-${attempt}`;
export const cardCaptureKey = (rideId: string, attempt: number, what: "trip" | "fee") => `ride-${rideId}-card-${attempt}-capture-${what}`;
export const cardCancelKey = (rideId: string, attempt: number) => `ride-${rideId}-card-${attempt}-cancel`;
export const debtIdempotencyKey = (debtId: string, attempt: number) => `debt-${debtId}-${attempt}`;

// ---------------------------------------------------------------- valores

/** O cartão é oferecido para esta corrida? Não passa do teto. */
export const cardOffered = (totalCents: number) => totalCents > 0 && totalCents <= CARD_MAX_HOLD_CENTS;

export const cardCeilingMessage = (maxCents = CARD_MAX_HOLD_CENTS) =>
  `Cartão pelo app vale para corridas de até ${(maxCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })}. Escolha outra forma de pagamento para esta corrida.`;

/** Reserva: estimativa + 30%, no máximo o teto. */
export function cardHoldCents(totalCents: number): number {
  return Math.min(CARD_MAX_HOLD_CENTS, Math.ceil((totalCents * (10_000 + CARD_HOLD_MARGIN_BPS)) / 10_000));
}

/** Fim da corrida: captura até o reservado; o que passar vira dívida do passageiro. */
export function captureSplit(finalCents: number, reservedCents: number): { captureCents: number; debtCents: number } {
  const final = Math.max(0, Math.round(finalCents));
  const captureCents = Math.min(final, Math.max(0, reservedCents));
  return { captureCents, debtCents: final - captureCents };
}

/**
 * Taxa de cancelamento (0 = sem taxa: a reserva é cancelada). Só vale quando o passageiro cancela depois que o motorista chegou,
 * nunca passa do reservado.
 */
export function cancelFeeCents(o: { feeCents: number; byPassenger: boolean; statusBefore: string; reservedCents: number }): number {
  if (!o.byPassenger || o.statusBefore !== "arrived") return 0;
  return Math.max(0, Math.min(o.feeCents, o.reservedCents));
}

// ---------------------------------------------------------------- cartões salvos e recusas

export type SavedCardLike = { expMonth: number | null; expYear: number | null };

/** Cartão vencido (vale até o último dia do mês de validade). */
export function cardExpired(c: SavedCardLike, now: Date): boolean {
  if (!c.expMonth || !c.expYear) return false;
  const year = c.expYear < 100 ? 2000 + c.expYear : c.expYear;
  return now.getTime() >= Date.UTC(year, c.expMonth, 1);
}

export function cardSaveProblem(savedCount: number): string | null {
  return savedCount >= CARD_MAX_SAVED ? `Você pode guardar até ${CARD_MAX_SAVED} cartões. Remova um para adicionar outro.` : null;
}

export type CardEvent = { kind: string; at: Date };

/**
 * Bloqueio de cartão novo e de novas reservas: 5 recusas nas últimas 24 h. A aprovação NÃO zera a janela: quem testa cartões
 * roubados alterna recusas e aprovações para fugir do bloqueio.
 */
export function cardAddBlocked(events: CardEvent[], now: Date): { blocked: boolean; until: Date | null } {
  const declined = events.filter((e) => e.kind === "declined" && now.getTime() - e.at.getTime() < CARD_DECLINE_WINDOW_MS).sort((a, b) => b.at.getTime() - a.at.getTime());
  if (declined.length < CARD_DECLINE_LIMIT) return { blocked: false, until: null };
  // Libera quando a 5ª recusa mais recente sair da janela de 24 h.
  return { blocked: true, until: new Date(declined[CARD_DECLINE_LIMIT - 1].at.getTime() + CARD_DECLINE_WINDOW_MS) };
}

export const CARD_BLOCKED_MESSAGE = "Muitas recusas no cartão. Por segurança, não dá para adicionar outro cartão nem reservar nas próximas 24 horas. Use outra forma de pagamento.";

/** Texto para o passageiro a partir do `status_detail` do provedor (sem repetir dados do cartão). */
export function declineMessage(detail: unknown): string {
  switch (String(detail ?? "")) {
    case "cc_rejected_insufficient_amount": return "Cartão sem limite ou saldo para a reserva.";
    case "cc_rejected_bad_filled_security_code": case "cc_rejected_bad_filled_other": case "cc_rejected_bad_filled_date": return "Confira o código de segurança e os dados do cartão.";
    case "cc_rejected_call_for_authorize": return "O banco pede que você autorize o pagamento. Fale com ele ou use outro cartão.";
    case "cc_rejected_card_disabled": return "Cartão desativado. Fale com o banco ou use outro.";
    case "cc_rejected_blacklist": case "cc_rejected_high_risk": return "O pagamento não foi aprovado por segurança. Use outra forma de pagamento.";
    case "cc_rejected_max_attempts": return "Limite de tentativas do cartão. Tente de novo mais tarde ou use outro.";
    case "pending_challenge": return "O banco pediu uma confirmação extra (autenticação 3DS) que ainda não está disponível no app. Use outra forma de pagamento.";
    default: return "O cartão foi recusado. Use outro cartão ou outra forma de pagamento.";
  }
}

// ---------------------------------------------------------------- status do provedor

export type CardKind = "reserved" | "captured" | "declined" | "cancelled" | "expired" | "refunded" | "charged_back" | "in_review" | "challenge" | "unknown";

/** Status do Mercado Pago para pagamento com capture=false (authorized = reservado) ou já capturado (approved). */
export function mapCardStatus(status: unknown, detail?: unknown): CardKind {
  switch (status) {
    case "authorized": return "reserved";
    case "approved": return "captured";
    case "rejected": return "declined";
    case "cancelled": return detail === "expired" ? "expired" : "cancelled";
    case "refunded": return "refunded";
    case "charged_back": return "charged_back";
    case "in_process": case "in_mediation": return "in_review";
    case "pending": return detail === "pending_challenge" ? "challenge" : "in_review";
    default: return "unknown";
  }
}

export type CardMpPayment = {
  id?: unknown; status?: unknown; status_detail?: unknown; transaction_amount?: unknown; currency_id?: unknown;
  external_reference?: unknown; live_mode?: unknown; captured?: unknown; transaction_amount_refunded?: unknown; card?: unknown; payment_method_id?: unknown;
};

/** Reserva devolvida pelo provedor confere com o pedido? Devolve o problema ou null. */
export function reserveProblem(p: CardMpPayment, expect: { rideId: string; amountCents: number; liveMode: boolean | null }): string | null {
  const amount = Number(p.transaction_amount);
  if (!Number.isFinite(amount) || Math.round(amount * 100) !== expect.amountCents) return `valor reservado (${String(p.transaction_amount)}) diferente do pedido (${(expect.amountCents / 100).toFixed(2)})`;
  if (p.external_reference !== expect.rideId) return "referência da reserva diferente da corrida";
  if (p.currency_id !== "BRL") return `moeda ${String(p.currency_id)} em vez de BRL`;
  if (expect.liveMode !== null && p.live_mode !== expect.liveMode) return `modo ${p.live_mode === true ? "real" : "de teste"} do provedor não confere com o ambiente`;
  return null;
}

/** O cartão que o provedor usou na reserva é o cartão salvo? Sem isso, um token de outro cartão passaria por "o cartão da conta". */
export function reservedCardProblem(raw: { card?: unknown; payment_method_id?: unknown }, saved: { mpCardId: string; last4: string; brand: string }): string | null {
  const card = (raw.card && typeof raw.card === "object" ? raw.card : null) as { id?: unknown; last_four_digits?: unknown } | null;
  if (card?.id !== undefined && card.id !== null && String(card.id) !== "") return String(card.id) === saved.mpCardId ? null : "cartão da reserva diferente do cartão salvo";
  const last4 = String(card?.last_four_digits ?? "").replace(/\D/g, "").slice(-4);
  const brand = String(raw.payment_method_id ?? "");
  if (last4 && brand) return last4 === saved.last4 && brand === saved.brand ? null : "final ou bandeira da reserva diferente do cartão salvo";
  return "o provedor não informou qual cartão foi usado";
}

// ---------------------------------------------------------------- falha do provedor: recusa x indisponibilidade

/**
 * Códigos de erro do Mercado Pago (corpo `cause[].code`) que dizem que o CARTÃO não pode ser cobrado: dados do cartão inválidos
 * (número, validade, titular, código de segurança). Lista explícita, a validar com credencial real. Também vale qualquer `cc_rejected_*`.
 */
export const CARD_REFUSAL_CODES = new Set(["205", "208", "209", "212", "213", "214", "220", "221", "224", "225", "226", "324", "325", "326"]);
/** Token do código de segurança expirado, já usado ou inexistente: o passageiro só digita de novo; NÃO conta como recusa nem bloqueia. */
export const CARD_TOKEN_CODES = new Set(["2006", "3003", "3034", "E301"]);

/**
 * Como tratar uma falha do provedor. "refused": recusa definitiva do cartão (400/402/422 com código da lista ou cc_rejected_*): conta para o
 * bloqueio e, na captura, vira dívida. "token": CVV expirado ou já usado (não é recusa). "unavailable": todo o resto (401/403/404/408/429/5xx,
 * rede, 400 sem motivo conhecido): tenta de novo, avisa a equipe, nunca dívida nem recusa.
 */
export function classifyMpFailure(e: unknown): "refused" | "token" | "unavailable" {
  if (!(e instanceof MercadoPagoError)) return "unavailable";
  if (![400, 402, 422].includes(e.httpStatus)) return "unavailable";
  if (CARD_TOKEN_CODES.has(e.code)) return "token";
  if (CARD_REFUSAL_CODES.has(e.code) || /^cc_rejected_/.test(e.code) || /cc_rejected_/.test(e.cause_)) return "refused";
  return "unavailable";
}

/** Texto curto (sem dados pessoais) do erro do provedor para a anotação da linha. */
export const mpFailureNote = (e: unknown) => (e instanceof MercadoPagoError ? `provedor HTTP ${e.httpStatus}${e.code ? ` ${e.code}` : ""}` : "sem resposta do provedor");

/** Taxa de cancelamento que ficou sem resposta do provedor: o valor vai na anotação para o poller repetir com a mesma chave. */
export const pendingFeeNote = (cents: number) => `taxa de cancelamento pendente (fee:${cents})`;
export const pendingFeeCents = (note: string | null | undefined): number | null => {
  const m = /\(fee:(\d+)\)/.exec(note ?? "");
  return m ? Number(m[1]) : null;
};

// ---------------------------------------------------------------- estorno parcial

/** Valor já devolvido ao passageiro segundo o provedor (transaction_amount_refunded), em centavos. */
export function refundedCentsOf(raw: { transaction_amount_refunded?: unknown }): number {
  const n = Number(raw.transaction_amount_refunded ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 100) : 0;
}

/**
 * Quanto ainda descontar do crédito do motorista: proporcional ao que foi devolvido (devolveu 30% do capturado, desconta 30% do
 * crédito), menos o que já foi descontado antes. Nunca passa do crédito e nunca é negativo (idempotente: repetir dá 0).
 */
export function partialReversalCents(o: { creditCents: number; capturedCents: number; refundedCents: number; alreadyReversedCents: number }): number {
  if (o.creditCents <= 0 || o.capturedCents <= 0 || o.refundedCents <= 0) return 0;
  const share = Math.min(1, o.refundedCents / o.capturedCents);
  const target = Math.min(o.creditCents, Math.round(o.creditCents * share));
  return Math.max(0, target - Math.max(0, o.alreadyReversedCents));
}

// ---------------------------------------------------------------- prazo do crédito do motorista (fraude combinada)

export type CreditHoldInput = { settings: CardSettings; driverCompletedBefore: number; cardAgeMs: number | null; pairRidesLastWeek: number };
export type CreditHold = { days: number; reason: "standard" | "pair_limit" | "new_driver" | "new_card" };

/**
 * Prazo do líquido de uma corrida no cartão. Padrão: holdDays. Prazo de risco (o maior entre holdDays e riskHoldDays) quando o motorista
 * é novo (menos de newDriverRides corridas concluídas), o cartão foi salvo há menos de 7 dias, ou o par passageiro+motorista já fez
 * pairMaxPerWeek corridas no cartão na semana (a corrida excedente fica com prazo de risco, em vez de o dispatch deixar de oferecê-la).
 */
export function cardCreditHold(i: CreditHoldInput): CreditHold {
  const { settings: s } = i;
  const risky = Math.max(s.holdDays, s.riskHoldDays);
  if (i.pairRidesLastWeek >= s.pairMaxPerWeek) return { days: risky, reason: "pair_limit" };
  if (i.driverCompletedBefore < s.newDriverRides) return { days: risky, reason: "new_driver" };
  if (i.cardAgeMs !== null && i.cardAgeMs < CARD_YOUNG_DAYS * 86_400_000) return { days: risky, reason: "new_card" };
  return { days: s.holdDays, reason: "standard" };
}

/** Crédito preso por captura recusada ou revisão: nunca encurta um prazo que já era maior. */
export function failedHoldUntil(now: Date, days: number, current: Date | null): Date {
  const at = new Date(now.getTime() + days * 86_400_000);
  return current && current.getTime() > at.getTime() ? current : at;
}

// ---------------------------------------------------------------- saldo do motorista (a liberar x disponível)

export function holdUntil(endedAt: Date, holdDays: number): Date {
  return new Date(endedAt.getTime() + holdDays * 86_400_000);
}

export type BalanceEntry = { amountCents: number; availableAt: Date | null };

/** Total, a liberar (créditos de cartão ainda dentro do prazo) e disponível para saque. Disponível nunca é maior que o total. */
export function splitBalance(entries: BalanceEntry[], now: Date): { totalCents: number; heldCents: number; availableCents: number } {
  let total = 0;
  let held = 0;
  for (const e of entries) {
    total += e.amountCents;
    if (e.amountCents > 0 && e.availableAt && e.availableAt.getTime() > now.getTime()) held += e.amountCents;
  }
  return { totalCents: total, heldCents: held, availableCents: total - held };
}

// ---------------------------------------------------------------- contestações

export const chargebackReviewNeeded = (count: number) => count >= CARD_CHARGEBACK_REVIEW_AT;

/** Marca no texto do lançamento de estorno: serve para contar as contestações do motorista. */
export const CHARGEBACK_LEDGER_MARK = "contestado (chargeback)";

// ---------------------------------------------------------------- dívida do passageiro

export type DebtReason = "capture_failed" | "over_reserve" | "cancel_fee";
export const DEBT_REASON_LABEL: Record<DebtReason, string> = {
  capture_failed: "Cobrança no cartão recusada",
  over_reserve: "Valor acima do reservado",
  cancel_fee: "Taxa de cancelamento",
};
export const DEBT_PIX_MAX_ATTEMPTS = 5;
export const DEBT_PIX_EXPIRATION_MIN = 45;
export const DEBT_READ_MIN_INTERVAL_MS = 15_000;

export function passengerDebtMessage(totalCents: number): string {
  return `Você tem ${(totalCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} em aberto de uma corrida anterior. Pague por Pix em Conta > Pagamentos para pedir de novo.`;
}

/** Pix da dívida: pode gerar de novo quando não há cobrança viva e ainda restam tentativas. */
export function canRegenerateDebtPix(d: { pixStatus: string | null; pixAttempt: number }): boolean {
  if (d.pixStatus === "pending") return false;
  return d.pixAttempt < DEBT_PIX_MAX_ATTEMPTS;
}

/** Pix da dívida pago confere com o que foi cobrado? Devolve o problema ou null. */
export function debtPaymentProblem(p: CardMpPayment, expect: { debtId: string; amountCents: number; liveMode: boolean | null }): string | null {
  const amount = Number(p.transaction_amount);
  if (!Number.isFinite(amount) || Math.round(amount * 100) !== expect.amountCents) return `valor pago (${String(p.transaction_amount)}) diferente do cobrado`;
  if (p.external_reference !== `debt-${expect.debtId}`) return "referência diferente da dívida";
  if (p.currency_id !== "BRL") return `moeda ${String(p.currency_id)} em vez de BRL`;
  if (expect.liveMode !== null && p.live_mode !== expect.liveMode) return "modo do provedor não confere com o ambiente";
  return null;
}

export const debtReference = (debtId: string) => `debt-${debtId}`;

// ---------------------------------------------------------------- agendamento

export function cardScheduleProblem(scheduledFor: Date, now: Date): string | null {
  return scheduledFor.getTime() - now.getTime() > CARD_SCHEDULE_MAX_HOURS * 3600_000
    ? `Com cartão pelo app dá para agendar até ${CARD_SCHEDULE_MAX_HOURS} horas à frente, porque a reserva é feita no pedido. Escolha outro horário ou outra forma de pagamento.`
    : null;
}

/** Legenda "reservamos até R$ X" para a tela do passageiro. */
export function holdNotice(totalCents: number): string {
  const brl = (c: number) => (c / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" });
  return `Reservamos até ${brl(cardHoldCents(totalCents))} no seu cartão; cobramos só o valor final da corrida.`;
}

/** O que a conta pode fazer com cartões agora (para a tela e para o servidor). */
export function cardAvailabilityNote(o: { configured: boolean; ruleOn: boolean; email: string | null | undefined }): { available: boolean; note: string } {
  if (!o.configured) return { available: false, note: "Aguardando contrato com o provedor de pagamentos." };
  if (!o.ruleOn) return { available: false, note: "Desligado pela Orbi no momento." };
  if (!o.email || !o.email.trim()) return { available: false, note: "Para pagar com cartão pelo app, cadastre um e-mail na sua conta." };
  return { available: true, note: "Reserva no pedido; cobrança do valor final ao fim da viagem." };
}
