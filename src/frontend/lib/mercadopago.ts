/**
 * SDK oficial do Mercado Pago no navegador. O número do cartão é digitado dentro dos campos do SDK (iframes do provedor)
 * e sai daqui como um token: o servidor da Orbi nunca o recebe.
 */
type MpField = { mount(containerId: string): void; unmount?(): void };
export type MpBrick = { unmount(): void };
export type MpInstance = {
  fields: { create(type: string, options?: object): MpField; createCardToken(input: { cardId: string }): Promise<{ id: string }> };
  bricks(): { create(type: string, containerId: string, settings: object): Promise<MpBrick> };
};
type MpConstructor = new (publicKey: string, options?: object) => MpInstance;

declare global { interface Window { MercadoPago?: MpConstructor } }

let sdk: Promise<MpConstructor> | null = null;

/** Carrega o script do SDK uma vez (a CSP libera o endereço do provedor só quando o cartão está configurado). */
function loadSdk(sdkUrl: string): Promise<MpConstructor> {
  if (typeof window === "undefined") return Promise.reject(new Error("sem navegador"));
  // A CSP que libera o provedor vem só com páginas de /passageiro. Se o documento foi aberto em outra área (navegação interna até aqui),
  // recarrega UMA vez esta página: a resposta nova traz a política certa.
  const first = (performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined)?.name;
  if (first && !/^\/passageiro(\/|$)/.test(new URL(first).pathname) && !sessionStorage.getItem("orbi-mp-reload")) {
    sessionStorage.setItem("orbi-mp-reload", "1");
    window.location.reload();
    return new Promise<MpConstructor>(() => {});
  }
  if (window.MercadoPago) return Promise.resolve(window.MercadoPago);
  if (!sdk) {
    sdk = new Promise<MpConstructor>((ok, bad) => {
      const el = document.createElement("script");
      el.src = sdkUrl;
      el.async = true;
      el.onload = () => (window.MercadoPago ? ok(window.MercadoPago) : bad(new Error("SDK sem MercadoPago")));
      el.onerror = () => { sdk = null; bad(new Error("Não foi possível carregar o formulário de cartão. Verifique sua conexão.")); };
      document.head.appendChild(el);
    });
  }
  return sdk;
}

export async function loadMercadoPago(publicKey: string, sdkUrl: string): Promise<MpInstance> {
  const Ctor = await loadSdk(sdkUrl);
  return new Ctor(publicKey, { locale: "pt-BR" });
}
