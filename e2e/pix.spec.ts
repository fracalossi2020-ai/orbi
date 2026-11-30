import { expect, test, type APIRequestContext } from "@playwright/test";
import { adminApi, approvedDriverApi, driveRide, registerApi, RIDE_BODY, unique } from "./helpers";

// Pix pelo app contra o Mercado Pago de teste de scripts/e2e-server.ts (porta 3105): nenhuma credencial real.
test.describe.configure({ mode: "serial" });
test.setTimeout(120_000);

const MP = "http://localhost:3105";
type Fake = { payments: { id: number; status: string; external_reference: string; transaction_amount: number; date_of_expiration: string }[]; posts: string[] };
const fake = async (): Promise<Fake> => (await fetch(`${MP}/_state`)).json();
const fakeSet = (id: number | string, patch: object) => fetch(`${MP}/_set`, { method: "POST", body: JSON.stringify({ id, patch }) });
const fakeMode = (mode: object) => fetch(`${MP}/_mode`, { method: "POST", body: JSON.stringify(mode) });
const forRide = async (rideId: string) => (await fake()).payments.filter((p) => p.external_reference === rideId);

const offline = async (c: APIRequestContext) => { await c.post("/api/driver/status", { data: { online: false } }); };
const balance = async (c: APIRequestContext) => (await (await c.get("/api/driver/finance")).json()).balanceCents as number;

/** Corrida paga por Pix pelo app, já encerrada pelo motorista. */
async function pixRide(opts: { couponCode?: string } = {}) {
  const admin = await adminApi();
  const d = await approvedDriverApi(admin);
  const pass = await registerApi("Passageiro");
  const quote = await (await pass.c.post("/api/rides?quote", { data: { origin: { lat: -19.47, lng: -42.54 }, dest: { lat: -19.5186, lng: -42.6289 } } })).json();
  expect(quote.payment.pix.available, JSON.stringify(quote.payment.pix)).toBe(true);
  const created = await pass.c.post("/api/rides", { data: RIDE_BODY(d.categoryId, { paymentMethod: "pix", ...opts }) });
  expect(created.ok(), await created.text()).toBeTruthy();
  const ride = await created.json();
  const offer = (await (await d.c.get("/api/driver/state")).json()).offer;
  expect((await d.c.post(`/api/driver/offers/${offer.id}`, { data: { accept: true } })).ok()).toBeTruthy();
  await driveRide(d.c, ride.id, ["arrive", "start"]);
  return { admin, d, pass, ride, finish: async () => { await driveRide(d.c, ride.id, ["complete"]); } };
}
const view = async (pass: APIRequestContext, rideId: string) => (await (await pass.get(`/api/rides/${rideId}`)).json());

test("Pix: cobrança com QR e prazo de 45 min; pago pelo provedor credita o motorista uma vez", async () => {
  const r = await pixRide();
  const before = await balance(r.d.c);
  await r.finish();
  const v = await view(r.pass.c, r.ride.id);
  expect(v.pix.status).toBe("pending");
  expect(v.pix.qrBase64).toBeTruthy();
  expect(v.pix.copyPaste).toContain("00020126fake");
  const minutes = (new Date(v.pix.expiresAt).getTime() - Date.now()) / 60_000;
  expect(minutes).toBeGreaterThan(40);
  expect(minutes).toBeLessThanOrEqual(45);
  // Idempotência determinística: uma só cobrança, com a chave ride-<id>-1
  const posts = (await fake()).posts.filter((p) => p.startsWith(`${r.ride.id}|`));
  expect(posts).toEqual([`${r.ride.id}|ride-${r.ride.id}-1`]);
  expect(await balance(r.d.c)).toBe(before);
  // O motorista não vê o código de pagamento do passageiro
  expect((await view(r.d.c, r.ride.id)).pixCopyPaste).toBeNull();

  const [mp] = await forRide(r.ride.id);
  await fakeSet(mp.id, { status: "approved" });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).paymentStatus, { timeout: 30_000 }).toBe("paid");
  const after = await balance(r.d.c);
  expect(after).toBeGreaterThan(before);
  await new Promise((ok) => setTimeout(ok, 3500)); // várias rodadas do poller e da reconferência: nada creditado de novo
  expect(await balance(r.d.c)).toBe(after);
  await offline(r.d.c);
});

test("Pix: resposta perdida ao criar não duplica a cobrança (retomada busca por external_reference)", async () => {
  const r = await pixRide();
  await fakeMode({ dropCreated: true, down: true }); // o provedor cria, mas a resposta chega como erro
  await r.finish();
  await fakeMode({ dropCreated: false, down: false });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).pix?.status, { timeout: 30_000 }).toBe("pending");
  const mine = await forRide(r.ride.id);
  expect(mine).toHaveLength(1);
  expect((await fake()).posts.filter((p) => p.startsWith(`${r.ride.id}|`))).toHaveLength(1);
  await offline(r.d.c);
});

test("Pix: provedor fora do ar mantém 'creating' e depois conclui sem criar duas vezes", async () => {
  const r = await pixRide();
  await fakeMode({ down: true });
  await r.finish();
  expect((await view(r.pass.c, r.ride.id)).pix.status).toBe("creating");
  expect((await view(r.pass.c, r.ride.id)).paymentStatus).toBe("pending");
  await fakeMode({ down: false });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).pix?.status, { timeout: 30_000 }).toBe("pending");
  expect(await forRide(r.ride.id)).toHaveLength(1);
  await offline(r.d.c);
});

test("Pix vencido: aparece para a equipe e o passageiro gera outro (nova chave de idempotência)", async () => {
  const r = await pixRide();
  await r.finish();
  const [first] = await forRide(r.ride.id);
  await fakeSet(first.id, { status: "cancelled", status_detail: "expired" });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).pix?.status, { timeout: 30_000 }).toBe("expired");
  const expired = await view(r.pass.c, r.ride.id);
  expect(expired.pix.canRegenerate).toBe(true);
  expect(expired.paymentStatus).toBe("failed");
  expect(expired.pix.qrBase64).toBeNull();

  // A equipe vê o problema no topo da lista de pagamentos e da lista de viagens
  const list = (await (await r.admin.get("/api/admin/payments")).json()).payments as { rideId: string; status: string; qrBase64?: unknown; pixCopyPaste?: unknown }[];
  const row = list.find((p) => p.rideId === r.ride.id)!;
  expect(row.status).toBe("expired");
  expect(row).not.toHaveProperty("pixCopyPaste");
  expect(list.findIndex((p) => p.rideId === r.ride.id)).toBeLessThan(10);

  // O motorista não pode gerar o Pix da corrida; o passageiro pode
  expect((await r.d.c.post(`/api/rides/${r.ride.id}/pix`, { data: {} })).status()).toBe(403);
  const again = await r.pass.c.post(`/api/rides/${r.ride.id}/pix`, { data: {} });
  expect(again.ok(), await again.text()).toBeTruthy();
  const v = await view(r.pass.c, r.ride.id);
  expect(v.pix.status).toBe("pending");
  expect(v.pix.attempt).toBe(2);
  const posts = (await fake()).posts.filter((p) => p.startsWith(`${r.ride.id}|`));
  expect(posts).toEqual([`${r.ride.id}|ride-${r.ride.id}-1`, `${r.ride.id}|ride-${r.ride.id}-2`]);
  // Com a cobrança viva, não dá para gerar outra por cima
  expect((await r.pass.c.post(`/api/rides/${r.ride.id}/pix`, { data: {} })).status()).toBe(409);
  await offline(r.d.c);
});

test("Pix aprovado com valor diferente vai para revisão; baixa manual credita uma vez, com motivo e auditoria", async () => {
  const r = await pixRide();
  const before = await balance(r.d.c);
  await r.finish();
  const [mp] = await forRide(r.ride.id);
  await fakeSet(mp.id, { status: "approved", transaction_amount: 0.5 });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).pix?.status, { timeout: 30_000 }).toBe("review");
  expect(await balance(r.d.c)).toBe(before);
  const pay = ((await (await r.admin.get("/api/admin/payments")).json()).payments as { id: string; rideId: string; note: string }[]).find((p) => p.rideId === r.ride.id)!;
  expect(pay.note).toMatch(/valor/);

  // Motivo obrigatório
  expect((await r.admin.post(`/api/admin/payments/${pay.id}/manual-paid`, { data: {} })).status()).toBe(400);
  expect((await r.admin.post(`/api/admin/payments/${pay.id}/manual-paid`, { data: { reason: "curto" } })).ok()).toBeTruthy();
  const after = await balance(r.d.c);
  expect(after).toBeGreaterThan(before);
  expect((await view(r.pass.c, r.ride.id)).paymentStatus).toBe("paid");
  // Segunda baixa: recusada, sem crédito em dobro
  expect((await r.admin.post(`/api/admin/payments/${pay.id}/manual-paid`, { data: { reason: "de novo, por engano" } })).status()).toBe(409);
  expect(await balance(r.d.c)).toBe(after);
  // Regerar uma cobrança já paga também é recusado
  expect((await r.admin.post(`/api/admin/payments/${pay.id}/regenerate`, { data: { reason: "teste de recusa" } })).status()).toBe(409);
  await offline(r.d.c);
});

test("Equipe regera a cobrança de um Pix falho (precisa de reautenticação e motivo)", async () => {
  const r = await pixRide();
  await r.finish();
  const [mp] = await forRide(r.ride.id);
  await fakeSet(mp.id, { status: "rejected" });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).pix?.status, { timeout: 30_000 }).toBe("failed");
  const pay = ((await (await r.admin.get("/api/admin/payments")).json()).payments as { id: string; rideId: string }[]).find((p) => p.rideId === r.ride.id)!;
  expect((await r.admin.post(`/api/admin/payments/${pay.id}/regenerate`, { data: { reason: "x" } })).status()).toBe(400);
  const ok = await r.admin.post(`/api/admin/payments/${pay.id}/regenerate`, { data: { reason: "Passageiro pediu nova cobrança" } });
  expect(ok.ok(), await ok.text()).toBeTruthy();
  expect((await view(r.pass.c, r.ride.id)).pix.status).toBe("pending");
  expect((await view(r.pass.c, r.ride.id)).pix.attempt).toBe(2);
  await offline(r.d.c);
});

test("Pix devolvido depois de pago: ajuste negativo no saldo do motorista, uma vez só", async () => {
  const r = await pixRide();
  const before = await balance(r.d.c);
  await r.finish();
  const [mp] = await forRide(r.ride.id);
  await fakeSet(mp.id, { status: "approved" });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).paymentStatus, { timeout: 30_000 }).toBe("paid");
  const credited = await balance(r.d.c);
  expect(credited).toBeGreaterThan(before);
  await fakeSet(mp.id, { status: "refunded" });
  await expect.poll(async () => (await view(r.pass.c, r.ride.id)).paymentStatus, { timeout: 30_000 }).toBe("refunded");
  await expect.poll(() => balance(r.d.c)).toBe(before);
  await new Promise((ok) => setTimeout(ok, 3500));
  expect(await balance(r.d.c)).toBe(before); // não lança de novo
  await offline(r.d.c);
});

test("Total zero (cupom de 100%) liquida sem chamar o provedor e credita o motorista", async () => {
  const admin = await adminApi();
  const code = `Z${unique()}`.toUpperCase();
  expect((await admin.post("/api/admin/r/coupons", { data: { code, kind: "percent", value: 10000, active: true } })).ok()).toBeTruthy();
  const r = await pixRide({ couponCode: code });
  expect(r.ride.totalCents).toBe(0);
  const before = await balance(r.d.c);
  await r.finish();
  const v = await view(r.pass.c, r.ride.id);
  expect(v.paymentStatus).toBe("paid");
  expect(v.pix).toBeNull();
  expect(await forRide(r.ride.id)).toHaveLength(0);
  expect((await fake()).posts.some((p) => p.startsWith(`${r.ride.id}|`))).toBe(false);
  expect(await balance(r.d.c)).toBeGreaterThan(before);
  await offline(r.d.c);
});

test("Pix pelo app desliga no painel sem redeploy", async () => {
  const admin = await adminApi();
  const rules = (await (await admin.get("/api/admin/settings")).json()).payments;
  expect(rules.pix).toBe(true);
  expect((await admin.post("/api/admin/settings", { data: { payments: { ...rules, pix: false } } })).ok()).toBeTruthy();
  try {
    const pass = await registerApi("Passageiro");
    const q = await (await pass.c.post("/api/rides?quote", { data: { origin: { lat: -19.47, lng: -42.54 }, dest: { lat: -19.5186, lng: -42.6289 } } })).json();
    expect(q.payment.pix.available).toBe(false);
  } finally {
    expect((await (await adminApi()).post("/api/admin/settings", { data: { payments: { ...rules, pix: true } } })).ok()).toBeTruthy();
  }
});
