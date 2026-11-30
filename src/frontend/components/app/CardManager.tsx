"use client";
import { useEffect, useRef, useState } from "react";
import { Icon } from "@/frontend/components/Icon";
import { api, ErrorNote, Note, useAction, useLive } from "@/frontend/components/ui";
import { loadMercadoPago, type MpBrick } from "@/frontend/lib/mercadopago";
import { brl } from "@/shared/pricing";
import { DEBT_REASON_LABEL, type DebtReason } from "@/shared/card-payment";

export type CardInfo = { id: string; mpCardId: string; brand: string; last4: string; expMonth: number | null; expYear: number | null; expired: boolean };
export type DebtInfo = {
  id: string; amountCents: number; reason: DebtReason; canGeneratePix: boolean;
  pix: { status: string | null; expiresAt: string | null; copyPaste: string | null; qrBase64: string | null } | null;
};
export type CardsState = {
  available: boolean; note: string; maxCards: number; publicKey: string; sdkUrl: string; cards: CardInfo[];
  canAdd: boolean; addBlocked: boolean; addProblem: string | null; debtCents: number; debts: DebtInfo[];
};

const BRAND: Record<string, string> = { visa: "Visa", master: "Mastercard", elo: "Elo", amex: "American Express", hipercard: "Hipercard", debvisa: "Visa débito", debmaster: "Mastercard débito" };
export const brandName = (b: string) => BRAND[b] ?? b.toUpperCase();
export const expiry = (c: { expMonth: number | null; expYear: number | null }) => (c.expMonth && c.expYear ? `${String(c.expMonth).padStart(2, "0")}/${String(c.expYear).slice(-2)}` : "");

/** Formulário do Mercado Pago (Card Payment Brick) só para guardar o cartão: o número fica dentro dos campos do provedor. */
function AddCard({ state, onSaved, onClose }: { state: CardsState; onSaved: () => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [loading, setLoading] = useState(true);
  const { error, run, setError } = useAction();
  useEffect(() => {
    let brick: MpBrick | null = null;
    let gone = false;
    (async () => {
      try {
        const mp = await loadMercadoPago(state.publicKey, state.sdkUrl);
        const made = await mp.bricks().create("cardPayment", "orbi-card-brick", {
          // O Brick pede um valor só para calcular parcelas; nada é cobrado aqui, o token serve para guardar o cartão.
          initialization: { amount: 10 },
          customization: { paymentMethods: { maxInstallments: 1 }, visual: { texts: { formSubmit: "Guardar cartão" } } },
          callbacks: {
            onReady: () => setLoading(false),
            onError: () => setError("Não foi possível abrir o formulário de cartão. Tente de novo."),
            onSubmit: async (data: { token?: string }) => {
              if (!data.token) throw new Error("sem token");
              // Recusado (ou erro): rejeita, para o formulário do provedor mostrar a falha e deixar tentar de novo.
              const saved = await run(async () => { await api("/api/account/cards", { body: { token: data.token } }); onSaved(); return true; });
              if (!saved) throw new Error("cartão não guardado");
            },
          },
        });
        if (gone) made.unmount(); else brick = made;
      } catch (e) { if (!gone) { setLoading(false); setError((e as Error).message); } }
    })();
    return () => { gone = true; brick?.unmount(); };
  }, [state.publicKey, state.sdkUrl]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <div className="mt-3 space-y-3 rounded-2xl bg-surface-2 p-3" data-testid="card-brick">
      <p className="text-xs text-muted">O número do cartão vai direto para o Mercado Pago. A Orbi guarda só a bandeira, o final e a validade.</p>
      <div id="orbi-card-brick" ref={box} className="min-h-24" />
      {loading && <p className="text-sm text-muted">Carregando o formulário seguro…</p>}
      <ErrorNote>{error}</ErrorNote>
      <button type="button" className="btn btn-ghost w-full" onClick={onClose}>Cancelar</button>
    </div>
  );
}

function DebtRow({ d, reload }: { d: DebtInfo; reload: () => void }) {
  const { busy, error, run } = useAction();
  const [copied, setCopied] = useState(false);
  const pix = d.pix;
  const live = pix?.status === "pending";
  return (
    <li className="space-y-2 py-3" data-testid="card-debt">
      <div className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 text-sm font-medium">{DEBT_REASON_LABEL[d.reason] ?? "Valor em aberto"}</span>
        <span className="num font-semibold text-danger" data-testid="debt-value">{brl(d.amountCents)}</span>
      </div>
      {live ? (
        <div className="space-y-2" data-testid="debt-pix">
          <p className="text-sm font-semibold">Pague com Pix{pix?.expiresAt ? ` até ${new Date(pix.expiresAt).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : ""}</p>
          {/* eslint-disable-next-line @next/next/no-img-element */}
          {pix?.qrBase64 && <img src={`data:image/png;base64,${pix.qrBase64}`} alt="QR Code do Pix" width={176} height={176} className="mx-auto size-44 rounded-xl bg-white p-2" />}
          {pix?.copyPaste && (
            <>
              <textarea readOnly className="input text-xs" value={pix.copyPaste} aria-label="Código Pix da cobrança" />
              <button type="button" className="btn btn-soft w-full" onClick={() => { navigator.clipboard?.writeText(pix.copyPaste!).then(() => setCopied(true)).catch(() => null); }}>{copied ? "Código copiado" : "Copiar código"}</button>
            </>
          )}
          <p className="text-xs text-muted">Assim que o pagamento for confirmado, você volta a pedir corridas.</p>
        </div>
      ) : (
        <>
          {pix && (pix.status === "expired" || pix.status === "failed") && <Note tone="warn">O Pix anterior venceu ou falhou. Gere outro.</Note>}
          {pix?.status === "review" && <Note tone="warn">Estamos conferindo o seu pagamento. A equipe da Orbi resolve.</Note>}
          {d.canGeneratePix && pix?.status !== "review"
            ? <button type="button" className="btn btn-primary w-full" disabled={busy} onClick={() => run(async () => { await api(`/api/account/debts/${d.id}/pix`, { body: {} }); reload(); })}>Pagar por Pix</button>
            : pix?.status !== "review" && <Note>Você já gerou o máximo de Pix para esta cobrança. Fale com o suporte.</Note>}
        </>
      )}
      <ErrorNote>{error}</ErrorNote>
    </li>
  );
}

/** Conta > Pagamentos: cartões guardados (até 2) e valores em aberto. */
export function CardManager() {
  const { data, reload } = useLive<CardsState>("/api/account/cards", { live: false });
  const [adding, setAdding] = useState(false);
  const { busy, error, run } = useAction();
  const hasLivePix = !!data?.debts.some((d) => d.pix?.status === "pending");
  useEffect(() => {
    if (!hasLivePix) return;
    const t = setInterval(reload, 6000);
    return () => clearInterval(t);
  }, [hasLivePix, reload]);
  if (!data) return null;
  return (
    <section id="cartoes" className="card scroll-mt-24 space-y-3 p-5" aria-labelledby="cartoes-titulo" data-testid="cards-section">
      <div>
        <h2 id="cartoes-titulo" className="display text-xl">Pagamentos</h2>
        <p className="mt-1 text-sm text-muted">Cartões para pagar pelo app. Reservamos um valor no pedido e cobramos só o valor final da corrida.</p>
      </div>
      {data.debts.length > 0 && (
        <div className="rounded-2xl border-2 border-danger p-3" data-testid="debts-box">
          <p className="font-semibold">Você tem <span className="num text-danger">{brl(data.debtCents)}</span> em aberto</p>
          <p className="text-sm text-muted">Enquanto houver valor em aberto, não dá para pedir corridas. Pague por Pix abaixo.</p>
          <ul className="mt-1 divide-y divide-line">{data.debts.map((d) => <DebtRow key={d.id} d={d} reload={reload} />)}</ul>
        </div>
      )}
      {!data.available && <Note>{data.note.startsWith("Aguardando") ? "Cartão pelo app entra após o contrato com o provedor de pagamentos." : `Cartão pelo app: ${data.note}`}</Note>}
      {data.cards.length > 0 && (
        <ul className="divide-y divide-line" aria-label="Cartões guardados">
          {data.cards.map((c) => (
            <li key={c.id} className="flex items-center gap-3 py-3" data-testid="saved-card">
              <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-surface-2 text-brand"><Icon name="card" size={20} /></span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-semibold">{brandName(c.brand)} <span className="num">•••• {c.last4}</span></span>
                <span className="block text-xs text-muted">{c.expired ? "Vencido" : expiry(c) ? `Vence em ${expiry(c)}` : ""}</span>
              </span>
              <button type="button" className="btn btn-ghost btn-sm max-md:min-h-11" disabled={busy} aria-label={`Remover cartão final ${c.last4}`}
                onClick={() => run(async () => { await api(`/api/account/cards/${c.id}`, { method: "DELETE" }); reload(); })}>Remover</button>
            </li>
          ))}
        </ul>
      )}
      <ErrorNote>{error}</ErrorNote>
      {data.available && !adding && (
        data.canAdd
          ? <button type="button" className="btn btn-soft w-full" onClick={() => setAdding(true)}><Icon name="plus" size={18} />Adicionar cartão</button>
          : <Note>{data.addBlocked ? "Muitas recusas seguidas. Por segurança, não dá para adicionar outro cartão nas próximas 24 horas." : data.addProblem}</Note>
      )}
      {adding && <AddCard state={data} onSaved={() => { setAdding(false); reload(); }} onClose={() => setAdding(false)} />}
    </section>
  );
}
