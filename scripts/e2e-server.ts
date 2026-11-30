/** Sobe a versão de produção com um banco descartável, usado só pelos testes de ponta a ponta. */
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

// CEP de teste fixo: os testes não dependem de um serviço externo.
const cepServer = http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  res.end(JSON.stringify(req.url?.includes("35160039") ? { logradouro: "Rua de Teste", bairro: "Centro", localidade: "Ipatinga", uf: "MG" } : { erro: "true" }));
}).listen(3101);

/**
 * Provedor OpenID de teste, no lugar do Google: mesmo protocolo (código + PKCE + id_token RS256 assinado).
 * O teste escolhe quem "entra" com POST /next-user antes de clicar no botão.
 */
const keys = generateKeyPair("RS256");
const OIDC = "http://localhost:3102";
let nextUser = { sub: "e2e-sub", email: "google@e2e.prumo.test", name: "Pessoa Google", email_verified: true };
const codes = new Map<string, { nonce: string; user: typeof nextUser }>();
const oidcServer = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", OIDC);
  const readBody = () => new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
  if (url.pathname === "/next-user" && req.method === "POST") { nextUser = { email_verified: true, ...JSON.parse(await readBody()) }; res.end("ok"); return; }
  if (url.pathname === "/auth") {
    const code = Math.random().toString(36).slice(2);
    codes.set(code, { nonce: url.searchParams.get("nonce") ?? "", user: nextUser });
    const back = new URL(url.searchParams.get("redirect_uri")!);
    back.searchParams.set("code", code);
    back.searchParams.set("state", url.searchParams.get("state") ?? "");
    res.writeHead(302, { Location: back.toString() }).end();
    return;
  }
  res.setHeader("Content-Type", "application/json");
  if (url.pathname === "/jwks") { const jwk = { ...(await exportJWK((await keys).publicKey)), kid: "e2e", alg: "RS256", use: "sig" }; res.end(JSON.stringify({ keys: [jwk] })); return; }
  if (url.pathname === "/token" && req.method === "POST") {
    const form = new URLSearchParams(await readBody());
    const entry = codes.get(form.get("code") ?? "");
    codes.delete(form.get("code") ?? "");
    if (!entry || form.get("client_id") !== "e2e-client" || !form.get("code_verifier")) { res.writeHead(400).end(JSON.stringify({ error: "invalid_grant" })); return; }
    const { sub, ...claims } = entry.user;
    const idToken = await new SignJWT({ ...claims, nonce: entry.nonce }).setProtectedHeader({ alg: "RS256", kid: "e2e" })
      .setIssuer(OIDC).setAudience("e2e-client").setSubject(sub).setIssuedAt().setExpirationTime("5m").sign((await keys).privateKey);
    res.end(JSON.stringify({ id_token: idToken, access_token: "x", token_type: "Bearer" }));
    return;
  }
  res.writeHead(404).end("{}");
}).listen(3102);


/**
 * Mercado Pago de teste (só o que a Orbi usa): criar com chave de idempotência, buscar por external_reference, consultar e cancelar.
 * Cartão: clientes e cartões guardados, reserva (capture:false => authorized; token tok_decline* => rejected), captura (PUT capture:true com valor
 * menor ou igual) e cancelamento da reserva. /sdk.js é o SDK falso do navegador (Brick e campo do código de segurança): só devolve tokens, o
 * "número" digitado nunca sai do navegador.
 * Controles dos testes: POST /_mode {down, dropCreated, failCapture, cardDown} (falhas), POST /_set {id, patch} (muda a cobrança), GET /_state.
 */
type FakePayment = Record<string, unknown> & { id: number; external_reference: string };
const mpPayments = new Map<number, FakePayment>();
const mpKeys = new Map<string, number>();
let mpSeq = 1000;
// holdHttp / captureHttp: o provedor responde com este status HTTP (401, 403, 404...) na reserva / captura; cardSwap: a reserva volta com OUTRO cartão.
const mpMode = { down: false, dropCreated: false, failCapture: false, cardDown: false, cardSwap: false, holdHttp: 0, captureHttp: 0 };
const mpPuts: string[] = [];
const mpCustomers = new Map<string, { id: string; ref: string }>(); // e-mail -> cliente (external_reference = id do usuário na Orbi)
const mpDeletedCustomers: string[] = [];
const mpCards = new Map<string, { id: string; customer: string; last4: string; brand: string }>();
let mpCardSeq = 0;
const FAKE_SDK = `(function(){
  function MercadoPago(key){
    this.key = key;
    this.fields = {
      create: function(){ return { mount: function(id){ var el = document.getElementById(id); el.innerHTML = '<input id="fake-cvv" aria-label="Código de segurança (teste)" placeholder="CVV" style="width:100%;min-height:44px;padding:8px" />'; }, unmount: function(){} }; },
      createCardToken: function(o){ var el = document.getElementById('fake-cvv'); var v = el ? el.value : ''; if(!v) return Promise.reject(new Error('cvv')); return Promise.resolve({ id: (v === '000' ? 'tok_decline_' : 'tok_ok_') + (o && o.cardId ? o.cardId + '_' : '') + Math.random().toString(36).slice(2, 8) }); }
    };
    this.bricks = function(){ return { create: function(type, id, settings){
      var el = document.getElementById(id);
      el.innerHTML = '<form id="fake-brick"><input id="fake-card-number" aria-label="Número do cartão (teste)" placeholder="Número do cartão" style="width:100%;min-height:44px;padding:8px" /><button type="submit" style="min-height:44px">' + settings.customization.visual.texts.formSubmit + '</button></form>';
      el.querySelector('form').addEventListener('submit', function(ev){
        ev.preventDefault();
        var n = document.getElementById('fake-card-number').value.replace(/[^0-9]/g, '');
        var token = n.indexOf('0000') === 0 ? 'tok_badcard' : 'tok_card_' + n.slice(-4) + '_' + (n.charAt(0) === '5' ? 'master' : 'visa') + '_11_2030';
        Promise.resolve(settings.callbacks.onSubmit({ token: token })).catch(function(){});
      });
      setTimeout(settings.callbacks.onReady, 0);
      return Promise.resolve({ unmount: function(){ el.innerHTML = ''; } });
    } }; };
  }
  window.MercadoPago = MercadoPago;
})();`;
const mpPosts: string[] = [];
const mpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost:3105");
  const readBody = () => new Promise<string>((ok) => { let b = ""; req.on("data", (c) => (b += c)); req.on("end", () => ok(b)); });
  const json = (status: number, data: unknown) => { res.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(data)); };
  if (url.pathname.startsWith("/_")) {
    if (url.pathname === "/_mode") { Object.assign(mpMode, JSON.parse(await readBody())); json(200, mpMode); return; }
    if (url.pathname === "/_set") { const { id, patch } = JSON.parse(await readBody()); Object.assign(mpPayments.get(Number(id)) ?? {}, patch); json(200, mpPayments.get(Number(id)) ?? {}); return; }
    json(200, { payments: [...mpPayments.values()], posts: mpPosts, puts: mpPuts, mode: mpMode, cards: [...mpCards.values()], customers: [...mpCustomers.entries()].map(([email, c]) => ({ email, ...c })), deletedCustomers: mpDeletedCustomers });
    return;
  }
  if (url.pathname === "/sdk.js") { res.writeHead(200, { "Content-Type": "application/javascript" }).end(FAKE_SDK); return; }
  if (req.headers.authorization !== "Bearer TEST-e2e") { json(401, { message: "invalid token" }); return; }
  // Clientes e cartões guardados.
  if (url.pathname === "/v1/customers/search") { const c = mpCustomers.get(url.searchParams.get("email") ?? ""); json(200, { results: c ? [{ id: c.id, external_reference: c.ref }] : [] }); return; }
  if (url.pathname === "/v1/customers" && req.method === "POST") {
    const b = JSON.parse(await readBody());
    // Como o provedor de verdade: e-mail que já tem cliente é recusado (código 101), e a Orbi nunca reaproveita cliente de outra conta.
    if (mpCustomers.has(b.email)) { json(400, { message: "customer already exists", error: "101", cause: [{ code: "101", description: "Customer already exists" }] }); return; }
    const id = `cus-${mpCustomers.size + 1 + mpDeletedCustomers.length}`;
    mpCustomers.set(b.email, { id, ref: String(b.external_reference ?? "") });
    json(201, { id, email: b.email });
    return;
  }
  const custOne = url.pathname.match(/^\/v1\/customers\/([^/]+)$/);
  if (custOne && req.method === "DELETE") {
    for (const [email, c] of mpCustomers) if (c.id === custOne[1]) { mpCustomers.delete(email); mpDeletedCustomers.push(c.id); }
    json(200, {});
    return;
  }
  const cardsPath = url.pathname.match(/^\/v1\/customers\/([^/]+)\/cards(?:\/([^/]+))?$/);
  if (cardsPath) {
    if (req.method === "DELETE" && cardsPath[2]) { mpCards.delete(cardsPath[2]); json(200, {}); return; }
    const b = JSON.parse(await readBody());
    const m = String(b.token ?? "").match(/^tok_card_(\d{4})_(\w+)_(\d+)_(\d+)$/);
    if (!m) { json(400, { message: "invalid token", cause: [{ code: "E301", description: "token invalido" }] }); return; }
    const id = `card-${++mpCardSeq}`;
    mpCards.set(id, { id, customer: cardsPath[1], last4: m[1], brand: m[2] });
    json(201, { id, customer_id: cardsPath[1], last_four_digits: m[1], first_six_digits: "424242", payment_method: { id: m[2] }, expiration_month: Number(m[3]), expiration_year: Number(m[4]) });
    return;
  }
  if (url.pathname === "/v1/payments" && req.method === "POST") {
    const key = String(req.headers["x-idempotency-key"] ?? "");
    const b = JSON.parse(await readBody());
    mpPosts.push(`${b.external_reference}|${key}`);
    if (b.payment_method_id !== "pix") {
      // Cartão (cliente + token do navegador). capture:false => reserva (authorized).
      if (mpMode.cardDown) { json(503, { message: "indisponivel" }); return; }
      if (mpMode.holdHttp) { json(mpMode.holdHttp, { message: "credencial ou rota invalida", error: "unauthorized" }); return; }
      if (!String(b.token ?? "").startsWith("tok_") || b.payer?.type !== "customer") { json(400, { message: "invalid", cause: [{ code: 2006, description: "Card Token not found" }] }); return; }
      let cid = mpKeys.get(key);
      if (!cid) {
        cid = ++mpSeq; mpKeys.set(key, cid);
        const declined = String(b.token).startsWith("tok_decline");
        // O token do SDK falso leva o id do cartão (tok_ok_<cartão>_xxxx); sem ele vale o primeiro cartão do cliente.
        const tokCard = String(b.token).match(/^tok_(?:ok|decline)_(.+)_[a-z0-9]+$/)?.[1];
        const used = (tokCard && mpCards.get(tokCard)) || [...mpCards.values()].find((c) => c.customer === b.payer?.id);
        const shown = mpMode.cardSwap ? { id: "card-outro", last_four_digits: "0001" } : used ? { id: used.id, last_four_digits: used.last4 } : undefined;
        mpPayments.set(cid, {
          id: cid, status: declined ? "rejected" : b.capture === false ? "authorized" : "approved", status_detail: declined ? "cc_rejected_insufficient_amount" : b.capture === false ? "pending_capture" : "accredited",
          transaction_amount: b.transaction_amount, currency_id: "BRL", external_reference: b.external_reference, live_mode: false, captured: b.capture !== false && !declined,
          payment_method_id: b.payment_method_id, date_created: new Date().toISOString(), card: shown, transaction_amount_refunded: 0,
        });
      }
      json(201, mpPayments.get(cid));
      return;
    }
    if (mpMode.down && !mpMode.dropCreated) { json(503, { message: "indisponivel" }); return; }
    if (!key || typeof b.date_of_expiration !== "string") { json(400, { message: "invalid", cause: [{ code: 1, description: "missing key or expiration" }] }); return; }
    if (!String(b.payer?.email ?? "").includes("@")) { json(400, { message: "invalid", cause: [{ code: 4050, description: "payer.email must be valid" }] }); return; }
    let id = mpKeys.get(key);
    if (!id) {
      id = ++mpSeq; mpKeys.set(key, id);
      mpPayments.set(id, {
        id, status: "pending", status_detail: "pending_waiting_transfer", transaction_amount: b.transaction_amount, currency_id: "BRL", external_reference: b.external_reference,
        live_mode: false, date_of_expiration: b.date_of_expiration, date_created: new Date().toISOString(),
        point_of_interaction: { transaction_data: { qr_code: `00020126fake${id}`, qr_code_base64: Buffer.from("fake-qr").toString("base64") } },
      });
    }
    if (mpMode.dropCreated) { json(500, { message: "resposta perdida" }); return; }
    json(201, mpPayments.get(id));
    return;
  }
  if (url.pathname === "/v1/payments/search") {
    const ref = url.searchParams.get("external_reference");
    json(200, { results: [...mpPayments.values()].filter((p) => p.external_reference === ref).sort((a, b) => b.id - a.id) });
    return;
  }
  const refund = url.pathname.match(/^\/v1\/payments\/(\d+)\/refunds$/);
  if (refund && req.method === "POST") {
    const p = mpPayments.get(Number(refund[1]));
    if (!p) { json(404, { message: "not found" }); return; }
    mpPuts.push(`${p.id}|refund`);
    Object.assign(p, { status: "refunded", status_detail: "refunded", transaction_amount_refunded: p.transaction_amount });
    json(201, { id: 1, payment_id: p.id });
    return;
  }
  const one = url.pathname.match(/^\/v1\/payments\/(\d+)$/);
  if (one) {
    const p = mpPayments.get(Number(one[1]));
    if (!p) { json(404, { message: "not found" }); return; }
    if (req.method === "PUT") {
      const b = JSON.parse(await readBody());
      mpPuts.push(`${p.id}|${String(req.headers["x-idempotency-key"] ?? "")}|${JSON.stringify(b)}`);
      if (b.capture === true) {
        if (mpMode.captureHttp) { json(mpMode.captureHttp, { message: "credencial ou rota invalida", error: "unauthorized" }); return; }
        if (mpMode.failCapture) { json(400, { message: "capture refused", cause: [{ code: "cc_rejected_other_reason", description: "card refused capture" }] }); return; }
        if (p.status !== "authorized") { json(400, { message: "payment is not authorized", cause: [{ code: 2030, description: "not authorized" }] }); return; }
        if (Number(b.transaction_amount) > Number(p.transaction_amount)) { json(400, { message: "amount above authorized", cause: [{ code: 3010, description: "amount" }] }); return; }
        Object.assign(p, { status: "approved", status_detail: "accredited", transaction_amount: Number(b.transaction_amount), captured: true });
      } else if (b.status === "cancelled") Object.assign(p, { status: "cancelled", status_detail: "by_collector" });
      else Object.assign(p, b);
    }
    json(200, p);
    return;
  }
  json(404, {});
}).listen(3105);

const dir = path.join(process.cwd(), ".data-e2e");
fs.rmSync(dir, { recursive: true, force: true });

const env = {
  ...process.env, PRUMO_DATA_DIR: dir, PRUMO_ALLOW_EMBEDDED_DB: "true", ALLOW_MANUAL_LOCATION: "true", AUTH_SECRET: "e2e-only-secret-e2e-only-secret-e2e-only",
  PRUMO_ADMIN_PASSWORD: "e2e-admin-password", PRUMO_FOOD_DEMO: "true", CEP_URL: "http://localhost:3101", PRUMO_SKIP_EMAIL_DNS: "true", PRUMO_MAIL_OUTBOX: "true",
  GOOGLE_CLIENT_ID: "e2e-client", GOOGLE_CLIENT_SECRET: "e2e-secret", GOOGLE_AUTH_URL: `${OIDC}/auth`, GOOGLE_TOKEN_URL: `${OIDC}/token`,
  GOOGLE_JWKS_URL: `${OIDC}/jwks`, GOOGLE_ISSUER: OIDC,
  // Pix pelo app contra o Mercado Pago de teste acima (token e endereço só fora de produção de verdade) e com tempos curtos.
  MERCADOPAGO_ACCESS_TOKEN: "TEST-e2e", MERCADOPAGO_API_BASE: "http://localhost:3105",
  // Cartão pelo app: chave pública de teste e o SDK falso do mesmo servidor (só fora de produção de verdade).
  NEXT_PUBLIC_MERCADOPAGO_PUBLIC_KEY: "TEST-e2e-public", MERCADOPAGO_SDK_URL: "http://localhost:3105/sdk.js",
  PRUMO_PIX_POLL_MS: "1500", PRUMO_PIX_RECONCILE_EVERY_MS: "1000", PRUMO_PIX_RECONCILE_MIN_AGE_MS: "1000",
  // Os testes entram no painel muitas vezes seguidas (o mesmo código do autenticador não vale duas vezes em 30 s)
  // e fazem centenas de ações do mesmo computador. A verificação em duas etapas tem teste próprio, com passageiro.
  PRUMO_REQUIRE_STAFF_MFA: process.env.PRUMO_REQUIRE_STAFF_MFA ?? "false", PRUMO_WRITE_LIMIT: "100000",
  // O atraso de 1 a 16 s por senha errada deixaria os testes de bloqueio lentíssimos: só aqui ele some (produção recusa a variável).
  PRUMO_LOGIN_DELAY_SCALE: "0",
  // As ações de API dos testes não abrem página: sem carimbo nem tempo mínimo de formulário (a regra real fica no servidor 3104).
  PRUMO_FORM_GUARD_RELAX: "true",
  // Painel só para os endereços dos testes (10.x, ver apiClient/ownAddress em e2e/helpers.ts): e2e/acesso.spec.ts confere o 404 de fora.
  ADMIN_ALLOWED_IPS: "10.0.0.0/8",
  // Atrás de um proxy confiável (os testes mandam x-forwarded-for para cada cliente ter o seu endereço).
  TRUST_PROXY_HOPS: "1",
  // A posição do motorista é conferida em "cheguei" e "encerrar"; só o tempo mínimo da viagem fica desligado.
  PRUMO_RIDE_GUARDS: "strict", PRUMO_COMPLETE_MIN_FACTOR: "0", PRUMO_COMPLETE_MIN_S: "0",
};
execFileSync(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/create-admin.ts", "Admin de teste", "admin@e2e.prumo.test", "admin"], { env, stdio: "inherit" });
const server = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "-p", "3100"], { env: { ...env, NODE_ENV: "production" }, stdio: "inherit" });
process.on("exit", () => { cepServer.close(); oidcServer.close(); mpServer.close(); });
process.on("SIGTERM", () => server.kill());
process.on("SIGINT", () => server.kill());
server.on("exit", (code) => process.exit(code ?? 0));
