import type { PaymentMethod, PaymentRules } from "@/shared/payment-methods";
import { DEFAULT_PAYMENT_RULES } from "@/shared/payment-methods";
import { describeMpError, MercadoPagoError, expectedLiveMode, idempotencyKey, mercadoPagoBase, mpExpirationIso, pixPayerProblem, type MpPayment } from "@/shared/pix-payment";
import { cardAvailabilityNote, cardCancelKey, cardCaptureKey, cardConfigured, cardIdempotencyKey, debtIdempotencyKey, debtReference } from "@/shared/card-payment";

function pixAvailability(rules: PaymentRules, ctx: { payerEmail?: string | null }) {
  if (!process.env.MERCADOPAGO_ACCESS_TOKEN) return { available: false, note: "Aguardando contrato com o provedor de pagamentos." };
  if (!rules.pix) return { available: false, note: "Desligado pela Orbi no momento." };
  // `payerEmail` ausente (undefined) = cotação sem conta; null/vazio = conta sem e-mail: o provedor exige um.
  const problem = ctx.payerEmail === undefined ? null : pixPayerProblem(ctx.payerEmail);
  return problem ? { available: false, note: problem } : { available: true, note: "Cobrança gerada ao fim da viagem." };
}

function cardAvailability(rules: PaymentRules, ctx: { payerEmail?: string | null }) {
  // `payerEmail` ausente (undefined) = cotação sem conta; null/vazio = conta sem e-mail.
  return cardAvailabilityNote({ configured: cardConfigured(process.env), ruleOn: rules.card, email: ctx.payerEmail === undefined ? "ok@ok" : ctx.payerEmail });
}

/**
 * Direto ao motorista (dinheiro, Pix na chave dele, maquininha dele): operacionais, ligados ou desligados no painel.
 * Pix pelo app: integração com Mercado Pago escrita conforme a API pública, AINDA NÃO TESTADA com credencial real.
 * Cartão pelo app: tokenização só no navegador (SDK do provedor); aqui o servidor só recebe o token. TAMBÉM NÃO TESTADO com credencial real.
 */
export const paymentAvailability = (rules: PaymentRules = DEFAULT_PAYMENT_RULES, ctx: { payerEmail?: string | null } = {}): Record<PaymentMethod, { available: boolean; note: string }> => {
  const off = { available: false, note: "Desligado pela Orbi no momento." };
  return {
    cash: rules.cash ? { available: true, note: "Pague direto ao motorista." } : off,
    pix_driver: rules.pix_driver ? { available: true, note: "QR Code do Pix do motorista no fim da viagem." } : off,
    card_machine: rules.card_machine ? { available: true, note: "Débito ou crédito na maquininha do motorista." } : off,
    pix: pixAvailability(rules, ctx),
    card: cardAvailability(rules, ctx),
  };
};

export type PixCharge = {
  externalId: string; copyPaste: string | null; qrBase64: string | null; expiresAt: Date | null; status: string; statusDetail: string | null; raw: MpPayment;
};

const token = () => {
  const t = process.env.MERCADOPAGO_ACCESS_TOKEN;
  if (!t) throw new Error("Pix não configurado.");
  return t;
};
const api = (path: string) => `${mercadoPagoBase(process.env)}${path}`;

/** Chamada ao provedor. Erros viram MercadoPagoError (status, código e causa curta) e só isso vai para o log. */
async function mp(path: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
  const { timeoutMs = 10000, ...rest } = init;
  const res = await fetch(api(path), { ...rest, headers: { Authorization: `Bearer ${token()}`, "Content-Type": "application/json", ...(rest.headers ?? {}) }, signal: AbortSignal.timeout(timeoutMs) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw describeMpError(res.status, data);
  return data as Record<string, unknown>;
}

/** Erro seguro para o log: nunca o corpo, o pagador, o QR Code nem cabeçalhos. */
export const safeError = (e: unknown) => (e instanceof Error ? e.message : "erro desconhecido").slice(0, 200);

function toCharge(data: Record<string, unknown>): PixCharge {
  const td = (data.point_of_interaction as { transaction_data?: { qr_code?: string; qr_code_base64?: string } } | undefined)?.transaction_data;
  const exp = typeof data.date_of_expiration === "string" ? new Date(data.date_of_expiration) : null;
  return {
    externalId: String(data.id), copyPaste: td?.qr_code ?? null, qrBase64: td?.qr_code_base64 ?? null,
    expiresAt: exp && !Number.isNaN(exp.getTime()) ? exp : null, status: String(data.status ?? ""), statusDetail: data.status_detail ? String(data.status_detail) : null, raw: data as MpPayment,
  };
}

/** Cria a cobrança. A chave de idempotência é determinística (corrida + tentativa): repetir a chamada não cobra duas vezes. */
export async function createPixCharge(input: { rideId: string; attempt: number; amountCents: number; payerEmail: string }): Promise<PixCharge> {
  const data = await mp("/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": idempotencyKey(input.rideId, input.attempt) },
    body: JSON.stringify({
      transaction_amount: input.amountCents / 100,
      description: `Corrida Orbi ${input.rideId.slice(0, 8)}`,
      payment_method_id: "pix",
      payer: { email: input.payerEmail },
      external_reference: input.rideId,
      date_of_expiration: mpExpirationIso(new Date()),
    }),
  });
  return toCharge(data);
}

/** Cobranças já criadas para a corrida (retomada depois de queda entre criar no provedor e gravar aqui). */
export async function searchPixCharges(rideId: string, timeoutMs = 10000): Promise<PixCharge[]> {
  const data = await mp(`/v1/payments/search?external_reference=${encodeURIComponent(rideId)}&sort=date_created&criteria=desc`, { timeoutMs });
  return ((data.results as Record<string, unknown>[] | undefined) ?? []).map(toCharge);
}

/** Estado atual da cobrança no provedor (resposta completa, para conferir valor, referência e modo). */
export async function getPixCharge(externalId: string, timeoutMs = 10000): Promise<PixCharge> {
  return toCharge(await mp(`/v1/payments/${encodeURIComponent(externalId)}`, { timeoutMs }));
}

/** Cancela uma cobrança ainda pendente (baixa manual da equipe). Falha não é erro: o prazo vence sozinho. */
export async function cancelPixCharge(externalId: string): Promise<void> {
  try { await mp(`/v1/payments/${encodeURIComponent(externalId)}`, { method: "PUT", body: JSON.stringify({ status: "cancelled" }), timeoutMs: 5000 }); }
  catch (e) { console.error("[mercadopago] cancelar:", safeError(e)); }
}

export const expectedLive = () => expectedLiveMode(process.env);

// ---------------------------------------------------------------- cartão (Mercado Pago)

export type SavedCardData = { mpCardId: string; brand: string; last4: string; expMonth: number | null; expYear: number | null };

/**
 * Cliente do Mercado Pago DESTA conta: criado uma vez, com external_reference = id do usuário, e o id fica guardado em users.mp_customer_id.
 * Nunca se reaproveita o cliente de outro usuário só porque o e-mail é igual (e-mail reciclado = cartões de outra pessoa).
 * Se o provedor disser que o e-mail já tem cliente, só vale se ele for deste mesmo usuário.
 */
export async function createMpCustomer(userId: string, email: string): Promise<string> {
  try {
    const created = await mp("/v1/customers", { method: "POST", body: JSON.stringify({ email, external_reference: userId }), timeoutMs: 8000 });
    return String(created.id);
  } catch (e) {
    if (!(e instanceof MercadoPagoError) || e.httpStatus !== 400 || e.code !== "101") throw e;
    const found = await mp(`/v1/customers/search?email=${encodeURIComponent(email)}`, { timeoutMs: 8000 });
    const mine = (found.results as { id?: unknown; external_reference?: unknown }[] | undefined)?.find((c) => c.id && c.external_reference === userId);
    if (!mine) throw new MercadoPagoError(409, "customer_conflict", "cliente do e-mail pertence a outra conta");
    return String(mine.id);
  }
}

/** Apaga o cliente no provedor (exclusão da conta). Falha não impede a exclusão: só vai para o log. */
export async function deleteMpCustomer(customerId: string): Promise<void> {
  try { await mp(`/v1/customers/${encodeURIComponent(customerId)}`, { method: "DELETE", timeoutMs: 8000 }); }
  catch (e) { console.error("[mercadopago] remover cliente:", safeError(e)); }
}

/** Guarda o cartão (a partir do token feito no navegador) no cliente do provedor. */
export async function saveMpCard(customerId: string, token: string): Promise<SavedCardData> {
  const c = await mp(`/v1/customers/${encodeURIComponent(customerId)}/cards`, { method: "POST", body: JSON.stringify({ token }), timeoutMs: 10000 });
  const brand = String((c.payment_method as { id?: unknown } | undefined)?.id ?? "cartao").slice(0, 30);
  const num = (v: unknown) => (Number.isInteger(Number(v)) && Number(v) > 0 ? Number(v) : null);
  return { mpCardId: String(c.id), brand, last4: String(c.last_four_digits ?? "").replace(/\D/g, "").slice(-4), expMonth: num(c.expiration_month), expYear: num(c.expiration_year) };
}

/** Remove o cartão do provedor. Falha não impede de tirá-lo da conta. */
export async function deleteMpCard(customerId: string, cardId: string): Promise<void> {
  try { await mp(`/v1/customers/${encodeURIComponent(customerId)}/cards/${encodeURIComponent(cardId)}`, { method: "DELETE", timeoutMs: 8000 }); }
  catch (e) { console.error("[mercadopago] remover cartão:", safeError(e)); }
}

/**
 * Reserva (capture=false) no cartão salvo. O token vem do navegador (código de segurança digitado no campo do provedor).
 * Chave de idempotência ride-<id>-card-<tentativa>. Recusa costuma voltar como HTTP 201 com status "rejected".
 */
export async function reserveCardHold(input: { rideId: string; attempt: number; amountCents: number; token: string; customerId: string; brand: string; payerEmail: string }): Promise<PixCharge> {
  const data = await mp("/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": cardIdempotencyKey(input.rideId, input.attempt) },
    body: JSON.stringify({
      transaction_amount: input.amountCents / 100, token: input.token, installments: 1, payment_method_id: input.brand, capture: false,
      description: `Corrida Orbi ${input.rideId.slice(0, 8)}`, external_reference: input.rideId, three_d_secure_mode: "optional",
      payer: { type: "customer", id: input.customerId, email: input.payerEmail },
    }),
  });
  return toCharge(data);
}

/** Captura parte (ou toda) da reserva: transaction_amount menor que o reservado cobra só esse valor. */
export async function captureCardHold(externalId: string, rideId: string, attempt: number, amountCents: number, what: "trip" | "fee"): Promise<PixCharge> {
  const data = await mp(`/v1/payments/${encodeURIComponent(externalId)}`, {
    method: "PUT", headers: { "X-Idempotency-Key": cardCaptureKey(rideId, attempt, what) },
    body: JSON.stringify({ capture: true, transaction_amount: amountCents / 100 }), timeoutMs: 10000,
  });
  return toCharge(data);
}

/** Cancela a reserva (nada é cobrado). Devolve false se o provedor não confirmou: a reserva vence sozinha. */
export async function cancelCardHold(externalId: string, rideId: string, attempt: number): Promise<boolean> {
  try {
    await mp(`/v1/payments/${encodeURIComponent(externalId)}`, { method: "PUT", headers: { "X-Idempotency-Key": cardCancelKey(rideId, attempt) }, body: JSON.stringify({ status: "cancelled" }), timeoutMs: 8000 });
    return true;
  } catch (e) { console.error("[mercadopago] cancelar reserva:", safeError(e)); return false; }
}

/** Devolve o valor capturado ao passageiro (estorno total, pedido da equipe). Chave de idempotência por pagamento. */
export async function refundCardPayment(externalId: string, paymentId: string): Promise<void> {
  await mp(`/v1/payments/${encodeURIComponent(externalId)}/refunds`, { method: "POST", headers: { "X-Idempotency-Key": `refund-${paymentId}` }, body: JSON.stringify({}), timeoutMs: 10000 });
}

/** Pix para quitar a dívida do passageiro (referência debt-<id>). */
export async function createDebtPix(input: { debtId: string; attempt: number; amountCents: number; payerEmail: string }): Promise<PixCharge> {
  const data = await mp("/v1/payments", {
    method: "POST", headers: { "X-Idempotency-Key": debtIdempotencyKey(input.debtId, input.attempt) },
    body: JSON.stringify({
      transaction_amount: input.amountCents / 100, description: `Orbi: valor em aberto ${input.debtId.slice(0, 8)}`, payment_method_id: "pix",
      payer: { email: input.payerEmail }, external_reference: debtReference(input.debtId), date_of_expiration: mpExpirationIso(new Date()),
    }),
  });
  return toCharge(data);
}
