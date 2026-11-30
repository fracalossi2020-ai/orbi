import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { schema as s, type Db } from "@/database";
import { getSetting } from "@/database/seed";
import { DEFAULT_DEBT_LIMIT_CENTS, debtLevel } from "@/shared/debt";

/** Limite de dívida em centavos (configuração `debt` em /admin/configuracoes). */
export async function debtLimitCents(db: Db): Promise<number> {
  const v = await getSetting<{ limitCents?: number }>(db, "debt", { limitCents: DEFAULT_DEBT_LIMIT_CENTS });
  return Number.isInteger(v.limitCents) && v.limitCents! >= 0 ? v.limitCents! : DEFAULT_DEBT_LIMIT_CENTS;
}

/** Chave Pix de recebimento da Orbi, para o motorista quitar. Vazia até o admin preencher. */
export async function orbiPix(db: Db): Promise<{ key: string; name: string }> {
  const v = await getSetting<{ key?: string; name?: string }>(db, "orbiPix", {});
  return { key: v.key ?? "", name: v.name ?? "" };
}

/** Saldo de vários motoristas de uma vez (centavos). Quem não tem lançamento fica com 0. */
export async function balancesOf(db: Db, ids: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>(ids.map((id) => [id, 0]));
  if (!ids.length) return out;
  const rows = await db.select({ id: s.ledger.driverId, total: sql<number>`coalesce(sum(${s.ledger.amountCents}),0)::int` }).from(s.ledger).where(inArray(s.ledger.driverId, ids)).groupBy(s.ledger.driverId);
  for (const r of rows) out.set(r.id, r.total);
  return out;
}

/**
 * Saldo DISPONÍVEL de vários motoristas: o total menos o "a liberar" (créditos de cartão ainda presos). Crédito preso não paga dívida:
 * um motorista com R$ 200 de comissão a acertar e R$ 200 presos no cartão deve R$ 200 de verdade.
 */
export async function availableBalancesOf(db: Db, ids: string[]): Promise<Map<string, number>> {
  const out = await balancesOf(db, ids);
  if (!ids.length) return out;
  const held = await db.select({ id: s.ledger.driverId, total: sql<number>`coalesce(sum(${s.ledger.amountCents}),0)::int` }).from(s.ledger)
    .where(and(inArray(s.ledger.driverId, ids), gt(s.ledger.amountCents, 0), gt(s.ledger.availableAt, new Date()))).groupBy(s.ledger.driverId);
  for (const h of held) out.set(h.id, (out.get(h.id) ?? 0) - h.total);
  return out;
}

/** Ids bloqueados por dívida (saldo disponível <= -limite) entre os informados. */
export async function blockedByDebt(db: Db, ids: string[]): Promise<Set<string>> {
  const limit = await debtLimitCents(db);
  const balances = await availableBalancesOf(db, ids);
  return new Set(ids.filter((id) => debtLevel(balances.get(id) ?? 0, limit) === "blocked"));
}

/**
 * "A liberar": créditos de corridas no cartão ainda dentro do prazo (ledger.available_at no futuro). Só o disponível
 * (saldo - a liberar) pode ser sacado. Dinheiro e Pix não têm prazo (available_at nulo): a regra deles não muda.
 */
export async function heldCentsOf(db: Db, driverId: string): Promise<number> {
  const [{ held }] = await db.select({ held: sql<number>`coalesce(sum(${s.ledger.amountCents}),0)::int` }).from(s.ledger)
    .where(and(eq(s.ledger.driverId, driverId), gt(s.ledger.amountCents, 0), gt(s.ledger.availableAt, new Date())));
  return held;
}
