"use client";
import QRCode from "qrcode";
import { useEffect, useState } from "react";
import { Note } from "@/frontend/components/ui";
import type { PartnerCtx } from "./ctx";
import { Title } from "./bits";

/** Link da loja e QR code para imprimir (o QR é gerado no navegador com a biblioteca que o app já usa no Pix). */
export function LinkTab({ ctx }: { ctx: PartnerCtx }) {
  const [url, setUrl] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const [msg, setMsg] = useState("");
  const [canShare, setCanShare] = useState(false);

  useEffect(() => { setUrl(`${location.origin}/passageiro/food/${ctx.store.id}`); setCanShare(typeof navigator.share === "function"); }, [ctx.store.id]);
  useEffect(() => {
    if (!url) return;
    let alive = true;
    QRCode.toDataURL(url, { margin: 1, width: 640, errorCorrectionLevel: "M", color: { dark: "#02060E", light: "#FFFFFF" } }).then((d) => { if (alive) setQr(d); }).catch(() => { if (alive) setQr(null); });
    return () => { alive = false; };
  }, [url]);

  const copy = async () => {
    try { await navigator.clipboard.writeText(url); setMsg("Link copiado."); }
    catch { setMsg("Não deu para copiar sozinho. Selecione o link e copie."); }
  };
  const share = async () => { try { await navigator.share({ title: ctx.store.name, text: `Peça de ${ctx.store.name} pelo Orbi Food`, url }); } catch { /* cancelou */ } };

  return (
    <div className="space-y-5">
      <div className="print:hidden"><Title sub="Cole na bio do Instagram, no WhatsApp ou imprima o cartaz com o QR.">Link e QR da loja</Title></div>

      <section aria-label="Link da loja" className="card space-y-3 p-4 print:hidden">
        <label className="block text-sm font-semibold">Link da {ctx.store.name}
          <input className="input mt-1" readOnly value={url} aria-label="Link da loja" onFocus={(e) => e.currentTarget.select()} data-testid="store-link" />
        </label>
        <div className="flex flex-wrap gap-2">
          <button type="button" className="btn btn-primary min-w-0 flex-1" onClick={copy}>Copiar link</button>
          {canShare && <button type="button" className="btn btn-soft min-w-0 flex-1" onClick={share}>Compartilhar</button>}
          <button type="button" className="btn btn-soft min-w-0 flex-1" onClick={() => window.print()}>Imprimir cartaz</button>
        </div>
        <p role="status" className="min-h-5 text-sm font-semibold text-ok">{msg}</p>
      </section>

      <section aria-label="Cartaz com QR code" className="mx-auto max-w-sm rounded-3xl border border-line bg-white p-6 text-center text-[#02060E] print:max-w-none print:border-0" data-testid="poster">
        <p className="text-sm font-semibold tracking-wide text-[#536071]">PEÇA PELO ORBI FOOD</p>
        <h2 className="display mt-1 text-3xl">{ctx.store.name}</h2>
        {qr ? (
          // eslint-disable-next-line @next/next/no-img-element -- QR gerado no navegador (data URL)
          <img src={qr} alt={`QR code que abre o cardápio de ${ctx.store.name}`} width={288} height={288} className="mx-auto mt-4 size-72 max-w-full" />
        ) : <div className="mx-auto mt-4 grid size-72 max-w-full place-items-center rounded-2xl bg-[#F1F4F8] text-sm text-[#536071]">Gerando o QR…</div>}
        <p className="mt-3 text-sm font-semibold">Aponte a câmera do celular</p>
        <p className="mt-1 break-all text-xs text-[#536071]">{url}</p>
      </section>
      <div className="print:hidden"><Note>Na demonstração o link abre o cardápio no app e pede login. Quando o Orbi Food abrir, o link vai direto para a sua loja.</Note></div>
    </div>
  );
}
