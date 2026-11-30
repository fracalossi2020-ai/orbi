import { requireUuid, route } from "@/backend/api";
import { removeCard } from "@/backend/card";
import { PASSENGER_APP } from "@/shared/permissions";

/** Remove um cartão guardado (também some do provedor). */
export const DELETE = route<{ id: string }>(async ({ user, params }) => {
  requireUuid(params.id);
  await removeCard(user.id, params.id);
  return { ok: true };
}, { roles: PASSENGER_APP });
