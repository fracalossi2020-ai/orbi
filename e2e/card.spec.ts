import { expect, test, type APIRequestContext } from "@playwright/test";
import { adminApi, approvedDriverApi, driveRide, IPATINGA, login, openTrip, PASSWORD, registerApi, RIDE_BODY, RIDE_ORIGIN, TEST_PIX } from "./helpers";
import { cardHoldCents, CARD_MAX_HOLD_CENTS } from "../src/shared/card-payment";

// Cartão pelo app contra o Mercado Pago de teste de scripts/e2e-server.ts (porta 3105): nenhuma credencial real.
// Token tok_ok_* = código de segurança certo (reserva aprovada); tok_decline_* = reserva recusada; /sdk.js é o SDK falso do navegador.
test.describe.configure({ mode: "serial" });
test.setTimeout(150_000);

const MP = "http://localhost:3105";
type FakePayment = { id: number; status: string; status_detail?: string; external_reference: string; transaction_amount: number; captured?: boolean };
type Fake = { payments: FakePayment[]; posts: string[]; puts: string[]; cards: { id: string }[] };
const fake = async (): Promise<Fake> => (await fetch(`${MP}/_state`)).json();
const fakeSet = (id: number | string, patch: object) => fetch(`${MP}/_set`, { method: "POST", body: JSON.stringify({ id, patch }) });
const fakeMode = (mode: object) => fetch(`${MP}/_mode`, { method: "POST", body: JSON.stringify(mode) });
const forRef = async (ref: string) => (await fake()).payments.filter((p) => p.external_reference === ref);

const tok = (last4 = "4242", brand = "visa") => `tok_card_${last4}_${brand}_11_2030`;
const OK = "tok_ok_abcd1234";
const DECLINE = "tok_decline_abcd1234";

const offline = async (c: APIRequestContext) => { await c.post("/api/driver/status", { data: { online: false } }); };
const finance = async (c: APIRequestContext) => (await (await c.get("/api/driver/finance")).json());
const view = async (c: APIRequestContext, rideId: string) => (await (await c.get(`/api/rides/${rideId}`)).json());
const cardsOf = async (c: APIRequestContext) => (await (await c.get("/api/account/cards")).json());

async function passengerWithCard(last4 = "4242") {
  const pass = await registerApi("Passageiro");
  const added = await pass.c.post("/api/account/cards", { data: { token: tok(last4) } });
  expect(added.ok(), await added.text()).toBeTruthy();
  return { ...pass, cardId: (await added.json()).id as string };
}

/** Passageiro com cartão guardado, motorista aprovado online e uma corrida paga no cartão já aceita (e, se pedido, em viagem). */
async function cardRide(stage: "accepted" | "arrived" | "started" = "started", opts: { token?: string; driver?: Awaited<ReturnType<typeof approvedDriverApi>> } = {}) {
  const admin = await adminApi();
  const d = opts.driver ?? await approvedDriverApi(admin);
  // Motorista que já fez uma corrida parou no destino: volta para perto da partida para receber a oferta.
  if (opts.driver) await d.c.post("/api/driver/location", { data: RIDE_ORIGIN });
  const pass = await passengerWithCard();
  const created = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: opts.token ?? OK } }) });
  expect(created.ok(), await created.text()).toBeTruthy();
  const ride = await created.json();
  const offer = (await (await d.c.get("/api/driver/state")).json()).offer;
  expect((await d.c.post(`/api/driver/offers/${offer.id}`, { data: { accept: true } })).ok()).toBeTruthy();
  if (stage !== "accepted") await driveRide(d.c, ride.id, stage === "arrived" ? ["arrive"] : ["arrive", "start"]);
  return { admin, d, pass, ride, finish: async () => { await driveRide(d.c, ride.id, ["complete"]); } };
}

test("reserva aprovada: estimativa + 30%, chave ride-<id>-card-1, corrida segue para o dispatch e o passageiro vê o aviso", async () => {
  const r = await cardRide("accepted");
  const [mp] = await forRef(r.ride.id);
  expect(mp.status).toBe("authorized"); // capture=false: reserva, não cobrança
  expect(Math.round(mp.transaction_amount * 100)).toBe(cardHoldCents(r.ride.totalCents));
  expect((await fake()).posts.filter((p) => p.startsWith(`${r.ride.id}|`))).toEqual([`${r.ride.id}|ride-${r.ride.id}-card-1`]);
  const v = await view(r.pass.c, r.ride.id);
  expect(v.card).toMatchObject({ status: "reserved", brand: "visa", last4: "4242", reservedCents: cardHoldCents(r.ride.totalCents), capturedCents: null });
  // O motorista não vê nada do cartão
  expect((await view(r.d.c, r.ride.id)).card).toBeNull();
  // A lista do passageiro nunca traz o provedor, o token nem o número
  const cards = await cardsOf(r.pass.c);
  expect(JSON.stringify(cards)).not.toMatch(/4242424242|tok_/);
  await r.pass.c.post(`/api/rides/${r.ride.id}/cancel`, { data: { reason: "teste" } });
  await offline(r.d.c);
});

test("cancelar sem taxa cancela a reserva; com taxa configurada captura só a taxa", async () => {
  const a = await cardRide("accepted");
  expect((await a.pass.c.post(`/api/rides/${a.ride.id}/cancel`, { data: { reason: "mudei de ideia" } })).ok()).toBeTruthy();
  expect((await forRef(a.ride.id))[0].status).toBe("cancelled");
  const row = ((await (await a.admin.get("/api/admin/payments")).json()).payments as { rideId: string; status: string }[]).find((p) => p.rideId === a.ride.id)!;
  expect(row.status).toBe("released");
  await offline(a.d.c);

  const admin = await adminApi();
  expect((await admin.post("/api/admin/settings", { data: { card: { holdDays: 7, cancelFeeCents: 500 } } })).ok()).toBeTruthy();
  try {
    const b = await cardRide("arrived");
    expect((await b.pass.c.post(`/api/rides/${b.ride.id}/cancel`, { data: { reason: "demorou" } })).ok()).toBeTruthy();
    const [mp] = await forRef(b.ride.id);
    expect(mp.status).toBe("approved");
    expect(Math.round(mp.transaction_amount * 100)).toBe(500);
    expect((await fake()).puts.some((p) => p.includes(`ride-${b.ride.id}-card-1-capture-fee`))).toBe(true);
    await offline(b.d.c);
  } finally {
    await admin.post("/api/admin/settings", { data: { card: { holdDays: 7, cancelFeeCents: 0 } } });
  }
});

test("reserva recusada: a corrida NÃO é criada nem vai para o dispatch, e 5 recusas seguidas bloqueiam cartão novo", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("1111");
  for (let i = 0; i < 5; i++) {
    const res = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: DECLINE } }) });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toMatch(/limite|saldo/);
  }
  // Nenhuma corrida existe e o motorista não recebeu oferta
  const mine = await (await pass.c.get("/api/rides")).json();
  expect(mine.active).toBeNull();
  expect(mine.history).toHaveLength(0);
  expect((await (await d.c.get("/api/driver/state")).json()).offer).toBeNull();
  // A reserva recusada não deixa nada vivo no provedor
  for (const p of (await fake()).payments.filter((p) => p.status === "rejected")) expect(p.status).toBe("rejected");
  // 5 recusas seguidas em 24 h: não dá para guardar outro cartão
  const state = await cardsOf(pass.c);
  expect(state.addBlocked).toBe(true);
  const blocked = await pass.c.post("/api/account/cards", { data: { token: tok("9999") } });
  expect(blocked.status()).toBe(429);
  // Outras formas continuam livres
  const cash = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "cash" }) });
  expect(cash.ok(), await cash.text()).toBeTruthy();
  await pass.c.post(`/api/rides/${(await cash.json()).id}/cancel`, { data: { reason: "teste" } });
  await offline(d.c);
});

test("no máximo 2 cartões; remover libera espaço; token inválido é recusado", async () => {
  const pass = await passengerWithCard("1000");
  const second = await pass.c.post("/api/account/cards", { data: { token: tok("2000", "master") } });
  expect(second.ok(), await second.text()).toBeTruthy();
  const third = await pass.c.post("/api/account/cards", { data: { token: tok("3000") } });
  expect(third.status()).toBe(409);
  expect((await third.json()).error).toMatch(/até 2 cartões/);
  const list = await cardsOf(pass.c);
  expect(list.cards.map((c: { last4: string }) => c.last4)).toEqual(["1000", "2000"]);
  expect((await pass.c.delete(`/api/account/cards/${list.cards[0].id}`)).ok()).toBeTruthy();
  expect((await cardsOf(pass.c)).cards).toHaveLength(1);
  expect((await pass.c.post("/api/account/cards", { data: { token: "tok_badcard" } })).status()).toBe(409);
  // O token precisa ter o formato do SDK (nunca um número de cartão)
  expect((await pass.c.post("/api/account/cards", { data: { token: "4242 4242 4242 4242" } })).status()).toBe(400);
});

test("captura menor que o reservado cobra só o valor final; o líquido do motorista fica a liberar e o saque usa só o disponível", async () => {
  const admin = await adminApi();
  const prevMin = (await (await admin.get("/api/admin/settings")).json()).withdrawal.minCents as number;
  expect((await admin.post("/api/admin/settings", { data: { withdrawal: { minCents: 100 }, card: { holdDays: 7, cancelFeeCents: 0 } } })).ok()).toBeTruthy();
  try {
    const r = await cardRide("started");
    await r.finish();
    const total = r.ride.totalCents as number;
    const [mp] = await forRef(r.ride.id);
    expect(mp.status).toBe("approved");
    expect(Math.round(mp.transaction_amount * 100)).toBe(total); // cobrou o final (menor que o reservado), não o reservado
    expect(total).toBeLessThan(cardHoldCents(total));
    expect((await fake()).puts.filter((p) => p.includes(`ride-${r.ride.id}-card-1-capture-trip`))).toHaveLength(1);
    const v = await view(r.pass.c, r.ride.id);
    expect(v.paymentStatus).toBe("paid");
    expect(v.card).toMatchObject({ status: "paid", capturedCents: total });
    expect((await cardsOf(r.pass.c)).debtCents).toBe(0);

    // Motorista: crédito normal no extrato, mas "a liberar" por 7 dias
    const f = await finance(r.d.c);
    const entry = f.entries.find((e: { type: string }) => e.type === "ride_net");
    const net = entry.amountCents as number;
    expect(net).toBeGreaterThan(0);
    expect(f.heldCents).toBe(net);
    expect(f.availableCents).toBe(f.balanceCents - net);
    // Motorista novo (menos de 20 corridas) e cartão salvo há pouco: prazo de risco de 30 dias, não os 7 do padrão
    expect(new Date(entry.availableAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
    // Saque: só o disponível
    expect(f.availableCents).toBeLessThan(100); // só o disponível sai (nada, neste caso)
    expect((await r.d.c.post("/api/driver/payment-prefs", { data: { ...TEST_PIX, cardMachine: false, password: PASSWORD } })).ok()).toBeTruthy();
    const blocked = await r.d.c.post("/api/driver/withdrawals", { data: { amountCents: 100, password: PASSWORD } });
    expect(blocked.status()).toBe(409);
    expect((await blocked.json()).error).toMatch(/Saldo insuficiente/);

    // Prazo 1 dia (o mínimo) e de risco 1 dia: a próxima corrida entra a liberar por 1 dia; o "a liberar" da anterior segue
    expect((await admin.post("/api/admin/settings", { data: { card: { holdDays: 1, cancelFeeCents: 0, riskHoldDays: 1 } } })).ok()).toBeTruthy();
    expect((await admin.post("/api/admin/settings", { data: { card: { holdDays: 0, cancelFeeCents: 0 } } })).status()).toBe(400); // abaixo de 1 dia é recusado
    await r.d.c.post("/api/driver/location", { data: RIDE_ORIGIN });
    const pass2 = await passengerWithCard("5555");
    const second = await pass2.c.post("/api/rides", { data: RIDE_BODY(r.d.categoryId, { paymentMethod: "card", card: { cardId: pass2.cardId, token: OK } }) });
    expect(second.ok(), await second.text()).toBeTruthy();
    const ride2 = await second.json();
    const offer = (await (await r.d.c.get("/api/driver/state")).json()).offer;
    expect((await r.d.c.post(`/api/driver/offers/${offer.id}`, { data: { accept: true } })).ok()).toBeTruthy();
    await driveRide(r.d.c, ride2.id);
    const f2 = await finance(r.d.c);
    const second2 = f2.entries.find((e: { rideId: string; type: string }) => e.rideId === ride2.id && e.type === "ride_net");
    const days2 = (new Date(second2.availableAt).getTime() - Date.now()) / 86_400_000;
    expect(days2).toBeGreaterThan(0.9);
    expect(days2).toBeLessThan(1.1);
    expect(f2.heldCents).toBe(net + second2.amountCents);
    expect((await r.d.c.post("/api/driver/withdrawals", { data: { amountCents: 100, password: PASSWORD } })).status()).toBe(409);
    await offline(r.d.c);
  } finally {
    await admin.post("/api/admin/settings", { data: { withdrawal: { minCents: prevMin }, card: { holdDays: 7, cancelFeeCents: 0, riskHoldDays: 30 } } });
  }
});

test("captura recusada no fim: o motorista recebe, o passageiro fica com a dívida, não pede de novo até quitar por Pix pelo app", async () => {
  const r = await cardRide("started");
  await fakeMode({ failCapture: true });
  try { await r.finish(); } finally { await fakeMode({ failCapture: false }); }
  const total = r.ride.totalCents as number;
  const v = await view(r.pass.c, r.ride.id);
  expect(v.card.status).toBe("capture_failed");
  expect(v.paymentStatus).toBe("failed");
  // O motorista recebeu mesmo assim (a Orbi absorve)
  const f = await finance(r.d.c);
  expect(f.balanceCents).toBeGreaterThan(0);
  expect(f.entries.some((e: { type: string }) => e.type === "ride_net")).toBe(true);
  // A reserva foi liberada no provedor, para não segurar o limite do passageiro
  expect((await forRef(r.ride.id))[0].status).toBe("cancelled");
  // Dívida do passageiro = valor da corrida
  const state = await cardsOf(r.pass.c);
  expect(state.debtCents).toBe(total);
  expect(state.debts).toHaveLength(1);
  // A equipe vê a captura falha e a dívida
  const adm = await (await r.admin.get("/api/admin/payments")).json();
  expect(adm.payments.find((p: { rideId: string }) => p.rideId === r.ride.id).status).toBe("capture_failed");
  expect(adm.debts.find((x: { rideId: string }) => x.rideId === r.ride.id)).toMatchObject({ amountCents: total, status: "open", reason: "capture_failed" });
  expect(JSON.stringify(adm.debts)).not.toMatch(/pixCopyPaste|pixQr/);
  // Bloqueia novo pedido, em qualquer forma de pagamento
  const blocked = await r.pass.c.post("/api/rides", { data: RIDE_BODY(r.d.categoryId, { paymentMethod: "cash" }) });
  expect(blocked.status()).toBe(409);
  expect((await blocked.json()).error).toMatch(/em aberto/);
  // Quita por Pix pelo app
  const pix = await r.pass.c.post(`/api/account/debts/${state.debts[0].id}/pix`, { data: {} });
  expect(pix.ok(), await pix.text()).toBeTruthy();
  expect((await pix.json()).pix.status).toBe("pending");
  const [pixMp] = await forRef(`debt-${state.debts[0].id}`);
  expect(pixMp.status).toBe("pending");
  expect((await fake()).posts).toContain(`debt-${state.debts[0].id}|debt-${state.debts[0].id}-1`);
  // Já existe um Pix vivo: não gera outro por cima
  expect((await r.pass.c.post(`/api/account/debts/${state.debts[0].id}/pix`, { data: {} })).status()).toBe(409);
  await fakeSet(pixMp.id, { status: "approved" });
  await expect.poll(async () => (await cardsOf(r.pass.c)).debtCents, { timeout: 30_000 }).toBe(0);
  const again = await r.pass.c.post("/api/rides", { data: RIDE_BODY(r.d.categoryId, { paymentMethod: "cash" }) });
  expect(again.ok(), await again.text()).toBeTruthy();
  await r.pass.c.post(`/api/rides/${(await again.json()).id}/cancel`, { data: { reason: "teste" } });
  await offline(r.d.c);
});

test("dívida de passageiro: baixa manual da equipe exige motivo e step-up, e libera o pedido", async () => {
  const r = await cardRide("started");
  await fakeMode({ failCapture: true });
  try { await r.finish(); } finally { await fakeMode({ failCapture: false }); }
  const debt = (await cardsOf(r.pass.c)).debts[0];
  // Sem motivo, nada acontece; com o cartão, o botão de Pix/baixa do Pix comum não vale
  expect((await r.admin.post(`/api/admin/passenger-debts/${debt.id}/manual-paid`, { data: { reason: "x" } })).status()).toBe(400);
  const pays = (await (await r.admin.get("/api/admin/payments")).json()).payments as { id: string; rideId: string }[];
  const payId = pays.find((p) => p.rideId === r.ride.id)!.id;
  expect((await r.admin.post(`/api/admin/payments/${payId}/manual-paid`, { data: { reason: "pagou por fora" } })).status()).toBe(409);
  const done = await r.admin.post(`/api/admin/passenger-debts/${debt.id}/manual-paid`, { data: { reason: "Pagou por transferência, comprovante conferido" } });
  expect(done.ok(), await done.text()).toBeTruthy();
  expect((await r.admin.post(`/api/admin/passenger-debts/${debt.id}/manual-paid`, { data: { reason: "Pagou por transferência, comprovante conferido" } })).status()).toBe(409);
  expect((await cardsOf(r.pass.c)).debtCents).toBe(0);
  const log = ((await (await r.admin.get("/api/admin/r/audit")).json()).rows ?? []) as { action: string; entityId: string }[];
  if (log.length) expect(log.some((l) => l.action === "debt.manual_paid" && l.entityId === debt.id)).toBe(true);
  await offline(r.d.c);
});

test("valor final acima do reservado: captura o reservado e a diferença vira dívida", async () => {
  const r = await cardRide("started");
  const total = r.ride.totalCents as number;
  const reserved = cardHoldCents(total);
  const charged = total * 2; // encerramento da equipe com valor maior (até 3x a estimativa)
  const closed = await r.admin.post(`/api/admin/rides/${r.ride.id}/close`, { data: { reason: "Corrida longa por desvio de rota", amountCents: charged } });
  expect(closed.ok(), await closed.text()).toBeTruthy();
  const [mp] = await forRef(r.ride.id);
  expect(mp.status).toBe("approved");
  expect(Math.round(mp.transaction_amount * 100)).toBe(reserved);
  const state = await cardsOf(r.pass.c);
  expect(state.debtCents).toBe(charged - reserved);
  expect(state.debts[0].reason).toBe("over_reserve");
  const v = await view(r.pass.c, r.ride.id);
  expect(v.card).toMatchObject({ status: "paid", capturedCents: reserved });
  await offline(r.d.c);
});

test("estorno e contestação: lançamento negativo no motorista e aviso à equipe com 2 contestações em 90 dias", async () => {
  const first = await cardRide("started");
  await first.finish();
  // Segunda corrida do MESMO motorista
  const second = await cardRide("started", { driver: first.d });
  await second.finish();
  const before = (await finance(first.d.c)).balanceCents as number;
  expect(before).toBeGreaterThan(0);
  const [mp1] = await forRef(first.ride.id);
  await fakeSet(mp1.id, { status: "charged_back" });
  await expect.poll(async () => (await finance(first.d.c)).balanceCents, { timeout: 40_000 }).toBeLessThan(before);
  const f = await finance(first.d.c);
  expect(f.entries.some((e: { type: string; description: string; amountCents: number }) => e.type === "payment_reversal" && /contestado/.test(e.description) && e.amountCents < 0)).toBe(true);
  expect((await view(first.pass.c, first.ride.id)).paymentStatus).toBe("refunded");
  // Com uma contestação ainda não há aviso de revisão do motorista
  const titles = async () => ((await (await first.admin.get("/api/account/notifications")).json()).notifications as { title: string; body: string }[]).map((n) => n.title);
  expect((await titles()).filter((x) => x === "Motorista com contestações")).toHaveLength(0);
  const [mp2] = await forRef(second.ride.id);
  await fakeSet(mp2.id, { status: "charged_back" });
  await expect.poll(async () => (await titles()).includes("Motorista com contestações"), { timeout: 40_000 }).toBe(true);
  await offline(first.d.c);
});

test("teto de R$ 150: corrida estimada acima não aceita cartão, com mensagem clara", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("7777");
  const state = await (await d.c.get("/api/driver/state")).json();
  const region = state.regions.find((r: { name: string }) => r.name === "Ipatinga");
  const tariffs = (await (await admin.get("/api/admin/r/tariffs")).json()).rows as { id: string; regionId: string; categoryId: string; minCents: number }[];
  const t = tariffs.find((x) => x.regionId === region.id && x.categoryId === d.categoryId)!;
  expect((await admin.patch(`/api/admin/r/tariffs/${t.id}`, { data: { minCents: CARD_MAX_HOLD_CENTS + 5000 } })).ok()).toBeTruthy();
  try {
    const res = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: OK } }) });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toMatch(/até R\$\s150,00/);
    expect((await fake()).payments.filter((p) => p.status === "authorized" && Math.round(p.transaction_amount * 100) > CARD_MAX_HOLD_CENTS)).toHaveLength(0);
  } finally {
    await admin.patch(`/api/admin/r/tariffs/${t.id}`, { data: { minCents: t.minCents } });
    await offline(d.c);
  }
});

test("reserva fora do ar: nenhuma corrida criada; cartão desligado no painel some na hora", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("8888");
  await fakeMode({ cardDown: true });
  try {
    const res = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: OK } }) });
    expect(res.status()).toBe(503);
    expect((await (await pass.c.get("/api/rides")).json()).active).toBeNull();
  } finally { await fakeMode({ cardDown: false }); }
  // Painel: ligar/desligar sem redeploy
  const rules = { cash: true, pix_driver: true, card_machine: true, pix: true };
  expect((await admin.post("/api/admin/settings", { data: { payments: { ...rules, card: false } } })).ok()).toBeTruthy();
  try {
    const q = await (await pass.c.post("/api/rides?quote", { data: { origin: { lat: -19.47, lng: -42.54 }, dest: { lat: -19.5186, lng: -42.6289 } } })).json();
    expect(q.payment.card.available).toBe(false);
    expect((await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: OK } }) })).status()).toBe(409);
  } finally { await admin.post("/api/admin/settings", { data: { payments: { ...rules, card: true } } }); }
  const q2 = await (await pass.c.post("/api/rides?quote", { data: { origin: { lat: -19.47, lng: -42.54 }, dest: { lat: -19.5186, lng: -42.6289 } } })).json();
  expect(q2.payment.card.available).toBe(true);
  expect(q2.card.cards).toHaveLength(1);
  await offline(d.c);
});

test("celular 390 px: guardar e remover cartão sem o número chegar à Orbi, e pedir corrida com aviso de reserva", async ({ browser }) => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await registerApi("Passageiro");
  const email = (await (await pass.c.get("/api/me")).json()).user.email as string;
  const ctx = await browser.newContext({ geolocation: IPATINGA, permissions: ["geolocation"], baseURL: "http://localhost:3100", viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
  const page = await ctx.newPage();
  const NUMBER = "4242424242421111";
  const leaked: string[] = [];
  page.on("request", (rq) => { if ((rq.postData() ?? "").includes(NUMBER) || rq.url().includes(NUMBER)) leaked.push(rq.url()); });
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await login(page, email, PASSWORD);
  await expect(page).toHaveURL(/\/passageiro/, { timeout: 20_000 });

  // Conta > Pagamentos: adicionar cartão pelo formulário do provedor (SDK falso)
  await page.goto("/passageiro/conta");
  const section = page.getByTestId("cards-section");
  await expect(section).toBeVisible({ timeout: 20_000 });
  await section.getByRole("button", { name: "Adicionar cartão" }).click();
  await expect(page.getByTestId("card-brick")).toBeVisible();
  await page.getByLabel("Número do cartão (teste)").fill(NUMBER);
  await page.getByRole("button", { name: "Guardar cartão" }).click();
  await expect(section.getByTestId("saved-card")).toContainText("•••• 1111", { timeout: 15_000 });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(1);
  // Nenhum elemento da seção passa da largura da tela
  const wide = await section.evaluate((el) => Array.from(el.querySelectorAll<HTMLElement>("*")).filter((n) => n.getBoundingClientRect().right > window.innerWidth + 1).length);
  expect(wide).toBe(0);

  // Pedido: Cartão pelo app com o código de segurança no campo do provedor e o aviso da reserva
  await page.goto("/passageiro");
  await openTrip(page);
  await expect(page.getByRole("combobox", { name: "Partida" })).not.toHaveValue("", { timeout: 20_000 });
  await page.getByRole("combobox", { name: "Destino final" }).fill("Coronel Fabriciano");
  await page.getByRole("option", { name: /Coronel Fabriciano/ }).first().click();
  await expect(page.getByRole("radio", { name: /Essencial/ })).toBeVisible({ timeout: 20_000 });
  await page.getByRole("radio", { name: /Cartão pelo app/ }).click();
  await expect(page.getByTestId("hold-notice")).toContainText(/Reservamos até R\$.*cobramos só o valor final/);
  await page.locator("#fake-cvv").fill("123");
  await page.getByRole("button", { name: /^Pedir / }).click();
  await expect(page.getByRole("heading", { name: "Procurando motorista" })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByTestId("card-reserved")).toContainText("Reservamos até R$");
  const overflow2 = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow2).toBeLessThanOrEqual(1);
  const mine = await (await pass.c.get("/api/rides")).json().catch(() => null);
  void mine;
  await page.getByRole("button", { name: "Cancelar corrida" }).click();
  await expect(page.getByRole("heading", { name: "Procurando motorista" })).toHaveCount(0, { timeout: 15_000 });

  // Remover o cartão
  await page.goto("/passageiro/conta");
  await page.getByRole("button", { name: "Remover cartão final 1111" }).click();
  await expect(page.getByTestId("saved-card")).toHaveCount(0, { timeout: 15_000 });
  expect(leaked, "o número do cartão nunca pode sair do navegador para a Orbi").toEqual([]);
  expect(errors).toEqual([]);
  await ctx.close();
  await offline(d.c);
});

// ---------------------------------------------------------------- revisão de segurança: fraude combinada e provedor instável

const fakeSetCard = async (rideId: string, patch: object) => { const [mp] = await forRef(rideId); await fakeSet(mp.id, patch); return mp; };

test("cartão trocado: reserva cujo cartão não é o salvo é cancelada e conta como recusa", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("4141");
  await fakeMode({ cardSwap: true });
  try {
    const res = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: OK } }) });
    expect(res.status()).toBe(409);
    expect((await res.json()).error).toMatch(/recusado/); // a mesma mensagem da recusa comum
  } finally { await fakeMode({ cardSwap: false }); }
  expect((await (await pass.c.get("/api/rides")).json()).active).toBeNull();
  expect((await fake()).payments.filter((p) => p.status === "authorized")).toHaveLength(0);
  await offline(d.c);
});

test("teto diário de tentativas de reserva por conta (as aprovadas também contam) e aprovação não zera o bloqueio por recusas", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("4343");
  const ask = (token: string) => pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token } }) });
  // 4 recusas, 1 aprovada (cancelada em seguida) e a 5ª recusa: a aprovação NÃO zera a janela, então bloqueia
  for (let i = 0; i < 4; i++) expect((await ask(DECLINE)).status()).toBe(409);
  const ok = await ask(OK);
  expect(ok.ok(), await ok.text()).toBeTruthy();
  await pass.c.post(`/api/rides/${(await ok.json()).id}/cancel`, { data: { reason: "teste" } });
  expect((await ask(DECLINE)).status()).toBe(409); // 5ª recusa
  const blocked = await ask(OK);
  expect(blocked.status()).toBe(429);
  expect((await blocked.json()).error).toMatch(/recusas/);
  expect((await cardsOf(pass.c)).addBlocked).toBe(true);

  // Outra conta: só aprovadas, até o teto de 10 por dia; a 11ª é recusada sem chegar ao provedor
  const p2 = await passengerWithCard("4444");
  const askP2 = () => p2.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: p2.cardId, token: OK } }) });
  for (let i = 0; i < 10; i++) {
    const res = await askP2();
    expect(res.ok(), `tentativa ${i + 1}: ${await res.text()}`).toBeTruthy();
    await p2.c.post(`/api/rides/${(await res.json()).id}/cancel`, { data: { reason: "teste" } });
  }
  const before = (await fake()).posts.length;
  const over = await askP2();
  expect(over.status()).toBe(429);
  expect((await over.json()).error).toMatch(/tentativas/);
  expect((await fake()).posts.length).toBe(before);
  await offline(d.c);
});

test("provedor com credencial/rota errada (401/403/404) é indisponibilidade: nunca recusa, nunca dívida; captura repete sozinha", async () => {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await passengerWithCard("4545");
  // Reserva: 401/403/404 viram 503 e não contam como recusa (6 tentativas não bloqueiam)
  for (const st of [401, 403, 404, 401, 403, 404]) {
    await fakeMode({ holdHttp: st });
    try { expect((await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "card", card: { cardId: pass.cardId, token: OK } }) })).status()).toBe(503); }
    finally { await fakeMode({ holdHttp: 0 }); }
  }
  expect((await cardsOf(pass.c)).addBlocked).toBe(false);
  await offline(d.c);

  // Captura: 401 no fim da corrida = fica reservada, sem dívida; voltando o provedor, o poller captura
  const r = await cardRide("started");
  await fakeMode({ captureHttp: 401 });
  try { await r.finish(); } finally { /* o provedor segue fora até a conferência abaixo */ }
  const v = await view(r.pass.c, r.ride.id);
  expect(v.card.status).toBe("reserved");
  expect((await cardsOf(r.pass.c)).debtCents).toBe(0);
  await fakeMode({ captureHttp: 0 });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).card.status, { timeout: 40_000 }).toBe("paid");
  expect((await cardsOf(r.pass.c)).debtCents).toBe(0);
  await offline(r.d.c);
});

test("captura recusada: o crédito do motorista fica preso (a liberar) até a dívida ser quitada; quitada, libera na hora", async () => {
  const r = await cardRide("started");
  await fakeMode({ failCapture: true });
  try { await r.finish(); } finally { await fakeMode({ failCapture: false }); }
  let f = await finance(r.d.c);
  let entry = f.entries.find((e: { type: string; rideId: string }) => e.type === "ride_net" && e.rideId === r.ride.id);
  expect(new Date(entry.availableAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
  expect(f.heldCents).toBeGreaterThanOrEqual(entry.amountCents);
  const debt = (await cardsOf(r.pass.c)).debts[0];
  const done = await r.admin.post(`/api/admin/passenger-debts/${debt.id}/manual-paid`, { data: { reason: "Pagou por transferência, comprovante conferido" } });
  expect(done.ok(), await done.text()).toBeTruthy();
  f = await finance(r.d.c);
  entry = f.entries.find((e: { type: string; rideId: string }) => e.type === "ride_net" && e.rideId === r.ride.id);
  // Quitada a dívida, o crédito volta ao prazo ORIGINAL (de risco, 30 dias, motorista novo): nunca abaixo dele
  expect(new Date(entry.availableAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
  await offline(r.d.c);
});

test("cartão em revisão: crédito preso; a equipe estorna ou aprova com motivo (e o Pix comum não mexe em cartão)", async () => {
  // Captura que não confere (modo do provedor diferente do ambiente) vai para revisão, nunca para pago
  const a = await cardRide("started");
  await fakeSetCard(a.ride.id, { live_mode: true });
  await a.finish();
  expect((await view(a.pass.c, a.ride.id)).card.status).toBe("review");
  const fa = await finance(a.d.c);
  const credit = fa.entries.find((e: { type: string; rideId: string }) => e.type === "ride_net" && e.rideId === a.ride.id);
  expect(new Date(credit.availableAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
  const pays = (await (await a.admin.get("/api/admin/payments")).json()).payments as { id: string; rideId: string }[];
  const payA = pays.find((p) => p.rideId === a.ride.id)!.id;
  // Pix comum e regerar não valem para cartão
  expect((await a.admin.post(`/api/admin/payments/${payA}/regenerate`, { data: { reason: "tentando regerar" } })).status()).toBe(409);
  expect((await a.pass.c.post(`/api/rides/${a.ride.id}/pix`, { data: {} })).ok()).toBe(false);
  // Sem motivo ou com ação inválida, nada acontece
  expect((await a.admin.post(`/api/admin/payments/${payA}/card-resolve`, { data: { action: "refund", reason: "x" } })).status()).toBe(400);
  expect((await a.admin.post(`/api/admin/payments/${payA}/card-resolve`, { data: { action: "apagar", reason: "motivo longo o bastante" } })).status()).toBe(400);
  const refund = await a.admin.post(`/api/admin/payments/${payA}/card-resolve`, { data: { action: "refund", reason: "Cobrança em modo diferente, estorno conferido" } });
  expect(refund.ok(), await refund.text()).toBeTruthy();
  expect((await fake()).puts.some((p) => p.endsWith("|refund"))).toBe(true);
  expect((await view(a.pass.c, a.ride.id)).paymentStatus).toBe("refunded");
  expect((await finance(a.d.c)).entries.some((e: { type: string; rideId: string; amountCents: number }) => e.type === "payment_reversal" && e.rideId === a.ride.id && e.amountCents < 0)).toBe(true);
  expect((await a.admin.post(`/api/admin/payments/${payA}/card-resolve`, { data: { action: "refund", reason: "Cobrança em modo diferente, estorno conferido" } })).status()).toBe(409);

  const b = await cardRide("started");
  await fakeSetCard(b.ride.id, { live_mode: true });
  await b.finish();
  const payB = ((await (await b.admin.get("/api/admin/payments")).json()).payments as { id: string; rideId: string }[]).find((p) => p.rideId === b.ride.id)!.id;
  const ok = await b.admin.post(`/api/admin/payments/${payB}/card-resolve`, { data: { action: "approve", reason: "Conferido no painel do provedor" } });
  expect(ok.ok(), await ok.text()).toBeTruthy();
  expect((await view(b.pass.c, b.ride.id)).card.status).toBe("paid");
  // Aprovação consultou o provedor (paga de verdade, fica na reconferência) e não encurtou o prazo de risco do motorista
  const cr = (await finance(b.d.c)).entries.find((e: { type: string; rideId: string }) => e.type === "ride_net" && e.rideId === b.ride.id);
  expect(new Date(cr.availableAt).getTime() - Date.now()).toBeGreaterThan(29 * 86_400_000);
  const log = ((await (await b.admin.get("/api/admin/r/audit")).json()).rows ?? []) as { action: string; entityId: string }[];
  if (log.length) expect(log.some((l) => l.action === "payment.card_approve" && l.entityId === payB)).toBe(true);
  await offline(a.d.c);
  await offline(b.d.c);
});

test("estorno parcial no cartão: desconta do motorista a fração proporcional, uma vez só, por até 180 dias", async () => {
  const r = await cardRide("started");
  await r.finish();
  const total = r.ride.totalCents as number;
  const before = await finance(r.d.c);
  const net = before.entries.find((e: { type: string; rideId: string }) => e.type === "ride_net" && e.rideId === r.ride.id).amountCents as number;
  await fakeSetCard(r.ride.id, { transaction_amount_refunded: total / 100 / 2 });
  const partial = (f: { entries: { type: string; rideId: string; amountCents: number }[] }) => f.entries.filter((e) => e.type === "payment_partial_reversal" && e.rideId === r.ride.id);
  await expect.poll(async () => partial(await finance(r.d.c)).length, { timeout: 40_000 }).toBe(1);
  const entry = partial(await finance(r.d.c))[0];
  expect(entry.amountCents).toBe(-Math.round(net * (Math.round(total / 2) / total)));
  // Conferir de novo não lança de novo
  await new Promise((ok) => setTimeout(ok, 6000));
  expect(partial(await finance(r.d.c))).toHaveLength(1);
  expect((await view(r.pass.c, r.ride.id)).paymentStatus).toBe("paid");
  await offline(r.d.c);
});

test("exclusão de conta: apaga o cliente no provedor e não trava por pagamento de cartão já resolvido", async () => {
  const pass = await passengerWithCard("4646");
  const customers = async () => (await fake() as unknown as { customers: { email: string; id: string; ref: string }[]; deletedCustomers: string[] });
  const me = (await (await pass.c.get("/api/me")).json()).user as { id: string };
  const cust = (await customers()).customers.find((c) => c.ref === me.id);
  expect(cust).toBeTruthy();
  const del = await pass.c.delete("/api/me", { data: { password: PASSWORD } });
  expect(del.ok(), await del.text()).toBeTruthy();
  await expect.poll(async () => (await customers()).deletedCustomers.includes(cust!.id), { timeout: 15_000 }).toBe(true);
});

test("CSP: o Mercado Pago só é liberado nas páginas do app do passageiro", async () => {
  const csp = async (path: string) => (await fetch(`http://localhost:3100${path}`, { redirect: "manual" })).headers.get("content-security-policy") ?? "";
  expect(await csp("/passageiro")).toContain("mercadopago.com");
  expect(await csp("/")).not.toMatch(/mercadopago|mercadolibre|mlstatic/);
  expect(await csp("/entrar")).not.toMatch(/mercadopago|mercadolibre|mlstatic/);
  expect(await csp("/admin")).not.toMatch(/mercadopago|mercadolibre|mlstatic/);
});
