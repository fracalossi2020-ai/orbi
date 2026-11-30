"use client";
import Link from "next/link";
import { useEffect, useState, type MutableRefObject } from "react";
import { ErrorNote, Note, useLive } from "@/frontend/components/ui";
import { loadMercadoPago, type MpInstance } from "@/frontend/lib/mercadopago";
import { holdNotice } from "@/shared/card-payment";
import { brandName, expiry, type CardsState } from "./CardManager";

/**
 * Pedido da corrida com "Cartão pelo app": escolhe o cartão guardado e digita só o código de segurança, num campo do
 * Mercado Pago (iframe do provedor). `tokenRef` entrega o token no momento de pedir: o número do cartão nunca passa pela Orbi.
 */
export function CardPick({ totalCents, cardId, onCard, tokenRef }: {
  totalCents: number; cardId: string | null; onCard: (id: string | null) => void; tokenRef: MutableRefObject<null | (() => Promise<string>)>;
}) {
  const { data } = useLive<CardsState>("/api/account/cards", { live: false });
  const [mp, setMp] = useState<MpInstance | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const usable = data?.cards.filter((c) => !c.expired) ?? [];
  useEffect(() => {
    if (data && !cardId && usable[0]) onCard(usable[0].id);
  }, [data]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!data?.publicKey || !usable.length) return;
    let gone = false;
    loadMercadoPago(data.publicKey, data.sdkUrl).then((m) => { if (!gone) setMp(m); }).catch((e) => { if (!gone) setProblem((e as Error).message); });
    return () => { gone = true; };
  }, [data?.publicKey, data?.sdkUrl, usable.length]); // eslint-disable-line react-hooks/exhaustive-deps

  // Campo do código de segurança (CVV) do provedor; o token sai dele quando o passageiro pede a corrida.
  useEffect(() => {
    if (!mp || !cardId) { tokenRef.current = null; return; }
    let field: { unmount?(): void } | null = null;
    try {
      field = mp.fields.create("securityCode", { placeholder: "Código de segurança" });
      (field as { mount(id: string): void }).mount("orbi-cvv");
    } catch { setProblem("Não foi possível abrir o campo do código de segurança."); }
    const mpCardId = data?.cards.find((c) => c.id === cardId)?.mpCardId;
    tokenRef.current = async () => {
      try { return (await mp.fields.createCardToken({ cardId: mpCardId! })).id; }
      catch { throw new Error("Digite o código de segurança do cartão."); }
    };
    return () => { field?.unmount?.(); tokenRef.current = null; };
  }, [mp, cardId]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!data) return null;
  if (!usable.length) {
    return (
      <div className="space-y-2" data-testid="card-none">
        <Note>{data.cards.length ? "Seus cartões estão vencidos." : "Você ainda não guardou um cartão."} <Link className="font-semibold underline" href="/passageiro/conta#cartoes">Adicionar cartão</Link></Note>
      </div>
    );
  }
  return (
    <div className="space-y-2 rounded-2xl bg-surface-2 p-3" data-testid="card-pick">
      <label className="block text-sm font-semibold" htmlFor="orbi-card-select">Cartão</label>
      <select id="orbi-card-select" className="input" value={cardId ?? ""} onChange={(e) => onCard(e.target.value || null)}>
        {usable.map((c) => <option key={c.id} value={c.id}>{brandName(c.brand)} •••• {c.last4}{expiry(c) ? ` · vence ${expiry(c)}` : ""}</option>)}
      </select>
      <div>
        <span className="block text-sm font-semibold">Código de segurança</span>
        <div id="orbi-cvv" className="mt-1 min-h-11" />
      </div>
      <p className="text-xs text-muted" data-testid="hold-notice">{holdNotice(totalCents)}</p>
      <ErrorNote>{problem}</ErrorNote>
    </div>
  );
}
