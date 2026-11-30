import { z } from "zod";
import { getDb } from "@/database";
import { ApiError, body, route } from "@/backend/api";
import { checkRateLimit } from "@/backend/auth";
import { addBlock, addCard, cardTokenSchema, openDebtsOf, publicCard, publicDebt, refreshDebtPix, savedCardsOf, DEBT_READ_MIN_MS } from "@/backend/card";
import { paymentRules } from "@/backend/rides";
import { clientIp } from "@/backend/security";
import { cardAvailabilityNote, cardConfigured, CARD_MAX_SAVED, cardSaveProblem, mpPublicKey, mpSdkUrl } from "@/shared/card-payment";
import { PASSENGER_APP } from "@/shared/permissions";

/** Cartões guardados, dívidas em aberto e o que o navegador precisa para o SDK (chave pública e endereço do SDK). */
export const GET = route(async ({ user }) => {
  const db = await getDb();
  const [cards, block, rules] = await Promise.all([savedCardsOf(db, user.id), addBlock(db, user.id), paymentRules(db)]);
  // Pix de dívida: consulta o provedor no máximo a cada 15 s por dívida (o resto é do poller).
  const debts = await openDebtsOf(db, user.id);
  const fresh = [];
  for (const d of debts) fresh.push(await refreshDebtPix(d, { timeoutMs: 4000, minIntervalMs: DEBT_READ_MIN_MS }).catch(() => d));
  const open = fresh.filter((d) => d.status === "open");
  const configured = cardConfigured(process.env);
  const avail = cardAvailabilityNote({ configured, ruleOn: rules.card, email: user.email });
  return {
    available: avail.available, note: avail.note, maxCards: CARD_MAX_SAVED,
    publicKey: avail.available || configured ? mpPublicKey(process.env) : "", sdkUrl: mpSdkUrl(process.env),
    cards: cards.map((c) => publicCard(c)),
    canAdd: avail.available && !cardSaveProblem(cards.length) && !block.blocked, addBlocked: block.blocked, addProblem: cardSaveProblem(cards.length),
    debtCents: open.reduce((a, d) => a + d.amountCents, 0), debts: open.map(publicDebt),
  };
}, { roles: PASSENGER_APP });

/** Guarda um cartão a partir do token do Brick. No máximo 2 por conta; bloqueado depois de 5 recusas seguidas em 24 h. */
export const POST = route(async ({ req, user }) => {
  if (!checkRateLimit(`card-add:${user.id}`, 10, 60 * 60_000)) throw new ApiError(429, "Muitas tentativas com cartão. Aguarde um pouco.");
  const db = await getDb();
  if (!cardConfigured(process.env) || !(await paymentRules(db)).card) throw new ApiError(409, "Cartão pelo app não está disponível agora.");
  const v = await body(req, z.object({ token: cardTokenSchema }));
  return addCard({ id: user.id, email: user.email }, v.token, clientIp(req));
}, { roles: PASSENGER_APP });
