"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@/frontend/components/Icon";
import { OrbiFoodLogo } from "@/frontend/components/OrbiFoodLogo";
import { configOf, patchShop, shopOf, useFoodState, useNow, type ShopState } from "@/frontend/lib/food-storage";
import { FOOD_STORES } from "@/shared/food/demo-data";
import { canTransition } from "@/shared/food/order-state";
import { fakePanelOrder, nextOrderNumber, seedPanelOrders, type PanelOrder } from "@/shared/food/partner-orders";
import { endPause, setManualOpen, setMode, startPause, storeStatus, type StoreConfig } from "@/shared/food/store-status";
import type { PartnerCtx, PartnerTab } from "./ctx";
import { HoursTab } from "./HoursTab";
import { LinkTab } from "./LinkTab";
import { MenuTab } from "./MenuTab";
import { MoneyTab } from "./MoneyTab";
import { OrdersTab } from "./OrdersTab";
import { PerformanceTab } from "./PerformanceTab";
import { TodayTab } from "./TodayTab";

const NAV: { id: PartnerTab; label: string; icon: string }[] = [
  { id: "inicio", label: "Início", icon: "home" },
  { id: "pedidos", label: "Pedidos", icon: "clipboard" },
  { id: "horarios", label: "Horários", icon: "calendar" },
  { id: "desempenho", label: "Desempenho", icon: "chart" },
  { id: "cardapio", label: "Cardápio", icon: "bag" },
  { id: "dinheiro", label: "Seu dinheiro", icon: "wallet" },
  { id: "link", label: "Link e QR", icon: "qr" },
];
/** Barra de baixo no celular: o que mais se usa, e "Mais" com o resto. */
const MOBILE: { id: PartnerTab; label: string; icon: string }[] = [
  { id: "inicio", label: "Início", icon: "home" }, { id: "pedidos", label: "Pedidos", icon: "clipboard" }, { id: "cardapio", label: "Cardápio", icon: "bag" },
  { id: "dinheiro", label: "Dinheiro", icon: "wallet" }, { id: "mais", label: "Mais", icon: "menu" },
];
const MORE: PartnerTab[] = ["mais", "horarios", "desempenho", "link"];
const TABS = new Set<string>([...NAV.map((n) => n.id), "mais"]);

/** Um beep curto gerado na hora (sem arquivo de som). Silencioso se o navegador não deixar. */
function beep() {
  try {
    const AC = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AC) return;
    const c = new AC(), o = c.createOscillator(), g = c.createGain();
    o.type = "sine"; o.frequency.value = 880; g.gain.value = 0.12;
    o.connect(g); g.connect(c.destination); o.start(); o.stop(c.currentTime + 0.25);
    setTimeout(() => { void c.close(); }, 500);
  } catch { /* sem áudio */ }
}

/** Painel do vendedor do Orbi Food (demonstração): tudo no aparelho, sem servidor. */
export function PartnerShell({ userName }: { userName: string }) {
  const { state, update } = useFoodState();
  const now = useNow(1000);
  const [storeId, setStoreId] = useState(FOOD_STORES[0].id);
  const [tab, setTab] = useState<PartnerTab>("inicio");
  const [alertText, setAlertText] = useState("");
  const store = FOOD_STORES.find((s) => s.id === storeId)!;
  const shop: ShopState = shopOf(state, storeId);
  const soundRef = useRef(false);
  const waitingRef = useRef(0);
  soundRef.current = shop.sound;

  // A aba vem do #endereço (abrir direto, voltar e avançar do navegador).
  useEffect(() => {
    const read = () => { const h = location.hash.slice(1); if (TABS.has(h)) setTab(h as PartnerTab); };
    read();
    addEventListener("hashchange", read);
    return () => removeEventListener("hashchange", read);
  }, []);
  const go = useCallback((t: PartnerTab) => { setTab(t); try { history.replaceState(null, "", `#${t}`); } catch { /* sem histórico */ } window.scrollTo({ top: 0 }); }, []);

  // Primeiro acesso à loja: pedidos de exemplo.
  const needsSeed = !!state && shop.orders === null;
  useEffect(() => {
    if (needsSeed) patchShop(update, storeId, (sh) => (sh.orders === null ? { ...sh, orders: seedPanelOrders(storeId, Date.now()) } : sh));
  }, [needsSeed, storeId, update]);

  const simulate = useCallback((sid: string) => {
    let created: PanelOrder | null = null;
    patchShop(update, sid, (sh) => {
      const list = sh.orders ?? [];
      created = fakePanelOrder(sid, nextOrderNumber(list, sid), "pending", 0, Date.now(), true);
      return { ...sh, orders: [created, ...list].slice(0, 40) };
    });
    const o = created as PanelOrder | null;
    if (o) { setAlertText(`Novo pedido ${o.code} de ${o.customer}!`); if (soundRef.current) beep(); }
  }, [update]);

  // Na demonstração, um pedido novo chega a cada 60 s (no máximo 4 esperando resposta).
  useEffect(() => {
    setAlertText("");
    const t = setInterval(() => { if (waitingRef.current < 4) simulate(storeId); }, 60_000);
    return () => clearInterval(t);
  }, [storeId, simulate]);
  useEffect(() => {
    if (!alertText) return;
    const t = setTimeout(() => setAlertText(""), 12_000);
    return () => clearTimeout(t);
  }, [alertText]);

  const config = configOf(state, store);
  const status = useMemo(() => storeStatus(config, now ?? 0), [config, now]);

  const ctx = useMemo<PartnerCtx | null>(() => {
    if (!state || now === null) return null;
    const log = (sh: ShopState, text: string): ShopState => ({ ...sh, log: [{ at: Date.now(), by: userName, text }, ...sh.log].slice(0, 40) });
    const baseCfg = (sh: ShopState): StoreConfig => sh.config ?? configOf(state, store);
    const setCfg = (fn: (c: StoreConfig) => StoreConfig, text: string) => patchShop(update, storeId, (sh) => log({ ...sh, config: fn(baseCfg(sh)) }, text));
    return {
      store, state, update, now, shop, config, status, orders: shop.orders ?? [], go,
      act: {
        open: () => setCfg((c) => setManualOpen(c, true), "Abriu a loja (modo manual)"),
        close: () => setCfg((c) => setManualOpen(c, false), "Fechou a loja (modo manual)"),
        setMode: (m) => setCfg((c) => setMode(c, m, status.state === "open"), m === "auto" ? "Voltou para o modo automático" : "Passou para o modo manual"),
        pause: (reason, option) => setCfg((c) => startPause(c, Date.now(), reason, option), `Pausou a loja: ${reason}`),
        endPause: () => setCfg(endPause, "Encerrou a pausa"),
        saveConfig: (cfg, text) => patchShop(update, storeId, (sh) => log({ ...sh, config: cfg }, text)),
        advance: (id, to) => patchShop(update, storeId, (sh) => ({ ...sh, orders: (sh.orders ?? []).map((o) => (o.id === id && canTransition(o.status, to, o.fulfillment) ? { ...o, status: to, since: Date.now(), fresh: false } : o)) })),
        simulateOrder: () => simulate(storeId),
        setBusy: (extra) => patchShop(update, storeId, (sh) => ({ ...sh, busyExtra: extra })),
        setSound: (on) => patchShop(update, storeId, (sh) => ({ ...sh, sound: on })),
      },
    };
  }, [state, now, store, storeId, shop, config, status, update, userName, go, simulate]);

  const pending = (ctx?.orders ?? []).filter((o) => o.status === "pending").length;
  waitingRef.current = pending;

  const picker = (id: string) => (
    <label className="block"><span className="sr-only">Loja</span>
      <select id={id} className="input" value={storeId} onChange={(e) => { setStoreId(e.target.value); setAlertText(""); }} aria-label="Loja">
        {FOOD_STORES.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
      </select>
    </label>
  );
  const activeMobile = MORE.includes(tab) ? "mais" : tab;
  const navBtn = (n: { id: PartnerTab; label: string; icon: string }, active: boolean, mobile: boolean) => (
    <button key={n.id} type="button" aria-current={active ? "page" : undefined} onClick={() => go(n.id)}
      className={mobile
        ? `relative flex min-h-14 flex-1 flex-col items-center justify-center gap-0.5 text-[11px] font-semibold ${active ? "text-brand" : "text-muted"}`
        : `relative flex min-h-11 items-center gap-3 rounded-xl px-3 text-left text-sm font-semibold ${active ? "bg-tint text-brand" : "text-ink hover:bg-surface-2"}`}>
      <Icon name={n.icon} size={mobile ? 22 : 20} weight={active ? "fill" : "regular"} />
      {n.label}
      {n.id === "pedidos" && pending > 0 && <span className={`grid min-w-5 place-items-center rounded-full bg-[var(--primary)] px-1.5 text-[11px] font-bold text-white ${mobile ? "absolute top-1.5 left-1/2 ml-2" : "ml-auto"}`} aria-label={`${pending} aguardando resposta`}>{pending}</span>}
    </button>
  );

  return (
    <div className="mx-auto flex w-full max-w-6xl gap-6 px-4 pb-28 md:pb-10">
      <aside className="sticky top-4 hidden h-fit w-60 shrink-0 flex-col gap-4 self-start md:flex print:hidden">
        <div className="space-y-1"><OrbiFoodLogo variant="a" size={26} /><p className="text-xs font-semibold text-muted">Painel do vendedor</p></div>
        {picker("loja-desktop")}
        <nav aria-label="Painel do vendedor" className="flex flex-col gap-1">{NAV.map((n) => navBtn(n, tab === n.id, false))}</nav>
        <p className="text-xs text-muted">Conectado como {userName}</p>
      </aside>

      <main className="min-w-0 flex-1 space-y-5">
        <header className="space-y-3 md:hidden print:hidden">
          <div className="flex items-center justify-between gap-3"><OrbiFoodLogo variant="a" size={24} /><span className="rounded-full bg-surface-2 px-3 py-1 text-xs font-semibold">Painel do vendedor</span></div>
          {picker("loja-mobile")}
        </header>

        {alertText && (
          <button type="button" role="alert" data-testid="new-order-alert" onClick={() => { go("pedidos"); setAlertText(""); }}
            className="flex w-full items-center gap-3 rounded-2xl bg-[var(--primary)] px-4 py-3 text-left font-semibold text-white print:hidden">
            <span className="size-3 shrink-0 animate-ping rounded-full bg-white motion-reduce:animate-none" />{alertText}
          </button>
        )}

        {!ctx ? <p className="py-10 text-center text-muted" role="status">Carregando o painel…</p> : (
          <div key={`${storeId}-${tab}`}>
            {tab === "inicio" && <TodayTab ctx={ctx} />}
            {tab === "pedidos" && <OrdersTab ctx={ctx} />}
            {tab === "horarios" && <HoursTab ctx={ctx} userName={userName} />}
            {tab === "desempenho" && <PerformanceTab ctx={ctx} />}
            {tab === "cardapio" && <MenuTab ctx={ctx} />}
            {tab === "dinheiro" && <MoneyTab ctx={ctx} />}
            {tab === "link" && <LinkTab ctx={ctx} />}
            {tab === "mais" && (
              <section aria-label="Mais opções" className="space-y-3">
                <h1 className="display text-2xl">Mais</h1>
                {NAV.filter((n) => ["horarios", "desempenho", "link"].includes(n.id)).map((n) => (
                  <button key={n.id} type="button" onClick={() => go(n.id)} className="card flex min-h-16 w-full items-center gap-3 p-4 text-left font-semibold">
                    <Icon name={n.icon} size={22} />{n.label}<Icon name="arrow" size={18} className="ml-auto text-muted" />
                  </button>
                ))}
              </section>
            )}
          </div>
        )}
      </main>

      <nav aria-label="Painel do vendedor" className="fixed inset-x-0 bottom-0 z-40 flex border-t border-line bg-surface pb-[env(safe-area-inset-bottom)] md:hidden print:hidden">
        {MOBILE.map((n) => navBtn(n, activeMobile === n.id, true))}
      </nav>
    </div>
  );
}
