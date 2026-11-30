import { ApiError, audit, requireUuid, route } from "@/backend/api";
import { checkRateLimit } from "@/backend/auth";
import { createDebtPixFor, publicDebt } from "@/backend/card";
import { PASSENGER_APP } from "@/shared/permissions";

/** Gera o Pix para quitar uma dívida de corrida (cartão recusado, valor acima do reservado). */
export const POST = route<{ id: string }>(async ({ user, params }) => {
  requireUuid(params.id);
  if (!checkRateLimit(`debt-pix:${user.id}`, 10, 60 * 60_000)) throw new ApiError(429, "Muitas tentativas de gerar Pix. Aguarde um pouco.");
  const debt = await createDebtPixFor(params.id, user.id);
  await audit(user.id, "debt.pix", "passenger_debt", params.id);
  return publicDebt(debt);
}, { roles: PASSENGER_APP });
