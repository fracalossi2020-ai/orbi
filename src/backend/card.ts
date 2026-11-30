/**
 * Cartão pelo app (Mercado Pago): cartões guardados, reserva no pedido, captura no fim, cancelamento da reserva, dívida do passageiro.
 * As regras puras estão em src/shared/card-payment.ts. O número do cartão nunca chega aqui: só o token feito no navegador.
 * O crédito do motorista não passa por aqui: ele é lançado no fim da corrida (finishTrip), com ou sem captura.
 */
import { z } from "zod";
import { and, asc, desc, eq, gte, inArray, isNotNull, isNull, lte, or, sql } from "drizzle-orm";
import { getDb, schema as s, type Db } from "@/database";
import { getSetting } from "@/database/seed";
import { ApiError } from "./api-error";
import { audit } from "./audit-lite";
import { publish, rideChannel, STAFF_CHANNEL, userChannel } from "./bus";
import {
  cancelCardHold, cancelPixCharge, captureCardHold, createDebtPix, createMpCustomer, deleteMpCard, deleteMpCustomer, expectedLive, getPixCharge, reserveCardHold, safeError, saveMpCard, searchPixCharges,
} from "./payments";
import { rateLimitDb } from "./rate-limit-db";
import {
  CARD_ATTEMPTS_MESSAGE, CARD_ATTEMPTS_PER_ACCOUNT, CARD_ATTEMPTS_PER_IP, CARD_ATTEMPTS_WINDOW_MS, classifyMpFailure, failedHoldUntil, mpFailureNote, pendingFeeCents, pendingFeeNote, reservedCardProblem,
  CARD_BLOCKED_MESSAGE, CARD_CAPTURE_GIVE_UP_MS, CARD_RESERVE_RECHECK_MS, CARD_CHARGEBACK_WINDOW_DAYS, cardAddBlocked, cardExpired, cardHoldCents, cardOffered, cardCeilingMessage,
  cardSaveProblem, captureSplit, chargebackReviewNeeded, DEBT_PIX_EXPIRATION_MIN, DEBT_READ_MIN_INTERVAL_MS, CHARGEBACK_LEDGER_MARK, canRegenerateDebtPix, debtPaymentProblem,
  declineMessage, DEFAULT_CARD_SETTINGS, mapCardStatus, normalizeCardSettings, passengerDebtMessage, reserveProblem, type CardMpPayment, type CardSettings, type DebtReason,
} from "@/shared/card-payment";
import { MercadoPagoError, mapMercadoPagoStatus, paidPaymentProblem, pixPayerProblem } from "@/shared/pix-payment";
import { withKeyLock } from "@/shared/keyed-lock";

/** Token feito no navegador pelo SDK do provedor (nunca o número do cartão). */
export const cardTokenSchema = z.string().trim().min(8, "Cartão inválido.").max(200).regex(/^[A-Za-z0-9_-]+$/, "Cartão inválido.");

type PaymentRow = typeof s.payments.$inferSelect;
type DebtRow = typeof s.passengerDebts.$inferSelect;
const fail = (msg: string, status = 409): never => { throw new ApiError(status, msg); };

export const cardSettings = async (db: Db): Promise<CardSettings> =>
  normalizeCardSettings(await getSetting<Partial<CardSettings>>(db, "card", DEFAULT_CARD_SETTINGS));

async function notifyUser(db: Db, userId: string, title: string, body: string, link?: string) {
  await db.insert(s.notifications).values({ userId, title, body, link });
  publish(userChannel(userId), "notification");
}
async function notifyStaff(db: Db, title: string, body: string, link: string) {
  const staff = await db.select({ id: s.users.id }).from(s.users).where(and(inArray(s.users.role, ["admin", "gestor", "atendente"]), eq(s.users.status, "active")));
  for (const a of staff) await notifyUser(db, a.id, title, body, link);
}
function touch(ride: { passengerId: string; driverId: string | null; shareToken: string }) {
  publish(userChannel(ride.passengerId), "ride");
  if (ride.driverId) publish(userChannel(ride.driverId), "ride");
  publish(rideChannel(ride.shareToken), "ride");
  publish(STAFF_CHANNEL, "ride");
}

// ---------------------------------------------------------------- cartões guardados

export const savedCardsOf = (db: Db, userId: string) =>
  db.select().from(s.savedCards).where(eq(s.savedCards.userId, userId)).orderBy(asc(s.savedCards.createdAt));

/** O que o app mostra de cada cartão: nada além de bandeira, final e validade. */
export const publicCard = (c: typeof s.savedCards.$inferSelect, now = new Date()) =>
  ({ id: c.id, mpCardId: c.mpCardId, brand: c.brand, last4: c.last4, expMonth: c.expMonth, expYear: c.expYear, expired: cardExpired(c, now) });

export async function recordCardEvent(db: Db, userId: string, kind: "declined" | "approved", detail?: string) {
  await db.insert(s.cardEvents).values({ userId, kind, detail: detail?.slice(0, 60) });
}

/** Bloqueio de cartão novo e de nova reserva: 5 recusas em 24 h (aprovação não zera a janela). */
export async function addBlock(db: Db, userId: string) {
  const since = new Date(Date.now() - 24 * 3600_000);
  const rows = await db.select({ kind: s.cardEvents.kind, at: s.cardEvents.createdAt }).from(s.cardEvents)
    .where(and(eq(s.cardEvents.userId, userId), eq(s.cardEvents.kind, "declined"), gte(s.cardEvents.createdAt, since))).orderBy(desc(s.cardEvents.createdAt)).limit(20);
  return cardAddBlocked(rows, new Date());
}

/** Aviso à equipe de provedor fora do ar (credencial, rota ou serviço), no máximo um a cada 15 minutos por assunto. */
async function providerAlert(db: Db, what: string, e: unknown) {
  console.error(`[cartao] ${what}:`, safeError(e));
  if (await rateLimitDb(`card-outage:${what}`, 1, 15 * 60_000).catch(() => false)) {
    await notifyStaff(db, "Provedor de cartão indisponível", `${what}: ${mpFailureNote(e)}. Não é recusa de cartão: nada foi cobrado nem virou dívida. Confira a credencial e o Mercado Pago.`, "/admin/pagamentos");
  }
}

/** Teto de tentativas por dia (persistente): por conta e por IP. Conta também as aprovadas (teste de cartões roubados). */
async function cardAttemptAllowed(kind: "add" | "hold", userId: string, ip?: string | null) {
  const acct = await rateLimitDb(`card-${kind}-try:acct:${userId}`, CARD_ATTEMPTS_PER_ACCOUNT, CARD_ATTEMPTS_WINDOW_MS);
  const byIp = ip ? await rateLimitDb(`card-${kind}-try:ip:${ip}`, CARD_ATTEMPTS_PER_IP, CARD_ATTEMPTS_WINDOW_MS) : true;
  return acct && byIp;
}

/** Cliente do provedor DESTA conta (users.mp_customer_id): criado uma vez, com external_reference = id do usuário. */
async function customerOf(db: Db, user: { id: string; email: string }, legacy?: string) {
  const [u] = await db.select({ id: s.users.mpCustomerId }).from(s.users).where(eq(s.users.id, user.id));
  if (u?.id) return u.id;
  const id = legacy ?? await createMpCustomer(user.id, user.email);
  await db.update(s.users).set({ mpCustomerId: id }).where(and(eq(s.users.id, user.id), isNull(s.users.mpCustomerId)));
  return id;
}

/** Guarda um cartão novo a partir do token do navegador: no máximo 2 por conta, uma de cada vez, e não depois de 5 recusas em 24 h. */
export const addCard = (user: { id: string; email: string | null }, token: string, ip?: string | null) => withKeyLock(`card-add:${user.id}`, () => addCardLocked(user, token, ip));

async function addCardLocked(user: { id: string; email: string | null }, token: string, ip?: string | null) {
  const db = await getDb();
  if (pixPayerProblem(user.email)) fail("Para guardar um cartão, cadastre um e-mail na sua conta.");
  const saved = await savedCardsOf(db, user.id);
  const full = cardSaveProblem(saved.length);
  if (full) fail(full);
  if ((await addBlock(db, user.id)).blocked) fail(CARD_BLOCKED_MESSAGE, 429);
  if (!(await cardAttemptAllowed("add", user.id, ip))) fail(CARD_ATTEMPTS_MESSAGE, 429);
  try {
    const customerId = await customerOf(db, { id: user.id, email: user.email! }, saved[0]?.mpCustomerId);
    const card = await saveMpCard(customerId, token);
    if (saved.some((c) => c.mpCardId === card.mpCardId)) fail("Este cartão já está na sua conta.");
    let row;
    try { [row] = await db.insert(s.savedCards).values({ userId: user.id, mpCustomerId: customerId, ...card }).returning(); }
    catch (ins) { await deleteMpCard(customerId, card.mpCardId); throw ins; } // não deixa cartão órfão no provedor
    await audit(user.id, "card.add", "card", row.id, { brand: row.brand, last4: row.last4 });
    return publicCard(row);
  } catch (e) {
    if (e instanceof ApiError) throw e;
    if (e instanceof MercadoPagoError && e.code === "customer_conflict") {
      console.error("[cartao] guardar:", safeError(e));
      return fail("Não foi possível guardar o cartão com este e-mail. Fale com o suporte.");
    }
    const kind = classifyMpFailure(e);
    if (kind === "token") { console.error("[cartao] guardar:", safeError(e)); return fail("Não foi possível ler este cartão. Digite os dados de novo ou use outro cartão."); }
    if (kind === "refused") {
      console.error("[cartao] guardar:", safeError(e));
      await recordCardEvent(db, user.id, "declined", "save");
      return fail("Não foi possível guardar este cartão. Confira os dados ou use outro cartão.");
    }
    await providerAlert(db, "guardar cartão", e);
    return fail("O serviço de cartão está indisponível agora. Tente de novo em instantes.", 503);
  }
}

export async function removeCard(userId: string, cardId: string) {
  const db = await getDb();
  const [card] = await db.select().from(s.savedCards).where(and(eq(s.savedCards.id, cardId), eq(s.savedCards.userId, userId)));
  if (!card) fail("Cartão não encontrado.", 404);
  // Corrida aberta paga com este cartão: a reserva está nele, então a remoção espera o fim.
  const [open] = await db.select({ id: s.payments.id }).from(s.payments).innerJoin(s.rides, eq(s.rides.id, s.payments.rideId))
    .where(and(eq(s.rides.passengerId, userId), eq(s.payments.method, "card"), eq(s.payments.status, "reserved"),
      or(eq(s.payments.savedCardId, cardId), and(isNull(s.payments.savedCardId), eq(s.payments.cardLast4, card!.last4), eq(s.payments.cardBrand, card!.brand))))).limit(1);
  if (open) fail("Este cartão tem uma corrida em andamento ou uma cobrança em aberto. Remova depois que terminar.");
  await db.delete(s.savedCards).where(eq(s.savedCards.id, cardId));
  await deleteMpCard(card!.mpCustomerId, card!.mpCardId);
  await audit(userId, "card.remove", "card", cardId, { brand: card!.brand, last4: card!.last4 });
}

/** Remove todos os cartões da conta (exclusão da conta). Dentro da transação só o banco; o provedor é avisado depois. */
export async function dropAllCards(tx: Db, userId: string) {
  const [u] = await tx.select({ id: s.users.mpCustomerId }).from(s.users).where(eq(s.users.id, userId));
  const cards = await tx.delete(s.savedCards).where(eq(s.savedCards.userId, userId)).returning();
  await tx.update(s.users).set({ mpCustomerId: null }).where(eq(s.users.id, userId));
  return { cards, customerIds: [...new Set([u?.id, ...cards.map((c) => c.mpCustomerId)].filter((x): x is string => !!x))] };
}
/** Depois do commit: cartões e o cliente do provedor (best-effort; falha só vai para o log). */
export async function dropCardsAtProvider(o: { cards: { mpCustomerId: string; mpCardId: string }[]; customerIds: string[] }) {
  for (const c of o.cards) await deleteMpCard(c.mpCustomerId, c.mpCardId);
  for (const id of o.customerIds) await deleteMpCustomer(id);
}

// ---------------------------------------------------------------- reserva no pedido

export type CardHold = { externalId: string; amountCents: number; brand: string; last4: string; providerStatus: string; attempt: number; savedCardId: string };

/** Reservas que o provedor possa ter criado sem a resposta chegar: procura pela referência (id da corrida) e cancela as vivas. */
async function cancelStrayHolds(rideId: string, attempt: number) {
  try {
    for (const c of await searchPixCharges(rideId, 6000)) {
      const k = mapCardStatus(c.status, c.statusDetail);
      if (k === "reserved" || k === "in_review" || k === "challenge") await cancelCardHold(c.externalId, rideId, attempt);
    }
  } catch (e) { console.error("[cartao] procurar reserva perdida:", safeError(e)); }
}

/**
 * Reserva (capture=false) de estimativa + 30%, teto R$ 150. Recusada: lança erro (a corrida nem é criada) e conta para o bloqueio.
 * Aprovada: confere valor, referência e se o cartão usado é o salvo; devolve os dados para gravar junto com a corrida.
 * Chave de idempotência ride-<id>-card-1. Provedor fora do ar (401/403/404/5xx/rede) nunca conta como recusa.
 */
export async function placeCardHold(db: Db, o: { passengerId: string; email: string; rideId: string; totalCents: number; card: { cardId: string; token: string }; ip?: string | null }): Promise<CardHold> {
  if (!cardOffered(o.totalCents)) fail(cardCeilingMessage());
  const [card] = await db.select().from(s.savedCards).where(and(eq(s.savedCards.id, o.card.cardId), eq(s.savedCards.userId, o.passengerId)));
  if (!card) return fail("Cartão não encontrado. Escolha um cartão da sua conta.");
  if (cardExpired(card, new Date())) fail("Este cartão está vencido. Escolha outro.");
  if ((await addBlock(db, o.passengerId)).blocked) fail(CARD_BLOCKED_MESSAGE, 429);
  if (!(await cardAttemptAllowed("hold", o.passengerId, o.ip))) fail(CARD_ATTEMPTS_MESSAGE, 429);
  const amountCents = cardHoldCents(o.totalCents);
  const attempt = 1;
  let charge;
  try {
    charge = await reserveCardHold({ rideId: o.rideId, attempt, amountCents, token: o.card.token, customerId: card.mpCustomerId, brand: card.brand, payerEmail: o.email });
  } catch (e) {
    const failure = classifyMpFailure(e);
    if (failure === "token") {
      // CVV expirado ou já usado: não é recusa (não conta para o bloqueio), só pede para digitar de novo.
      console.error("[cartao] reservar:", safeError(e));
      return fail("O código de segurança expirou. Digite o código de novo para reservar.");
    }
    if (failure === "refused") {
      console.error("[cartao] reservar:", safeError(e));
      await recordCardEvent(db, o.passengerId, "declined", `http_${(e as { httpStatus?: number }).httpStatus}`);
      return fail("Não foi possível reservar no cartão. Confira o código de segurança, use outro cartão ou outra forma de pagamento.");
    }
    // Sem resposta ou provedor fora do ar: pode haver reserva criada que não chegou aqui. Cancela o que achar.
    await cancelStrayHolds(o.rideId, attempt);
    await providerAlert(db, "reserva no cartão", e);
    return fail("O serviço de cartão está indisponível agora. Tente de novo ou use outra forma de pagamento.", 503);
  }
  const kind = mapCardStatus(charge.status, charge.statusDetail);
  if (kind === "reserved") {
    const problem = reserveProblem(charge.raw, { rideId: o.rideId, amountCents, liveMode: expectedLive() });
    if (problem) {
      console.error("[cartao] reserva não confere:", problem);
      await cancelCardHold(charge.externalId, o.rideId, attempt);
      return fail("Não foi possível confirmar a reserva no cartão. Use outra forma de pagamento.");
    }
    // O cartão da resposta precisa ser o salvo: um token de outro cartão não vira "o cartão da conta" (teste de cartões roubados).
    const other = reservedCardProblem(charge.raw as CardMpPayment, card);
    if (other) {
      console.error("[cartao] cartão da reserva não confere:", other);
      await cancelCardHold(charge.externalId, o.rideId, attempt);
      await recordCardEvent(db, o.passengerId, "declined", "card_mismatch");
      await audit(o.passengerId, "card.mismatch", "card", card.id, { rideId: o.rideId });
      return fail(declineMessage("other")); // mesma mensagem da recusa: não ensina quem testa cartões roubados
    }
    await recordCardEvent(db, o.passengerId, "approved");
    return { externalId: charge.externalId, amountCents, brand: card.brand, last4: card.last4, providerStatus: charge.status, attempt, savedCardId: card.id };
  }
  // Qualquer outra resposta: nada fica reservado (cancela o que o provedor tenha criado) e a corrida não é criada.
  if (kind !== "declined") await cancelCardHold(charge.externalId, o.rideId, attempt);
  if (kind === "declined") await recordCardEvent(db, o.passengerId, "declined", String(charge.statusDetail ?? "rejected"));
  return fail(kind === "declined" ? declineMessage(charge.statusDetail) : declineMessage(kind === "challenge" ? "pending_challenge" : "other"));
}

/** Cancela uma reserva que não chegou a virar corrida (falha ao criar a corrida). */
export async function cancelOrphanHold(hold: CardHold, rideId: string) {
  await cancelCardHold(hold.externalId, rideId, hold.attempt);
}

/** Cancela a reserva da corrida (sem cobrança): corrida cancelada, sem motorista ou encerrada sem valor. Uma vez só. */
export async function releaseCardHold(rideId: string, why: string): Promise<boolean> {
  const db = await getDb();
  const [claimed] = await db.update(s.payments).set({ status: "released", note: why.slice(0, 200) })
    .where(and(eq(s.payments.rideId, rideId), eq(s.payments.method, "card"), eq(s.payments.status, "reserved"))).returning();
  if (!claimed) return false;
  if (claimed.externalId && !(await cancelCardHold(claimed.externalId, rideId, claimed.attempt))) {
    await db.update(s.payments).set({ note: `${why}; cancelamento no provedor não confirmado (a reserva vence sozinha)`.slice(0, 200) }).where(eq(s.payments.id, claimed.id));
    await notifyStaff(db, "Reserva de cartão sem cancelamento", `Não deu para cancelar a reserva da corrida ${rideId.slice(0, 8)} no provedor. Confira em Pagamentos.`, "/admin/pagamentos");
  }
  return true;
}

// ---------------------------------------------------------------- crédito do motorista preso

/** Créditos da corrida que seguem o prazo do cartão: o líquido e o bônus de campanha. */
const creditRows = (rideId: string) => and(eq(s.ledger.rideId, rideId), inArray(s.ledger.type, ["ride_net", "bonus"]), sql`${s.ledger.amountCents} > 0`);

/**
 * Libera o crédito do motorista de uma corrida (dívida quitada, revisão aprovada): volta ao prazo ORIGINAL (padrão ou de risco), nunca abaixo.
 * Sem prazo original gravado, libera na hora.
 */
export async function releaseCreditToBase(db: Db, rideId: string) {
  await db.update(s.ledger).set({ availableAt: sql`greatest(coalesce(${s.ledger.baseAvailableAt}, now()), now())` }).where(creditRows(rideId));
}

/**
 * Captura recusada ou pagamento em revisão: o motorista foi creditado, mas o crédito (líquido e bônus) fica "a liberar" até a dívida/revisão
 * ser resolvida, no máximo `card.failedHoldDays`. Passado o prazo, libera sozinho e a Orbi absorve. Nunca encurta um prazo que já era maior.
 */
export async function holdCreditUntilResolved(db: Db, rideId: string) {
  const days = (await cardSettings(db)).failedHoldDays;
  const rows = await db.select({ id: s.ledger.id, at: s.ledger.availableAt, base: s.ledger.baseAvailableAt }).from(s.ledger).where(creditRows(rideId));
  for (const row of rows) {
    await db.update(s.ledger).set({ availableAt: failedHoldUntil(new Date(), days, row.at), baseAvailableAt: row.base ?? row.at }).where(eq(s.ledger.id, row.id));
  }
}

// ---------------------------------------------------------------- dívida do passageiro

export async function createDebt(db: Db, o: { passengerId: string; rideId: string; amountCents: number; reason: DebtReason }) {
  if (o.amountCents <= 0) return null;
  const [row] = await db.insert(s.passengerDebts).values(o).onConflictDoNothing().returning();
  return row ?? null;
}

export async function openDebtsOf(db: Db, passengerId: string) {
  return db.select().from(s.passengerDebts).where(and(eq(s.passengerDebts.passengerId, passengerId), eq(s.passengerDebts.status, "open"))).orderBy(asc(s.passengerDebts.createdAt));
}
export async function passengerDebtCents(db: Db, passengerId: string) {
  const [{ total }] = await db.select({ total: sql<number>`coalesce(sum(${s.passengerDebts.amountCents}),0)::int` }).from(s.passengerDebts)
    .where(and(eq(s.passengerDebts.passengerId, passengerId), eq(s.passengerDebts.status, "open")));
  return total;
}
/** Conferência de quem pede corrida: dívida aberta bloqueia o pedido (qualquer forma de pagamento). */
export async function assertNoDebt(db: Db, passengerId: string) {
  const cents = await passengerDebtCents(db, passengerId);
  if (cents > 0) throw new ApiError(409, passengerDebtMessage(cents), "passenger_debt");
}

/** O que o passageiro vê de cada dívida: valor, motivo e o Pix, se houver. */
export function publicDebt(d: DebtRow) {
  const live = d.pixStatus === "pending";
  return {
    id: d.id, rideId: d.rideId, amountCents: d.amountCents, reason: d.reason, createdAt: d.createdAt,
    pix: d.pixAttempt > 0 ? {
      status: d.pixStatus, expiresAt: d.pixExpiresAt, copyPaste: live ? d.pixCopyPaste : null, qrBase64: live ? d.pixQrBase64 : null,
    } : null,
    canGeneratePix: canRegenerateDebtPix({ pixStatus: d.pixStatus, pixAttempt: d.pixAttempt }),
  };
}

/** Baixa da dívida: paga por Pix ou pela equipe (que cancela a cobrança Pix ainda viva). Uma vez só. */
export async function markDebtPaid(debtId: string, via: "pix" | "manual", note?: string): Promise<DebtRow | null> {
  const db = await getDb();
  const [done] = await db.update(s.passengerDebts).set({ status: "paid", paidVia: via, paidAt: new Date(), ...(via === "pix" ? { pixStatus: "paid" } : {}), ...(note ? { note: note.slice(0, 200) } : {}) })
    .where(and(eq(s.passengerDebts.id, debtId), eq(s.passengerDebts.status, "open"))).returning();
  if (!done) return null;
  // Captura recusada: o crédito do motorista que estava preso até a dívida ser quitada é liberado na hora.
  if (done.reason === "capture_failed") await releaseCreditToBase(db, done.rideId);
  await notifyUser(db, done.passengerId, "Pagamento recebido", "Obrigado! Você já pode pedir corridas de novo.", "/passageiro");
  return done;
}

export const staffMarkDebtPaid = async (debtId: string, reason: string) => {
  const db = await getDb();
  const [debt] = await db.select().from(s.passengerDebts).where(eq(s.passengerDebts.id, debtId));
  if (!debt) fail("Dívida não encontrada.", 404);
  const done = await markDebtPaid(debtId, "manual", `baixa manual: ${reason}`);
  if (!done) fail("Esta dívida já foi quitada.");
  // Cobrança Pix ainda viva: cancelada, para o passageiro não pagar duas vezes.
  if (debt!.pixStatus === "pending" && debt!.pixExternalId) await cancelPixCharge(debt!.pixExternalId);
  return done!;
};

/** Gera (ou gera de novo) o Pix da dívida, com chave de idempotência debt-<id>-<tentativa>. */
export const createDebtPixFor = (debtId: string, passengerId: string) => withKeyLock(`debt-pix:${debtId}`, async () => {
  const db = await getDb();
  const [debt] = await db.select().from(s.passengerDebts).where(and(eq(s.passengerDebts.id, debtId), eq(s.passengerDebts.passengerId, passengerId)));
  if (!debt || debt.status !== "open") return fail("Esta cobrança não está em aberto.", 404);
  if (!canRegenerateDebtPix({ pixStatus: debt.pixStatus, pixAttempt: debt.pixAttempt })) {
    return fail(debt.pixStatus === "pending" ? "Já existe um Pix em aberto para esta cobrança." : "Você já gerou o máximo de Pix para esta cobrança. Fale com o suporte.");
  }
  const [u] = await db.select({ email: s.users.email }).from(s.users).where(eq(s.users.id, passengerId));
  const emailProblem = pixPayerProblem(u?.email);
  if (emailProblem) fail(emailProblem);
  const attempt = debt.pixAttempt + 1;
  let charge;
  try { charge = await createDebtPix({ debtId, attempt, amountCents: debt.amountCents, payerEmail: u!.email! }); }
  catch (e) { console.error("[cartao] pix da dívida:", safeError(e)); return fail("Não foi possível gerar o Pix agora. Tente de novo em instantes.", 503); }
  const [saved] = await db.update(s.passengerDebts).set({
    pixAttempt: attempt, pixExternalId: charge.externalId, pixStatus: "pending", pixCopyPaste: charge.copyPaste, pixQrBase64: charge.qrBase64,
    pixExpiresAt: charge.expiresAt ?? new Date(Date.now() + DEBT_PIX_EXPIRATION_MIN * 60_000), lastCheckedAt: new Date(),
  }).where(and(eq(s.passengerDebts.id, debtId), eq(s.passengerDebts.status, "open"), eq(s.passengerDebts.pixAttempt, debt.pixAttempt))).returning();
  if (!saved) return fail("Outro pedido já está gerando este Pix. Aguarde um instante.");
  if (mapMercadoPagoStatus(charge.status, charge.statusDetail) !== "pending") await refreshDebtPix(saved, { fromCharge: charge });
  return saved;
});

/** Consulta o provedor sobre o Pix da dívida e baixa quando confirmado (valor, referência, moeda e modo conferidos). */
export async function refreshDebtPix(debt: DebtRow, opts: { timeoutMs?: number; minIntervalMs?: number; fromCharge?: Awaited<ReturnType<typeof getPixCharge>> } = {}) {
  const db = await getDb();
  if (debt.status !== "open" || debt.pixStatus !== "pending" || !debt.pixExternalId) return debt;
  if (!opts.fromCharge && opts.minIntervalMs && debt.lastCheckedAt && Date.now() - debt.lastCheckedAt.getTime() < opts.minIntervalMs) return debt;
  await db.update(s.passengerDebts).set({ lastCheckedAt: new Date() }).where(eq(s.passengerDebts.id, debt.id));
  let charge;
  try { charge = opts.fromCharge ?? await getPixCharge(debt.pixExternalId, opts.timeoutMs); }
  catch (e) { console.error("[cartao] consulta da dívida:", safeError(e)); return debt; }
  const kind = mapMercadoPagoStatus(charge.status, charge.statusDetail);
  if (kind === "paid") {
    const problem = debtPaymentProblem(charge.raw, { debtId: debt.id, amountCents: debt.amountCents, liveMode: expectedLive() });
    if (problem) {
      await db.update(s.passengerDebts).set({ pixStatus: "review", note: problem.slice(0, 200) }).where(and(eq(s.passengerDebts.id, debt.id), eq(s.passengerDebts.pixStatus, "pending")));
      await notifyStaff(db, "Pix de dívida para revisão", `A dívida ${debt.id.slice(0, 8)} recebeu um pagamento que não confere (${problem}).`, "/admin/pagamentos");
    } else await markDebtPaid(debt.id, "pix");
  } else if (kind === "failed" || kind === "expired" || kind === "refunded" || kind === "charged_back") {
    await db.update(s.passengerDebts).set({ pixStatus: kind === "expired" ? "expired" : "failed" }).where(and(eq(s.passengerDebts.id, debt.id), eq(s.passengerDebts.pixStatus, "pending")));
  }
  const [after] = await db.select().from(s.passengerDebts).where(eq(s.passengerDebts.id, debt.id));
  return after ?? debt;
}

// ---------------------------------------------------------------- captura no fim da corrida

/** Captura falhou de vez: a corrida fica sem pagamento no cartão, o motorista já foi pago e o valor vira dívida do passageiro. */
async function captureFailed(pay: PaymentRow, ride: typeof s.rides.$inferSelect, note: string) {
  const db = await getDb();
  const out = await db.transaction(async (tx) => {
    const [claimed] = await tx.update(s.payments).set({ status: "capture_failed", capturedCents: 0, note: note.slice(0, 200) })
      .where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"))).returning();
    if (!claimed) return null;
    await tx.update(s.rides).set({ paymentStatus: "failed" }).where(eq(s.rides.id, ride.id));
    await createDebt(tx as unknown as Db, { passengerId: ride.passengerId, rideId: ride.id, amountCents: ride.totalCents, reason: "capture_failed" });
    return claimed;
  });
  if (!out) return;
  if (pay.externalId) await cancelCardHold(pay.externalId, ride.id, pay.attempt); // libera o limite do cartão
  await holdCreditUntilResolved(db, ride.id); // o crédito do motorista fica a liberar até a dívida ser quitada (no máx. failedHoldDays)
  await audit(null, "payment.capture_failed", "payment", pay.id, { rideId: ride.id, note, amountCents: ride.totalCents });
  await notifyStaff(db, "Cobrança no cartão recusada", `A corrida ${ride.id.slice(0, 8)} não foi cobrada no cartão. O motorista já recebeu e o valor ficou como dívida do passageiro. Veja em Pagamentos.`, "/admin/pagamentos");
  await notifyUser(db, ride.passengerId, "Não conseguimos cobrar seu cartão", `O valor de ${(ride.totalCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} ficou em aberto. Pague por Pix em Conta > Pagamentos para voltar a pedir corridas.`, "/passageiro/conta");
  touch(ride);
}

async function captured(pay: PaymentRow, ride: typeof s.rides.$inferSelect, captureCents: number, debtCents: number, providerStatus: string) {
  const db = await getDb();
  const out = await db.transaction(async (tx) => {
    const [claimed] = await tx.update(s.payments).set({ status: "paid", paidVia: "provider", capturedCents: captureCents, providerStatus, note: null })
      .where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"))).returning();
    if (!claimed) return null;
    await tx.update(s.rides).set({ paymentStatus: "paid" }).where(eq(s.rides.id, ride.id));
    if (debtCents > 0) await createDebt(tx as unknown as Db, { passengerId: ride.passengerId, rideId: ride.id, amountCents: debtCents, reason: "over_reserve" });
    return claimed;
  });
  if (!out) return;
  if (debtCents > 0) {
    await notifyUser(db, ride.passengerId, "Valor acima do reservado", `A corrida passou do valor reservado no cartão. Cobramos ${(captureCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} e ${(debtCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} ficou em aberto. Pague por Pix em Conta > Pagamentos.`, "/passageiro/conta");
  }
  touch(ride);
}

/**
 * Fim da corrida no cartão: captura o valor final até o reservado. Final maior que o reservado: captura o reservado e a diferença
 * vira dívida. Recusada: o motorista já recebeu, a Orbi absorve e o passageiro fica com a dívida. Falha de rede: o poller tenta de novo
 * (consultando antes se o provedor já capturou) até CARD_CAPTURE_GIVE_UP_MS.
 */
export const captureCardRide = (rideId: string) => withKeyLock(`card-capture:${rideId}`, () => captureLocked(rideId));

/** Pagamento que a máquina não sabe resolver (valor não confere, captura presa, sem resposta por 24 h): vai para a equipe e o crédito fica preso. */
async function toReview(pay: PaymentRow, ride: typeof s.rides.$inferSelect, why: string, providerStatus?: string) {
  const db = await getDb();
  const [held] = await db.update(s.payments).set({ status: "review", note: why.slice(0, 200), ...(providerStatus ? { providerStatus } : {}) }).where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"))).returning();
  if (!held) return null;
  await holdCreditUntilResolved(db, ride.id);
  await audit(null, "payment.alert", "payment", pay.id, { rideId: ride.id, text: why });
  await notifyStaff(db, "Cobrança de cartão para revisão", `Corrida ${ride.id.slice(0, 8)}: ${why}.`, "/admin/pagamentos");
  return held;
}

async function captureLocked(rideId: string) {
  const db = await getDb();
  const [pay] = await db.select().from(s.payments).where(eq(s.payments.rideId, rideId));
  const [ride] = await db.select().from(s.rides).where(eq(s.rides.id, rideId));
  if (!pay || !ride || pay.method !== "card" || pay.status !== "reserved" || !pay.externalId || ride.status !== "completed") return pay ?? null;
  const { captureCents, debtCents } = captureSplit(ride.totalCents, pay.amountCents);
  if (captureCents <= 0) { await releaseCardHold(rideId, "corrida sem valor a cobrar"); return null; }
  const retry = pay.lastCheckedAt !== null;
  await db.update(s.payments).set({ lastCheckedAt: new Date() }).where(eq(s.payments.id, pay.id));
  const tooLong = !!ride.endedAt && Date.now() - ride.endedAt.getTime() > CARD_CAPTURE_GIVE_UP_MS;
  try {
    let charge = null as Awaited<ReturnType<typeof getPixCharge>> | null;
    // Repetição: o provedor pode já ter capturado (resposta perdida). Pergunta antes de capturar de novo.
    if (retry) { const cur = await getPixCharge(pay.externalId, 6000); if (mapCardStatus(cur.status, cur.statusDetail) === "captured") charge = cur; }
    if (!charge) charge = await captureCardHold(pay.externalId, rideId, pay.attempt, captureCents, "trip");
    const kind = mapCardStatus(charge.status, charge.statusDetail);
    if (kind === "captured") {
      const problem = paidPaymentProblem(charge.raw, { rideId, amountCents: captureCents, liveMode: expectedLive() });
      if (problem) return await toReview(pay, ride, `captura não confere (${problem})`, charge.status);
      await captured(pay, ride, captureCents, debtCents, charge.status);
    } else if (kind === "declined" || kind === "cancelled" || kind === "expired") {
      await captureFailed(pay, ride, `provedor: ${charge.status}${charge.statusDetail ? ` (${charge.statusDetail.slice(0, 60)})` : ""}`);
    } else if (tooLong) {
      // Captura presa (em análise, desconhecida, ainda só autorizada...) há mais de 24 h: não fica esperando para sempre.
      return await toReview(pay, ride, `captura presa no provedor (status ${charge.status.slice(0, 40)}) há mais de 24 h`, charge.status);
    } else {
      await db.update(s.payments).set({ note: "captura aguardando o provedor", providerStatus: charge.status }).where(eq(s.payments.id, pay.id));
    }
  } catch (e) {
    if (classifyMpFailure(e) === "refused") { console.error("[cartao] capturar:", safeError(e)); await captureFailed(pay, ride, mpFailureNote(e)); }
    else if (tooLong) await toReview(pay, ride, `sem resposta do provedor por 24 h (${mpFailureNote(e)})`);
    else {
      // Indisponível (rede, credencial, 5xx): tenta de novo no poller, avisa a equipe, nunca vira dívida.
      await providerAlert(db, "captura no cartão", e);
      await db.update(s.payments).set({ note: `captura aguardando o provedor (${mpFailureNote(e)})`.slice(0, 200) }).where(eq(s.payments.id, pay.id));
    }
  }
  const [after] = await db.select().from(s.payments).where(eq(s.payments.id, pay.id));
  return after ?? null;
}

/**
 * Passageiro cancelou depois que o motorista chegou e há taxa: captura a taxa da reserva (a diferença é liberada pelo provedor).
 * Recusada de verdade: cancela a reserva e a taxa vira dívida. Em erro de rede/provedor, consulta o pagamento antes de decidir; sem resposta,
 * guarda o valor na anotação e o poller repete com a MESMA chave (`-capture-fee`). Nunca gera dívida duplicada. Uma de cada vez por corrida.
 */
export const chargeCancelFee = (rideId: string, feeCents: number) => withKeyLock(`card-capture:${rideId}`, () => feeLocked(rideId, feeCents));

async function feeLocked(rideId: string, feeCents: number) {
  const db = await getDb();
  const [pay] = await db.select().from(s.payments).where(eq(s.payments.rideId, rideId));
  const [ride] = await db.select().from(s.rides).where(eq(s.rides.id, rideId));
  if (!pay || !ride || pay.method !== "card" || pay.status !== "reserved" || !pay.externalId) return;
  const repeat = pendingFeeCents(pay.note) !== null;
  type Outcome = { kind: "paid" } | { kind: "refused" } | { kind: "review"; why: string } | { kind: "unknown"; err?: unknown };
  const judge = (c: Awaited<ReturnType<typeof getPixCharge>>): Outcome => {
    const k = mapCardStatus(c.status, c.statusDetail);
    if (k === "captured") {
      const problem = paidPaymentProblem(c.raw, { rideId, amountCents: feeCents, liveMode: expectedLive() });
      return problem ? { kind: "review", why: `taxa de cancelamento não confere (${problem})` } : { kind: "paid" };
    }
    if (k === "declined" || k === "cancelled" || k === "expired") return { kind: "refused" };
    return { kind: "unknown" };
  };
  let out: Outcome;
  try {
    let charge = null as Awaited<ReturnType<typeof getPixCharge>> | null;
    if (repeat) { try { const cur = await getPixCharge(pay.externalId, 6000); if (mapCardStatus(cur.status, cur.statusDetail) === "captured") charge = cur; } catch { /* captura de novo, com a mesma chave */ } }
    out = judge(charge ?? await captureCardHold(pay.externalId, rideId, pay.attempt, feeCents, "fee"));
  } catch (e) {
    console.error("[cartao] taxa de cancelamento:", safeError(e));
    if (classifyMpFailure(e) === "refused") out = { kind: "refused" };
    else {
      // Rede ou provedor: a captura pode ter acontecido. Consulta antes de decidir.
      try { out = judge(await getPixCharge(pay.externalId, 6000)); if (out.kind === "unknown") out = { kind: "unknown", err: e }; }
      catch { out = { kind: "unknown", err: e }; }
    }
  }
  if (out.kind === "paid") {
    const [ok] = await db.update(s.payments).set({ status: "paid", paidVia: "provider", capturedCents: feeCents, note: "taxa de cancelamento" }).where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"))).returning();
    if (ok) await notifyUser(db, ride.passengerId, "Taxa de cancelamento", `Cobramos ${(feeCents / 100).toLocaleString("pt-BR", { style: "currency", currency: "BRL" })} no cartão porque o motorista já tinha chegado.`, "/passageiro/viagens");
    return;
  }
  if (out.kind === "review") { await toReview(pay, ride, out.why); return; }
  if (out.kind === "unknown") {
    if (ride.endedAt && Date.now() - ride.endedAt.getTime() > CARD_CAPTURE_GIVE_UP_MS) { await toReview(pay, ride, "taxa de cancelamento sem resposta do provedor por 24 h"); return; }
    if (out.err) await providerAlert(db, "taxa de cancelamento", out.err);
    await db.update(s.payments).set({ note: pendingFeeNote(feeCents) }).where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved")));
    return;
  }
  const [claimed] = await db.update(s.payments).set({ status: "capture_failed", capturedCents: 0, note: "taxa de cancelamento não cobrada" }).where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"))).returning();
  if (!claimed) return;
  await cancelCardHold(pay.externalId, rideId, pay.attempt);
  await createDebt(db, { passengerId: ride.passengerId, rideId, amountCents: feeCents, reason: "cancel_fee" });
  await notifyUser(db, ride.passengerId, "Taxa de cancelamento em aberto", "Não conseguimos cobrar a taxa de cancelamento no cartão. Pague por Pix em Conta > Pagamentos para voltar a pedir corridas.", "/passageiro/conta");
}

// ---------------------------------------------------------------- contestações

/** Contestações (chargeback) pagas por este motorista nos últimos 90 dias; 2 ou mais pedem revisão da equipe. */
export async function chargebackReview(driverId: string) {
  const db = await getDb();
  const since = new Date(Date.now() - CARD_CHARGEBACK_WINDOW_DAYS * 86_400_000);
  const [{ n }] = await db.select({ n: sql<number>`count(*)::int` }).from(s.ledger)
    .where(and(eq(s.ledger.driverId, driverId), eq(s.ledger.type, "payment_reversal"), gte(s.ledger.createdAt, since), sql`${s.ledger.description} like ${`%${CHARGEBACK_LEDGER_MARK}%`}`));
  if (!chargebackReviewNeeded(n)) return;
  await audit(null, "driver.chargeback_review", "driver", driverId, { chargebacks: n, days: CARD_CHARGEBACK_WINDOW_DAYS });
  await notifyStaff(db, "Motorista com contestações", `Um motorista teve ${n} contestações de cartão nos últimos ${CARD_CHARGEBACK_WINDOW_DAYS} dias. Revise em Motoristas.`, `/admin/motoristas`);
}

// ---------------------------------------------------------------- rotina do poller

const BATCH = 20;

/**
 * Chamada pelo poller dos pagamentos: captura corridas já encerradas que ficaram para trás (rede, queda), confere reservas de corridas
 * abertas que o provedor possa ter cancelado e acompanha os Pix de dívida.
 */
export async function pollCardPayments() {
  const db = await getDb();
  const due = await db.select({ rideId: s.payments.rideId }).from(s.payments).innerJoin(s.rides, eq(s.rides.id, s.payments.rideId))
    .where(and(eq(s.payments.method, "card"), eq(s.payments.status, "reserved"), isNotNull(s.payments.externalId), eq(s.rides.status, "completed")))
    .orderBy(sql`${s.payments.lastCheckedAt} asc nulls first`).limit(BATCH);
  for (const p of due) await captureCardRide(p.rideId).catch((e) => console.error("[cartao]", safeError(e)));

  // Reserva ainda 'reserved' de corrida cancelada ou sem motorista (cancelamento no provedor que falhou, queda no meio): libera.
  // Espera 10 min do fim da corrida para não correr com a cobrança da taxa de cancelamento, e pula a que tem taxa pendente.
  const orphan = await db.select({ rideId: s.payments.rideId }).from(s.payments).innerJoin(s.rides, eq(s.rides.id, s.payments.rideId))
    .where(and(eq(s.payments.method, "card"), eq(s.payments.status, "reserved"), inArray(s.rides.status, ["cancelled", "no_driver"]),
      or(isNull(s.payments.note), sql`${s.payments.note} not like '%(fee:%'`), lte(s.rides.endedAt, new Date(Date.now() - 10 * 60_000)))).limit(BATCH);
  for (const o of orphan) await releaseCardHold(o.rideId, "corrida encerrada sem cobrança").catch((e) => console.error("[cartao]", safeError(e)));

  // Taxa de cancelamento sem resposta do provedor: repete com a mesma chave (consultando antes).
  const fees = await db.select({ rideId: s.payments.rideId, note: s.payments.note }).from(s.payments)
    .where(and(eq(s.payments.method, "card"), eq(s.payments.status, "reserved"), sql`${s.payments.note} like '%(fee:%'`)).limit(BATCH);
  for (const f of fees) { const cents = pendingFeeCents(f.note); if (cents) await chargeCancelFee(f.rideId, cents).catch((e) => console.error("[cartao]", safeError(e))); }

  const stale = await db.select().from(s.payments).innerJoin(s.rides, eq(s.rides.id, s.payments.rideId))
    .where(and(eq(s.payments.method, "card"), eq(s.payments.status, "reserved"), isNotNull(s.payments.externalId), inArray(s.rides.status, ["scheduled", "searching", "accepted", "arrived", "in_progress"]),
      or(isNull(s.payments.lastCheckedAt), lte(s.payments.lastCheckedAt, new Date(Date.now() - CARD_RESERVE_RECHECK_MS))))).limit(BATCH);
  for (const { payments: pay } of stale) {
    await db.update(s.payments).set({ lastCheckedAt: new Date() }).where(eq(s.payments.id, pay.id));
    try {
      const c = await getPixCharge(pay.externalId!, 4000);
      const kind = mapCardStatus(c.status, c.statusDetail);
      if (kind === "cancelled" || kind === "expired" || kind === "declined") {
        // Segue 'reserved': se a corrida terminar, a captura falha e o valor vira dívida (o motorista já está pago). Só avisa, uma vez.
        const [held] = await db.update(s.payments).set({ providerStatus: c.status, note: "reserva cancelada ou vencida no provedor" }).where(and(eq(s.payments.id, pay.id), eq(s.payments.status, "reserved"), isNull(s.payments.note))).returning();
        if (held) await notifyStaff(db, "Reserva de cartão perdida", `A reserva da corrida ${pay.rideId.slice(0, 8)} deixou de valer no provedor. Se a corrida terminar, o valor vira dívida do passageiro.`, "/admin/pagamentos");
      }
    } catch (e) { console.error("[cartao] conferir reserva:", safeError(e)); }
  }

  const debts = await db.select().from(s.passengerDebts).where(and(eq(s.passengerDebts.status, "open"), eq(s.passengerDebts.pixStatus, "pending"), isNotNull(s.passengerDebts.pixExternalId)))
    .orderBy(sql`${s.passengerDebts.lastCheckedAt} asc nulls first`).limit(BATCH);
  for (const d of debts) await refreshDebtPix(d, { timeoutMs: 4000 }).catch((e) => console.error("[cartao]", safeError(e)));
}

export const DEBT_READ_MIN_MS = DEBT_READ_MIN_INTERVAL_MS;
