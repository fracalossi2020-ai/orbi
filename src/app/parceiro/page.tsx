import { requireRole } from "@/backend/guard";
import { PartnerShell } from "@/frontend/components/food/partner/PartnerShell";

/** Qualquer conta logada abre (como o antigo /loja): não é um acesso de loja de verdade. */
export default async function Page() {
  const user = await requireRole(["passenger", "driver", "admin", "gestor", "atendente"]);
  return <PartnerShell userName={user.name || "Você"} />;
}
