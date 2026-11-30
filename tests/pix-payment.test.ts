import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canRegenerate, creatingAction, describeMpError, expectedLiveMode, idempotencyKey, mapMercadoPagoStatus, mercadoPagoBase, MercadoPagoError, mpExpirationIso,
  needsCharge, paidPaymentProblem, pixPayerProblem, PIX_CREATING_GIVE_UP_MS, PIX_MAX_ATTEMPTS, reusableCharge, reversalAmountCents, STAFF_MANUAL_PAY_FROM, STAFF_REGENERATE_FROM,
} from "@/shared/pix-payment";
import { pixPollMs, pixReconcileEveryMs, pixReconcileMinAgeMs } from "@/shared/pix-payment";
import { paymentConfigProblems, paymentConfigWarnings, runtimeConfigProblems } from "@/shared/runtime-config";
import { cancelPixCharge, createPixCharge, getPixCharge, paymentAvailability, safeError, searchPixCharges } from "@/backend/payments";
import { DEFAULT_PAYMENT_RULES } from "@/shared/payment-methods";

const RIDE = "11111111-2222-3333-4444-555555555555";
const prod = { NODE_ENV: "production", DATABASE_URL: "postgres://x", TRUST_PROXY_HOPS: "1", APP_URL: "https://orbi.example.com" };

describe("status do Mercado Pago", () => {
  it("mapeia todos os status conhecidos", () => {
    expect(mapMercadoPagoStatus("approved")).toBe("paid");
    for (const s of ["pending", "in_process", "authorized"]) expect(mapMercadoPagoStatus(s)).toBe("pending");
    expect(mapMercadoPagoStatus("rejected")).toBe("failed");
    expect(mapMercadoPagoStatus("cancelled")).toBe("failed");
    expect(mapMercadoPagoStatus("cancelled", "expired")).toBe("expired");
    expect(mapMercadoPagoStatus("refunded")).toBe("refunded");
    expect(mapMercadoPagoStatus("charged_back")).toBe("charged_back");
    expect(mapMercadoPagoStatus("in_mediation")).toBe("mediation");
  });
  it("status desconhecido ou ausente vira alerta, nunca pago", () => {
    for (const s of ["novo_status", "", undefined, null, 5]) expect(mapMercadoPagoStatus(s)).toBe("unknown");
  });
});

describe("conferência do pagamento aprovado (M3)", () => {
  const ok = { transaction_amount: 12.34, external_reference: RIDE, currency_id: "BRL", live_mode: true };
  const expect_ = { rideId: RIDE, amountCents: 1234, liveMode: true as boolean | null };
  it("aceita quando tudo confere", () => expect(paidPaymentProblem(ok, expect_)).toBeNull());
  it("recusa valor diferente (menor ou maior)", () => {
    expect(paidPaymentProblem({ ...ok, transaction_amount: 1.23 }, expect_)).toMatch(/valor/);
    expect(paidPaymentProblem({ ...ok, transaction_amount: 12.35 }, expect_)).toMatch(/valor/);
    expect(paidPaymentProblem({ ...ok, transaction_amount: "abc" }, expect_)).toMatch(/valor/);
  });
  it("trata centavos de ponto flutuante (0,1 + 0,2)", () => {
    expect(paidPaymentProblem({ ...ok, transaction_amount: 0.1 + 0.2 }, { ...expect_, amountCents: 30 })).toBeNull();
  });
  it("recusa referência de outra corrida e moeda diferente", () => {
    expect(paidPaymentProblem({ ...ok, external_reference: "outra" }, expect_)).toMatch(/referência/);
    expect(paidPaymentProblem({ ...ok, currency_id: "USD" }, expect_)).toMatch(/moeda/);
  });
  it("live_mode: confere com o ambiente; null não confere", () => {
    expect(paidPaymentProblem({ ...ok, live_mode: false }, expect_)).toMatch(/modo/);
    expect(paidPaymentProblem({ ...ok, live_mode: undefined }, expect_)).toMatch(/modo/);
    expect(paidPaymentProblem({ ...ok, live_mode: false }, { ...expect_, liveMode: false })).toBeNull();
    expect(paidPaymentProblem({ ...ok, live_mode: false }, { ...expect_, liveMode: null })).toBeNull();
  });
  it("modo esperado pelo ambiente", () => {
    expect(expectedLiveMode({ ...prod, MERCADOPAGO_ACCESS_TOKEN: "APP_USR-1" })).toBe(true);
    expect(expectedLiveMode({ MERCADOPAGO_ACCESS_TOKEN: "TEST-1" })).toBe(false);
    expect(expectedLiveMode({ MERCADOPAGO_ACCESS_TOKEN: "APP_USR-1" })).toBeNull();
  });
});

describe("idempotência, expiração e retomada", () => {
  it("chave determinística por corrida e tentativa", () => {
    expect(idempotencyKey(RIDE, 1)).toBe(`ride-${RIDE}-1`);
    expect(idempotencyKey(RIDE, 1)).toBe(idempotencyKey(RIDE, 1));
    expect(idempotencyKey(RIDE, 2)).not.toBe(idempotencyKey(RIDE, 1));
  });
  it("date_of_expiration em ISO com fuso de Brasília, 45 min à frente", () => {
    expect(mpExpirationIso(new Date("2026-11-28T15:00:00.000Z"))).toBe("2026-11-28T12:45:00.000-03:00");
    expect(mpExpirationIso(new Date("2026-11-28T02:30:00.000Z"))).toBe("2026-11-28T00:15:00.000-03:00");
  });
  it("reaproveita cobrança viva ou paga da mesma corrida e valor; ignora mortas e de outro valor", () => {
    const base = { external_reference: RIDE, transaction_amount: 10 };
    const dead = { ...base, id: 1, status: "cancelled" };
    const live = { ...base, id: 2, status: "pending" };
    const paid = { ...base, id: 3, status: "approved" };
    expect(reusableCharge([dead], { rideId: RIDE, amountCents: 1000 })).toBeNull();
    expect(reusableCharge([dead, live], { rideId: RIDE, amountCents: 1000 })?.id).toBe(2);
    expect(reusableCharge([live, paid], { rideId: RIDE, amountCents: 1000 })?.id).toBe(3);
    expect(reusableCharge([live], { rideId: RIDE, amountCents: 1100 })).toBeNull();
    expect(reusableCharge([{ ...live, external_reference: "x" }], { rideId: RIDE, amountCents: 1000 })).toBeNull();
    expect(reusableCharge([], { rideId: RIDE, amountCents: 1000 })).toBeNull();
  });
  it("'creating' é retomado e desiste depois de 15 min", () => {
    const now = new Date("2026-11-28T12:00:00Z");
    expect(creatingAction(new Date(now.getTime() - 60_000), now)).toBe("retry");
    expect(creatingAction(new Date(now.getTime() - PIX_CREATING_GIVE_UP_MS - 1), now)).toBe("give_up");
  });
});

describe("novo Pix e baixa manual (A2)", () => {
  it("passageiro só regera de falha ou vencimento, até o limite", () => {
    expect(canRegenerate("failed", 1)).toBe(true);
    expect(canRegenerate("expired", PIX_MAX_ATTEMPTS - 1)).toBe(true);
    expect(canRegenerate("expired", PIX_MAX_ATTEMPTS)).toBe(false);
    for (const s of ["pending", "paid", "creating", "review", "refunded"]) expect(canRegenerate(s, 1)).toBe(false);
  });
  it("equipe: nunca regera nem dá baixa em pago ou devolvido", () => {
    for (const s of ["paid", "refunded"]) { expect(STAFF_REGENERATE_FROM).not.toContain(s); expect(STAFF_MANUAL_PAY_FROM).not.toContain(s); }
    expect(STAFF_REGENERATE_FROM).not.toContain("pending");
    expect(STAFF_MANUAL_PAY_FROM).toContain("pending");
  });
  it("estorno vira ajuste negativo do mesmo líquido", () => {
    expect(reversalAmountCents(850)).toBe(-850);
    expect(reversalAmountCents(-850)).toBe(-850);
  });
});

describe("total zero e e-mail (M4)", () => {
  it("total zero não cobra", () => { expect(needsCharge(0)).toBe(false); expect(needsCharge(1)).toBe(true); });
  it("sem e-mail não há Pix pelo app", () => {
    expect(pixPayerProblem(null)).toMatch(/e-mail/);
    expect(pixPayerProblem("  ")).toMatch(/e-mail/);
    expect(pixPayerProblem("a@b.co")).toBeNull();
  });
});

describe("erro do provedor sem dados sensíveis (B3)", () => {
  it("guarda só status, código e causa curta", () => {
    const e = describeMpError(400, { message: "invalid", cause: [{ code: 4050, description: "payer.email must be valid" }], payer: { email: "segredo@x.com" }, qr_code: "000201..." });
    expect(e.message).toBe("Mercado Pago: HTTP 400 código 4050 (payer.email must be valid)");
    expect(e.message).not.toMatch(/segredo|000201/);
    expect(e.permanent).toBe(true);
  });
  it("erros temporários não são permanentes", () => {
    for (const st of [408, 429, 500, 503]) expect(new MercadoPagoError(st, "", "").permanent).toBe(false);
  });
  it("safeError não vaza objeto", () => { expect(safeError({ payer: "x" })).toBe("erro desconhecido"); });
});

describe("configuração (B2) e endereço da API", () => {
  it("produção de verdade recusa token de teste e troca do endereço", () => {
    expect(runtimeConfigProblems({ ...prod, MERCADOPAGO_ACCESS_TOKEN: "TEST-123" }).join()).toMatch(/TEST-/);
    expect(runtimeConfigProblems({ ...prod, MERCADOPAGO_API_BASE: "http://x" }).join()).toMatch(/MERCADOPAGO_API_BASE/);
    expect(paymentConfigProblems({ ...prod, MERCADOPAGO_ACCESS_TOKEN: "APP_USR-1" })).toEqual([]);
  });
  it("fora de produção o token de teste vale, e o de produção com posição manual gera aviso", () => {
    expect(paymentConfigProblems({ MERCADOPAGO_ACCESS_TOKEN: "TEST-1" })).toEqual([]);
    expect(paymentConfigWarnings({ MERCADOPAGO_ACCESS_TOKEN: "APP_USR-1", ALLOW_MANUAL_LOCATION: "true" })).toHaveLength(1);
    expect(paymentConfigWarnings({ MERCADOPAGO_ACCESS_TOKEN: "APP_USR-1" })).toEqual([]);
    expect(paymentConfigWarnings({ MERCADOPAGO_ACCESS_TOKEN: "TEST-1", ALLOW_MANUAL_LOCATION: "true" })).toEqual([]);
  });
  it("endereço próprio só fora de produção de verdade", () => {
    expect(mercadoPagoBase({ MERCADOPAGO_API_BASE: "http://localhost:3105/" })).toBe("http://localhost:3105");
    expect(mercadoPagoBase({ ...prod, MERCADOPAGO_API_BASE: "http://localhost:3105" })).toBe("https://api.mercadopago.com");
    expect(mercadoPagoBase({})).toBe("https://api.mercadopago.com");
  });
});

describe("tempos ajustáveis só fora de produção de verdade", () => {
  it("testes mudam; produção de verdade usa o padrão e recusa a variável", () => {
    expect(pixPollMs({ PRUMO_PIX_POLL_MS: "1500" })).toBe(1500);
    expect(pixPollMs({})).toBe(20_000);
    expect(pixPollMs({ PRUMO_PIX_POLL_MS: "5" })).toBe(20_000);
    expect(pixReconcileEveryMs({ ...prod, PRUMO_PIX_RECONCILE_EVERY_MS: "1000" })).toBe(60 * 60_000);
    expect(pixReconcileMinAgeMs({ ...prod, PRUMO_PIX_RECONCILE_MIN_AGE_MS: "1000" })).toBe(12 * 3600_000);
    expect(paymentConfigProblems({ ...prod, PRUMO_PIX_POLL_MS: "1500" }).join()).toMatch(/PRUMO_PIX_POLL_MS/);
  });
});

describe("disponibilidade do Pix pelo app (B1, M4)", () => {
  const OLD = process.env.MERCADOPAGO_ACCESS_TOKEN;
  afterEach(() => { if (OLD === undefined) delete process.env.MERCADOPAGO_ACCESS_TOKEN; else process.env.MERCADOPAGO_ACCESS_TOKEN = OLD; });
  it("sem token: indisponível", () => {
    delete process.env.MERCADOPAGO_ACCESS_TOKEN;
    expect(paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: "a@b.co" }).pix.available).toBe(false);
  });
  it("com token: regra do painel desliga; conta sem e-mail recusa com mensagem", () => {
    process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-x";
    expect(paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: "a@b.co" }).pix.available).toBe(true);
    expect(paymentAvailability({ ...DEFAULT_PAYMENT_RULES, pix: false }, { payerEmail: "a@b.co" }).pix.available).toBe(false);
    const semEmail = paymentAvailability(DEFAULT_PAYMENT_RULES, { payerEmail: null }).pix;
    expect(semEmail.available).toBe(false);
    expect(semEmail.note).toMatch(/e-mail/);
  });
});

describe("chamadas ao Mercado Pago (fetch simulado)", () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const reply = (status: number, body: unknown) => vi.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify(body), { status }); });
  beforeEach(() => { calls.length = 0; process.env.MERCADOPAGO_ACCESS_TOKEN = "TEST-token"; process.env.MERCADOPAGO_API_BASE = "http://mp.local"; });
  afterEach(() => { vi.unstubAllGlobals(); delete process.env.MERCADOPAGO_ACCESS_TOKEN; delete process.env.MERCADOPAGO_API_BASE; });

  it("cria com chave determinística, expiração explícita e devolve QR em imagem", async () => {
    vi.stubGlobal("fetch", reply(201, {
      id: 99, status: "pending", date_of_expiration: "2026-11-28T12:45:00.000-03:00",
      point_of_interaction: { transaction_data: { qr_code: "000201abc", qr_code_base64: "iVBOR" } },
    }));
    const c = await createPixCharge({ rideId: RIDE, attempt: 2, amountCents: 1234, payerEmail: "a@b.co" });
    expect(calls[0].url).toBe("http://mp.local/v1/payments");
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers["X-Idempotency-Key"]).toBe(`ride-${RIDE}-2`);
    expect(headers.Authorization).toBe("Bearer TEST-token");
    const sent = JSON.parse(String(calls[0].init.body));
    expect(sent).toMatchObject({ transaction_amount: 12.34, payment_method_id: "pix", external_reference: RIDE, payer: { email: "a@b.co" } });
    expect(sent.date_of_expiration).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}-03:00$/);
    expect(c).toMatchObject({ externalId: "99", copyPaste: "000201abc", qrBase64: "iVBOR" });
    expect(c.expiresAt?.toISOString()).toBe("2026-11-28T15:45:00.000Z");
  });
  it("busca por external_reference", async () => {
    vi.stubGlobal("fetch", reply(200, { results: [{ id: 5, status: "pending", external_reference: RIDE }] }));
    const list = await searchPixCharges(RIDE);
    expect(calls[0].url).toContain(`/v1/payments/search?external_reference=${RIDE}`);
    expect(list.map((c) => c.externalId)).toEqual(["5"]);
  });
  it("consulta e cancela", async () => {
    vi.stubGlobal("fetch", reply(200, { id: 7, status: "approved" }));
    expect((await getPixCharge("7")).status).toBe("approved");
    await cancelPixCharge("7");
    expect(calls[1].init.method).toBe("PUT");
    expect(JSON.parse(String(calls[1].init.body))).toEqual({ status: "cancelled" });
  });
  it("erro do provedor vira MercadoPagoError sem o corpo", async () => {
    vi.stubGlobal("fetch", reply(400, { message: "bad", cause: [{ code: 1, description: "x" }], payer: { email: "segredo@x.com" } }));
    const err = await createPixCharge({ rideId: RIDE, attempt: 1, amountCents: 100, payerEmail: "a@b.co" }).catch((e) => e);
    expect(err).toBeInstanceOf(MercadoPagoError);
    expect(String(err.message)).not.toMatch(/segredo/);
  });
});
