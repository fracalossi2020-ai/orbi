import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelFeeCents, captureSplit, cardAddBlocked, cardAvailabilityNote, cardCancelKey, cardCaptureKey, cardConfigured, cardExpired, cardHoldCents, cardIdempotencyKey, cardOffered,
  cardSaveProblem, cardScheduleProblem, CARD_DECLINE_LIMIT, CARD_MAX_HOLD_CENTS, CARD_MAX_SAVED, chargebackReviewNeeded, debtIdempotencyKey, debtPaymentProblem, declineMessage,
  cardCreditHold, classifyMpFailure, DEFAULT_CARD_SETTINGS, failedHoldUntil, mpCspApplies, partialReversalCents, pendingFeeCents, pendingFeeNote, refundedCentsOf, reservedCardProblem,
  holdNotice, holdUntil, mapCardStatus, mpCspSources, mpPublicKey, mpSdkUrl, normalizeCardSettings, reserveProblem, splitBalance, canRegenerateDebtPix, DEBT_PIX_MAX_ATTEMPTS,
} from "@/shared/card-payment";
import { cancelCardHold, captureCardHold, createDebtPix, createMpCustomer, paymentAvailability, reserveCardHold, saveMpCard } from "@/backend/payments";
import { MercadoPagoError } from "@/shared/pix-payment";
import { DEFAULT_PAYMENT_RULES } from "@/shared/payment-methods";
import { paymentConfigProblems } from "@/shared/runtime-config";
import { STEP_UP_ACTIONS } from "@/shared/step-up";

const RIDE = "11111111-2222-3333-4444-555555555555";
const prod = { NODE_ENV: "production", DATABASE_URL: "postgres://x", TRUST_PROXY_HOPS: "1", APP_URL: "https://orbi.example.com" };
const D = (iso: string) => new Date(iso);

describe("reserva: estimativa + 30%, teto R$ 150", () => {
  it("soma 30% e arredonda para cima", () => {
    expect(cardHoldCents(1000)).toBe(1300);
    expect(cardHoldCents(1234)).toBe(1605); // 1234 x 1,3 = 1604,2 sobe para 1605
  });
  it("nunca passa do teto", () => {
    expect(cardHoldCents(12_000)).toBe(CARD_MAX_HOLD_CENTS);
    expect(cardHoldCents(15_000)).toBe(CARD_MAX_HOLD_CENTS);
  });
  it("corrida estimada acima de R$ 150 não oferece cartão; no teto ainda oferece", () => {
    expect(cardOffered(15_000)).toBe(true);
    expect(cardOffered(15_001)).toBe(false);
    expect(cardOffered(0)).toBe(false);
  });
  it("texto para o passageiro", () => { expect(holdNotice(1000)).toMatch(/Reservamos até R\$\s13,00.*cobramos só o valor final/); });
});

describe("captura no fim da corrida", () => {
  it("final menor que o reservado: captura o final", () => expect(captureSplit(2000, 2600)).toEqual({ captureCents: 2000, debtCents: 0 }));
  it("final igual ao reservado", () => expect(captureSplit(2600, 2600)).toEqual({ captureCents: 2600, debtCents: 0 }));
  it("final maior: captura o reservado e a diferença vira dívida", () => expect(captureSplit(3000, 2600)).toEqual({ captureCents: 2600, debtCents: 400 }));
  it("valores estranhos não geram negativo", () => {
    expect(captureSplit(-5, 100)).toEqual({ captureCents: 0, debtCents: 0 });
    expect(captureSplit(100, -1)).toEqual({ captureCents: 0, debtCents: 100 });
  });
});

describe("cancelamento: taxa capturada da reserva, ou reserva cancelada", () => {
  const base = { feeCents: 500, byPassenger: true, statusBefore: "arrived", reservedCents: 2000 };
  it("sem taxa configurada: 0 (a reserva é cancelada)", () => expect(cancelFeeCents({ ...base, feeCents: 0 })).toBe(0));
  it("passageiro cancela com o motorista já no local: cobra a taxa", () => expect(cancelFeeCents(base)).toBe(500));
  it("antes de o motorista chegar ou cancelado pelo motorista: sem taxa", () => {
    expect(cancelFeeCents({ ...base, statusBefore: "accepted" })).toBe(0);
    expect(cancelFeeCents({ ...base, byPassenger: false })).toBe(0);
  });
  it("a taxa nunca passa do reservado", () => expect(cancelFeeCents({ ...base, feeCents: 9000 })).toBe(2000));
});

describe("cartões guardados e bloqueio por recusas", () => {
  it("no máximo 2 por conta", () => {
    expect(CARD_MAX_SAVED).toBe(2);
    expect(cardSaveProblem(1)).toBeNull();
    expect(cardSaveProblem(2)).toMatch(/até 2 cartões/);
  });
  it("cartão vence no fim do mês de validade", () => {
    expect(cardExpired({ expMonth: 11, expYear: 2026 }, D("2026-11-30T12:00:00Z"))).toBe(false);
    expect(cardExpired({ expMonth: 11, expYear: 2026 }, D("2026-12-01T00:00:00Z"))).toBe(true);
    expect(cardExpired({ expMonth: 12, expYear: 26 }, D("2026-12-31T12:00:00Z"))).toBe(false);
    expect(cardExpired({ expMonth: null, expYear: null }, new Date())).toBe(false);
  });
  const now = D("2026-11-30T12:00:00Z");
  const ev = (kind: string, hoursAgo: number) => ({ kind, at: new Date(now.getTime() - hoursAgo * 3600_000) });
  it("5 recusas seguidas em 24 h bloqueiam cartão novo", () => {
    const five = [1, 2, 3, 4, 5].map((h) => ev("declined", h));
    expect(CARD_DECLINE_LIMIT).toBe(5);
    const r = cardAddBlocked(five, now);
    expect(r.blocked).toBe(true);
    expect(r.until?.toISOString()).toBe(new Date(now.getTime() - 5 * 3600_000 + 24 * 3600_000).toISOString());
  });
  it("4 recusas não bloqueiam", () => expect(cardAddBlocked([1, 2, 3, 4].map((h) => ev("declined", h)), now).blocked).toBe(false));
  it("uma aprovada no meio NÃO zera a janela (teste de cartões roubados)", () => {
    const r = cardAddBlocked([ev("declined", 1), ev("declined", 2), ev("approved", 3), ev("declined", 4), ev("declined", 5), ev("declined", 6)], now);
    expect(r.blocked).toBe(true);
    expect(r.until?.toISOString()).toBe(new Date(now.getTime() - 6 * 3600_000 + 24 * 3600_000).toISOString());
  });
  it("aprovações sozinhas nunca bloqueiam", () => expect(cardAddBlocked([1, 2, 3, 4, 5, 6].map((h) => ev("approved", h)), now).blocked).toBe(false));
  it("recusas com mais de 24 h não contam", () => {
    expect(cardAddBlocked([1, 2, 3, 4].map((h) => ev("declined", h)).concat([ev("declined", 25)]), now).blocked).toBe(false);
  });
  it("mensagens de recusa não repetem dados e têm um padrão", () => {
    expect(declineMessage("cc_rejected_insufficient_amount")).toMatch(/limite/);
    expect(declineMessage("pending_challenge")).toMatch(/3DS/);
    expect(declineMessage(undefined)).toMatch(/recusado/);
  });
});

describe("status do Mercado Pago para cartão", () => {
  it("authorized = reservado; approved = capturado", () => {
    expect(mapCardStatus("authorized")).toBe("reserved");
    expect(mapCardStatus("approved")).toBe("captured");
    expect(mapCardStatus("rejected")).toBe("declined");
    expect(mapCardStatus("cancelled")).toBe("cancelled");
    expect(mapCardStatus("cancelled", "expired")).toBe("expired");
    expect(mapCardStatus("charged_back")).toBe("charged_back");
    expect(mapCardStatus("refunded")).toBe("refunded");
    expect(mapCardStatus("pending", "pending_challenge")).toBe("challenge");
    expect(mapCardStatus("in_process")).toBe("in_review");
    expect(mapCardStatus("???")).toBe("unknown");
  });
  it("reserva que não confere (valor, referência, moeda, modo) é problema, nunca aceita", () => {
    const ok = { transaction_amount: 13, external_reference: RIDE, currency_id: "BRL", live_mode: false };
    const want = { rideId: RIDE, amountCents: 1300, liveMode: false as boolean | null };
    expect(reserveProblem(ok, want)).toBeNull();
    expect(reserveProblem({ ...ok, transaction_amount: 12.99 }, want)).toMatch(/valor/);
    expect(reserveProblem({ ...ok, external_reference: "outra" }, want)).toMatch(/referência/);
    expect(reserveProblem({ ...ok, currency_id: "USD" }, want)).toMatch(/moeda/);
    expect(reserveProblem({ ...ok, live_mode: true }, want)).toMatch(/modo/);
    expect(reserveProblem({ ...ok, live_mode: true }, { ...want, liveMode: null })).toBeNull();
  });
});

describe("idempotência determinística", () => {
  it("reserva ride-<id>-card-<tentativa>; captura e cancelamento têm chaves próprias; dívida debt-<id>-<n>", () => {
    expect(cardIdempotencyKey(RIDE, 1)).toBe(`ride-${RIDE}-card-1`);
    expect(cardCaptureKey(RIDE, 1, "trip")).toBe(`ride-${RIDE}-card-1-capture-trip`);
    expect(cardCaptureKey(RIDE, 1, "fee")).not.toBe(cardCaptureKey(RIDE, 1, "trip"));
    expect(cardCancelKey(RIDE, 1)).toBe(`ride-${RIDE}-card-1-cancel`);
    expect(debtIdempotencyKey("abc", 2)).toBe("debt-abc-2");
  });
});

describe("saldo do motorista: a liberar x disponível", () => {
  const now = D("2026-12-01T12:00:00Z");
  it("líquido de cartão só fica disponível depois do prazo (7 dias simulados)", () => {
    const ended = D("2026-12-01T11:00:00Z");
    const entries = [{ amountCents: 5000, availableAt: holdUntil(ended, 7) }, { amountCents: 2000, availableAt: null }, { amountCents: -500, availableAt: null }];
    expect(splitBalance(entries, now)).toEqual({ totalCents: 6500, heldCents: 5000, availableCents: 1500 });
    expect(splitBalance(entries, D("2026-12-08T10:59:59Z")).heldCents).toBe(5000);
    expect(splitBalance(entries, D("2026-12-08T11:00:01Z"))).toEqual({ totalCents: 6500, heldCents: 0, availableCents: 6500 });
  });
  it("dinheiro e Pix (sem prazo) e lançamentos negativos não entram no 'a liberar'", () => {
    expect(splitBalance([{ amountCents: -3000, availableAt: D("2027-01-01T00:00:00Z") }, { amountCents: 1000, availableAt: null }], now)).toEqual({ totalCents: -2000, heldCents: 0, availableCents: -2000 });
  });
  it("prazo de 0 dias libera na hora", () => {
    const ended = now;
    expect(splitBalance([{ amountCents: 900, availableAt: holdUntil(ended, 0) }], now).heldCents).toBe(0);
  });
  it("configuração do painel: padrões, valores inválidos voltam ao padrão e holdDays nunca fica abaixo de 1", () => {
    expect(normalizeCardSettings(undefined)).toEqual({ holdDays: 7, cancelFeeCents: 0, failedHoldDays: 30, riskHoldDays: 30, newDriverRides: 20, pairMaxPerWeek: 3 });
    expect(normalizeCardSettings({ holdDays: 3, cancelFeeCents: 500 })).toMatchObject({ holdDays: 3, cancelFeeCents: 500 });
    expect(normalizeCardSettings({ holdDays: -1, cancelFeeCents: 1e9 })).toMatchObject({ holdDays: 7, cancelFeeCents: 0 });
    expect(normalizeCardSettings({ holdDays: 0 }).holdDays).toBe(7);
    expect(normalizeCardSettings({ pairMaxPerWeek: 0, failedHoldDays: 999 })).toMatchObject({ pairMaxPerWeek: 3, failedHoldDays: 30 });
  });
});

describe("fraude combinada: cartão da reserva, falhas do provedor, prazos e estorno parcial", () => {
  const saved = { mpCardId: "c-1", last4: "4242", brand: "visa" };
  it("a reserva só vale se o cartão da resposta for o salvo", () => {
    expect(reservedCardProblem({ card: { id: "c-1" } }, saved)).toBeNull();
    expect(reservedCardProblem({ card: { id: 99 } }, saved)).toMatch(/diferente/);
    expect(reservedCardProblem({ card: { last_four_digits: "4242" }, payment_method_id: "visa" }, saved)).toBeNull();
    expect(reservedCardProblem({ card: { last_four_digits: "1111" }, payment_method_id: "visa" }, saved)).toMatch(/diferente/);
    expect(reservedCardProblem({ card: { last_four_digits: "4242" }, payment_method_id: "master" }, saved)).toMatch(/diferente/);
    expect(reservedCardProblem({}, saved)).toMatch(/não informou/);
  });
  it("recusa só com 400/402/422 e código explícito (cc_rejected_* ou dados do cartão); CVV expirado não é recusa; o resto é indisponibilidade", () => {
    const e = (status: number, code = "", cause = "") => new MercadoPagoError(status, code, cause);
    for (const st of [401, 403, 404, 408, 429, 500, 503]) expect(classifyMpFailure(e(st, "205", "card"))).toBe("unavailable");
    expect(classifyMpFailure(new Error("fetch failed"))).toBe("unavailable");
    expect(classifyMpFailure(e(402))).toBe("unavailable"); // sem motivo conhecido
    expect(classifyMpFailure(e(422, "cc_rejected_other_reason"))).toBe("refused");
    expect(classifyMpFailure(e(400, "", "cc_rejected_insufficient_amount"))).toBe("refused");
    expect(classifyMpFailure(e(400, "205", "Ingrese el numero"))).toBe("refused");
    for (const c of ["2006", "3034", "E301"]) expect(classifyMpFailure(e(400, c, "Card Token not found"))).toBe("token");
    expect(classifyMpFailure(e(400, "2030", "not authorized card"))).toBe("unavailable");
    expect(classifyMpFailure(e(400, "9999", "token card refused"))).toBe("unavailable"); // texto solto não vale mais
  });
  it("prazo do crédito: padrão 7; motorista novo, cartão novo e par repetido usam o prazo de risco", () => {
    const base = { settings: DEFAULT_CARD_SETTINGS, driverCompletedBefore: 50, cardAgeMs: 30 * 86_400_000, pairRidesLastWeek: 0 };
    expect(cardCreditHold(base)).toEqual({ days: 7, reason: "standard" });
    expect(cardCreditHold({ ...base, driverCompletedBefore: 19 })).toEqual({ days: 30, reason: "new_driver" });
    expect(cardCreditHold({ ...base, driverCompletedBefore: 20 }).reason).toBe("standard");
    expect(cardCreditHold({ ...base, cardAgeMs: 6 * 86_400_000 })).toEqual({ days: 30, reason: "new_card" });
    expect(cardCreditHold({ ...base, cardAgeMs: null }).reason).toBe("standard");
    expect(cardCreditHold({ ...base, pairRidesLastWeek: 2 }).reason).toBe("standard");
    expect(cardCreditHold({ ...base, pairRidesLastWeek: 3 })).toEqual({ days: 30, reason: "pair_limit" });
    // O prazo de risco nunca é menor que o padrão
    expect(cardCreditHold({ ...base, settings: { ...DEFAULT_CARD_SETTINGS, holdDays: 20, riskHoldDays: 10 }, pairRidesLastWeek: 9 }).days).toBe(20);
  });
  it("crédito preso por captura recusada: failedHoldDays, sem encurtar prazo maior", () => {
    const now = D("2026-12-01T00:00:00Z");
    expect(failedHoldUntil(now, 30, null).toISOString()).toBe("2026-12-31T00:00:00.000Z");
    expect(failedHoldUntil(now, 30, D("2027-03-01T00:00:00Z")).toISOString()).toBe("2027-03-01T00:00:00.000Z");
  });
  it("estorno parcial: desconta a mesma fração do crédito, uma vez só, e nunca passa do crédito", () => {
    expect(refundedCentsOf({ transaction_amount_refunded: 3 })).toBe(300);
    expect(refundedCentsOf({})).toBe(0);
    expect(refundedCentsOf({ transaction_amount_refunded: "x" })).toBe(0);
    const o = { creditCents: 800, capturedCents: 1000, refundedCents: 300, alreadyReversedCents: 0 };
    expect(partialReversalCents(o)).toBe(240); // 30% de 800
    expect(partialReversalCents({ ...o, alreadyReversedCents: 240 })).toBe(0); // repetir não lança de novo
    expect(partialReversalCents({ ...o, refundedCents: 600, alreadyReversedCents: 240 })).toBe(240); // só a diferença
    expect(partialReversalCents({ ...o, refundedCents: 5000 })).toBe(800);
    expect(partialReversalCents({ ...o, capturedCents: 0 })).toBe(0);
  });
  it("taxa de cancelamento pendente guarda o valor na anotação", () => {
    expect(pendingFeeCents(pendingFeeNote(500))).toBe(500);
    expect(pendingFeeCents("outra coisa")).toBeNull();
  });
  it("a CSP do Mercado Pago vale só em /passageiro/**", () => {
    expect(mpCspApplies("/passageiro")).toBe(true);
    expect(mpCspApplies("/passageiro/conta")).toBe(true);
    for (const p of ["/", "/admin/pagamentos", "/motorista", "/entrar", "/passageirox", "/parceiro"]) expect(mpCspApplies(p)).toBe(false);
  });
  it("chave pública de teste (TEST-) em qualquer das duas variáveis impede a subida em produção", () => {
    const base = { ...prod, MERCADOPAGO_ACCESS_TOKEN: "APP_USR-x" };
    expect(paymentConfigProblems({ ...base, MERCADOPAGO_PUBLIC_KEY: "TEST-abc" }).join()).toMatch(/MERCADOPAGO_PUBLIC_KEY/);
    expect(paymentConfigProblems({ ...base, NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "TEST-abc" }).join()).toMatch(/NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY/);
    expect(paymentConfigProblems({ ...base, NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "APP_USR-pub" })).toEqual([]);
  });
});

describe("contestações", () => {
  it("2 ou mais em 90 dias pedem revisão da equipe", () => {
    expect(chargebackReviewNeeded(1)).toBe(false);
    expect(chargebackReviewNeeded(2)).toBe(true);
  });
});

describe("dívida do passageiro", () => {
  it("Pix da dívida: não gera por cima de um vivo e respeita o limite", () => {
    expect(canRegenerateDebtPix({ pixStatus: null, pixAttempt: 0 })).toBe(true);
    expect(canRegenerateDebtPix({ pixStatus: "pending", pixAttempt: 1 })).toBe(false);
    expect(canRegenerateDebtPix({ pixStatus: "expired", pixAttempt: DEBT_PIX_MAX_ATTEMPTS - 1 })).toBe(true);
    expect(canRegenerateDebtPix({ pixStatus: "expired", pixAttempt: DEBT_PIX_MAX_ATTEMPTS })).toBe(false);
  });
  it("Pix pago confere valor, referência, moeda e modo", () => {
    const ok = { transaction_amount: 6.5, external_reference: "debt-d1", currency_id: "BRL", live_mode: false };
    const want = { debtId: "d1", amountCents: 650, liveMode: false as boolean | null };
    expect(debtPaymentProblem(ok, want)).toBeNull();
    expect(debtPaymentProblem({ ...ok, transaction_amount: 1 }, want)).toMatch(/valor/);
    expect(debtPaymentProblem({ ...ok, external_reference: "debt-d2" }, want)).toMatch(/referência/);
    expect(debtPaymentProblem({ ...ok, currency_id: "USD" }, want)).toMatch(/moeda/);
  });
});

describe("agendamento com cartão", () => {
  it("só até 72 h à frente (a reserva é feita no pedido)", () => {
    const now = D("2026-11-30T12:00:00Z");
    expect(cardScheduleProblem(D("2026-12-03T11:00:00Z"), now)).toBeNull();
    expect(cardScheduleProblem(D("2026-12-03T13:00:00Z"), now)).toMatch(/72 horas/);
  });
});

describe("chaves, SDK e CSP", () => {
  it("chave pública vem de NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY (ou MERCADOPAGO_PUBLIC_KEY) e o cartão exige as duas chaves", () => {
    expect(mpPublicKey({ NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: " TEST-pub " })).toBe("TEST-pub");
    expect(mpPublicKey({ MERCADOPAGO_PUBLIC_KEY: "k" })).toBe("k");
    expect(cardConfigured({ MERCADOPAGO_ACCESS_TOKEN: "TEST-a" })).toBe(false);
    expect(cardConfigured({ NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "k" })).toBe(false);
    expect(cardConfigured({ MERCADOPAGO_ACCESS_TOKEN: "TEST-a", NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "k" })).toBe(true);
  });
  it("SDK próprio só fora de produção de verdade", () => {
    expect(mpSdkUrl({ MERCADOPAGO_SDK_URL: "http://localhost:3105/sdk.js" })).toBe("http://localhost:3105/sdk.js");
    expect(mpSdkUrl({ ...prod, MERCADOPAGO_SDK_URL: "http://localhost:3105/sdk.js" })).toBe("https://sdk.mercadopago.com/js/v2");
    expect(paymentConfigProblems({ ...prod, MERCADOPAGO_SDK_URL: "http://x" }).join()).toMatch(/MERCADOPAGO_SDK_URL/);
  });
  it("a CSP só abre o Mercado Pago quando o cartão está configurado", () => {
    const off = mpCspSources({});
    expect(off).toEqual({ script: [], frame: [], connect: [], img: [] });
    const on = mpCspSources({ MERCADOPAGO_ACCESS_TOKEN: "TEST-a", NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "k" });
    expect(on.script).toContain("https://sdk.mercadopago.com");
    expect(on.frame.every((h) => h.startsWith("https://"))).toBe(true);
    expect([...on.script, ...on.frame, ...on.connect, ...on.img].some((h) => h === "*" || h.startsWith("http:"))).toBe(false);
  });
  it("disponibilidade: precisa das chaves, da regra ligada e de e-mail", () => {
    expect(cardAvailabilityNote({ configured: false, ruleOn: true, email: "a@b.co" }).available).toBe(false);
    expect(cardAvailabilityNote({ configured: true, ruleOn: false, email: "a@b.co" }).available).toBe(false);
    expect(cardAvailabilityNote({ configured: true, ruleOn: true, email: "" }).note).toMatch(/e-mail/);
    expect(cardAvailabilityNote({ configured: true, ruleOn: true, email: "a@b.co" }).available).toBe(true);
  });
  it("step-up cobre a baixa de dívida de passageiro", () => { expect(STEP_UP_ACTIONS.has("passenger-debts")).toBe(true); });
});

describe("paymentAvailability do cartão", () => {
  const OLD = { t: process.env.MERCADOPAGO_ACCESS_TOKEN, k: process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY };
  afterEach(() => {
    if (OLD.t === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN; else process.env.MERCADOPAGO_ACCESS_TOKEN = OLD.t;
    if (OLD.k === undefined) delete process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY; else process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY = OLD.k;
  });
  it("sem as chaves: indisponível como antes", () => {
    delete process.env.MERCADOPAGO_ACCESS_TOKEN; delete process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY;
    expect(paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: "a@b.co" }).card).toMatchObject({ available: false });
  });
  it("com as chaves: liga e o painel desliga sem redeploy", () => {
    process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-a"; process.env.NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY = "TEST-pub";
    expect(paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: "a@b.co" }).card.available).toBe(true);
    expect(paymentAvailability({ ...DEFAULT_PAYMENT_RULES, card: false }, { payerEmail: "a@b.co" }).card.available).toBe(false);
    expect(paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: null }).card.note).toMatch(/e-mail/);
  });
});

describe("chamadas ao Mercado Pago para cartão (fetch simulado)", () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) => vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); });
  beforeEach(() => { calls.length = 0; process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-token"; process.env.MERCADOPAGO_API_BASE = "http://mp.local"; });
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.MERCADOPAGO_ACCESS_TOKEN; delete process.env.MERCADOPAGO_API_BASE; });

  it("reserva: capture=false, token do navegador, cliente e chave ride-<id>-card-1", async () => {
    vi.stubGlobal("fetch", reply(201, { id: 41, status: "authorized", transaction_amount: 13 }));
    const c = await reserveCardHold({ rideId: RIDE, attempt: 1, amountCents: 1300, token: "tok_abc", customerId: "cus1", brand: "visa", payerEmail: "a@b.co" });
    expect((calls[0].init.headers as Record<string, string>)["X-Idempotency-Key"]).toBe(`ride-${RIDE}-card-1`);
    const sent = JSON.parse(String(calls[0].init.body));
    expect(sent).toMatchObject({ transaction_amount: 13, token: "tok_abc", capture: false, installments: 1, payment_method_id: "visa", external_reference: RIDE, payer: { type: "customer", id: "cus1" } });
    expect(sent).not.toHaveProperty("card_number");
    expect(c).toMatchObject({ externalId: "41", status: "authorized" });
  });
  it("captura parcial: PUT com capture:true e valor menor, com chave própria", async () => {
    vi.stubGlobal("fetch", reply(200, { id: 41, status: "approved", transaction_amount: 9.5 }));
    await captureCardHold("41", RIDE, 1, 950, "trip");
    expect(calls[0].url).toBe("http://mp.local/v1/payments/41");
    expect(calls[0].init.method).toBe("PUT");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ capture: true, transaction_amount: 9.5 });
    expect((calls[0].init.headers as Record<string, string>)["X-Idempotency-Key"]).toBe(`ride-${RIDE}-card-1-capture-trip`);
  });
  it("cancelar a reserva usa status cancelled e devolve false se o provedor falhar", async () => {
    vi.stubGlobal("fetch", reply(200, { id: 41, status: "cancelled" }));
    expect(await cancelCardHold("41", RIDE, 1)).toBe(true);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ status: "cancelled" });
    vi.stubGlobal("fetch", reply(500, { message: "x" }));
    expect(await cancelCardHold("41", RIDE, 1)).toBe(false);
  });
  it("guardar cartão: cliente por e-mail e cartão pelo token; só dados não sensíveis voltam", async () => {
    vi.stubGlobal("fetch", reply(201, { id: "cus9" }));
    expect(await createMpCustomer("user-1", "a@b.co")).toBe("cus9");
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ email: "a@b.co", external_reference: "user-1" });
    vi.stubGlobal("fetch", reply(201, { id: "card7", last_four_digits: "4242", expiration_month: 11, expiration_year: 2030, payment_method: { id: "visa" }, first_six_digits: "424242" }));
    const card = await saveMpCard("cus9", "tok_x");
    expect(card).toEqual({ mpCardId: "card7", brand: "visa", last4: "4242", expMonth: 11, expYear: 2030 });
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ token: "tok_x" });
  });
  it("cliente que já existe no provedor só vale se for DESTA conta (nunca reaproveita pelo e-mail)", async () => {
    const dup = (results: unknown[]) => vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return init.method === "POST" ? new Response(JSON.stringify({ error: "101", cause: [{ code: "101", description: "Customer already exists" }] }), { status: 400 }) : new Response(JSON.stringify({ results }), { status: 200 });
    });
    vi.stubGlobal("fetch", dup([{ id: "cus-outro", external_reference: "outro-usuario" }]));
    await expect(createMpCustomer("user-1", "a@b.co")).rejects.toBeInstanceOf(MercadoPagoError);
    vi.stubGlobal("fetch", dup([{ id: "cus-meu", external_reference: "user-1" }]));
    expect(await createMpCustomer("user-1", "a@b.co")).toBe("cus-meu");
  });
  it("Pix da dívida: referência debt-<id> e chave debt-<id>-<tentativa>", async () => {
    vi.stubGlobal("fetch", reply(201, { id: 5, status: "pending" }));
    await createDebtPix({ debtId: "d1", attempt: 2, amountCents: 650, payerEmail: "a@b.co" });
    expect((calls[0].init.headers as Record<string, string>)["X-Idempotency-Key"]).toBe("debt-d1-2");
    expect(JSON.parse(String(calls[0].init.body))).toMatchObject({ transaction_amount: 6.5, payment_method_id: "pix", external_reference: "debt-d1" });
  });
});
