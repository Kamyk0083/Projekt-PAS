// Etap V: partnerzy. API z kluczem (karta A), zdarzenia z podpisem (karta B) i serwer MCP (karta C).
// Stripe API to atrapa jak w etapie II; zdarzenia do partnera idą prawdziwym HTTP na lokalny
// serwer testowy, a podpis X-Signature sprawdzamy tak, jak opisuje to /docs.
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createHmac } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import Stripe from "stripe";

vi.mock("@/server/stripe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/server/stripe")>();
  const byKey = new Map<string, { id: string; url: string }>();
  const fake = {
    checkout: {
      sessions: {
        create: async (_params: Record<string, unknown>, opts?: { idempotencyKey?: string }) => {
          const key = opts?.idempotencyKey ?? String(Math.random());
          if (!byKey.has(key)) {
            const id = `cs_test_partner_${byKey.size + 1}_${Date.now()}`;
            byKey.set(key, { id, url: `https://checkout.stripe.com/c/pay/${id}` });
          }
          return byKey.get(key)!;
        },
      },
    },
    refunds: { create: async () => ({ id: `re_test_${Date.now()}` }) },
  };
  return { ...actual, callStripe: async (_what: string, fn: (s: unknown) => Promise<unknown>) => fn(fake) };
});

import { closeDb, collections } from "@/server/db";
import { GET as publicEvents } from "@/app/api/events/route";
import { GET as publicEvent } from "@/app/api/events/[id]/route";
import { GET as publicReservation } from "@/app/api/reservations/[id]/route";
import { POST as checkoutRoute } from "@/app/api/reservations/[id]/checkout/route";
import { POST as stripeWebhookRoute } from "@/app/api/webhooks/stripe/route";
import { GET as partnerEvents } from "@/app/api/partner/v1/events/route";
import { GET as partnerEvent } from "@/app/api/partner/v1/events/[id]/route";
import { POST as partnerReserve } from "@/app/api/partner/v1/reservations/route";
import { GET as partnerReservation } from "@/app/api/partner/v1/reservations/[id]/route";
import { POST as partnerConfirm } from "@/app/api/partner/v1/reservations/[id]/confirm/route";
import { POST as webhookCreate } from "@/app/api/partner/v1/webhooks/route";
import { DELETE as webhookDelete } from "@/app/api/partner/v1/webhooks/[id]/route";
import { POST as mcpRoute } from "@/app/api/mcp/route";
import { runWorkerTick, stopWorker } from "@/server/worker";
import { nextDeadline } from "@/server/timer";

const EVENT = "orbita-siedem";
const STRIPE_SECRET = "whsec_test_kino_pasaz";
const KEY_A = "kp_test_partner_a_0123456789abcdef";
const KEY_B = "kp_test_partner_b_0123456789abcdef";
const APP_URL = "https://kino.example";
const ctx = (id: string) => ({ params: Promise.resolve({ id }) });
const person = { customerName: "Ola Partnerska", email: "ola@example.pl" };

// ---- Pomocnicze -------------------------------------------------------------------

const auth = (key?: string): Record<string, string> => (key ? { authorization: `Bearer ${key}` } : {});

async function body(res: Response) {
  return { status: res.status, headers: res.headers, json: await res.json() };
}

const reserveAs = async (key: string, seatId: string, extra: Record<string, string> = {}, who = person) =>
  body(
    await partnerReserve(
      new Request("http://test/api/partner/v1/reservations", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth(key), ...extra },
        body: JSON.stringify({ eventId: EVENT, seatId, ...who }),
      }),
      undefined as never,
    ),
  );

const getAs = async (key: string, id: string) =>
  body(await partnerReservation(new Request(`http://test/api/partner/v1/reservations/${id}`, { headers: auth(key) }), ctx(id)));

const confirmAs = async (key: string, id: string) =>
  body(
    await partnerConfirm(
      new Request(`http://test/api/partner/v1/reservations/${id}/confirm`, { method: "POST", headers: auth(key) }),
      ctx(id),
    ),
  );

const registerAs = async (key: string, url: unknown) =>
  body(
    await webhookCreate(
      new Request("http://test/api/partner/v1/webhooks", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth(key) },
        body: JSON.stringify({ url }),
      }),
      undefined as never,
    ),
  );

const deleteAs = async (key: string, id: string) =>
  body(await webhookDelete(new Request(`http://test/api/partner/v1/webhooks/${id}`, { method: "DELETE", headers: auth(key) }), ctx(id)));

async function expireReservation(id: string) {
  const { reservations, seats } = await collections();
  const past = new Date(Date.now() - 1000);
  await reservations.updateOne({ _id: id }, { $set: { expiresAt: past } });
  await seats.updateMany({ reservationId: id }, { $set: { expiresAt: past } });
}

/** Zadania w kolejce widoczne od razu (bez czekania na backoff) i jeden przebieg workera. */
async function drainQueue() {
  const { jobs } = await collections();
  await jobs.updateMany({ status: "pending" }, { $set: { visibleAt: new Date(0) } });
  return runWorkerTick();
}

// Odbiorca zdarzeń partnera: prawdziwy serwer HTTP na losowym porcie.
type Received = { path: string; headers: IncomingHttpHeaders; raw: string; json: { id: string; type: string; createdAt: string; data: Record<string, unknown> } };
const received: Received[] = [];
let replyStatus = 200;
let receiver: Server;
let receiverUrl = "";

function verify(secret: string, r: Received) {
  const timestamp = String(r.headers["x-timestamp"]);
  const expected = createHmac("sha256", secret).update(`${timestamp}.${r.raw}`).digest("hex");
  return r.headers["x-signature"] === expected;
}

// MCP: JSON-RPC po Streamable HTTP. Odpowiedź może przyjść jako JSON albo jako strumień SSE.
let rpcId = 0;
async function mcp(key: string | undefined, method: string, params: Record<string, unknown> = {}) {
  const res = await mcpRoute(
    new Request("http://test/api/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": "2025-06-18",
        ...auth(key),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    }),
  );
  const text = await res.text();
  if (res.status !== 200) return { status: res.status, headers: res.headers, json: JSON.parse(text) };
  const payload = res.headers.get("content-type")?.includes("text/event-stream")
    ? text
        .split("\n")
        .filter((l) => l.startsWith("data: "))
        .map((l) => l.slice(6))
        .at(-1)!
    : text;
  return { status: res.status, headers: res.headers, json: JSON.parse(payload) };
}

async function tool(key: string, name: string, args: Record<string, unknown>) {
  const res = await mcp(key, "tools/call", { name, arguments: args });
  expect(res.status).toBe(200);
  return res.json.result as { isError?: boolean; structuredContent: Record<string, unknown>; content: { text: string }[] };
}

// ---- Przygotowanie ------------------------------------------------------------------

beforeAll(async () => {
  process.env.WORKER_ENABLED = "false";
  process.env.RATE_LIMIT_ENABLED = "false";
  process.env.MAILER_FAILURE_RATE = "0";
  process.env.MAILER_LATENCY_MS = "0";
  process.env.STRIPE_WEBHOOK_SECRET = STRIPE_SECRET;
  process.env.APP_URL = APP_URL;
  process.env.PARTNER_KEYS = `partner-a=${KEY_A}, partner-b=${KEY_B}`;
  process.env.PARTNER_WEBHOOK_ALLOW_PRIVATE = "true";
  delete process.env.LEGACY_PURCHASE_WITHOUT_PAYMENT;

  receiver = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      received.push({ path: req.url ?? "", headers: req.headers, raw, json: JSON.parse(raw) });
      res.writeHead(replyStatus).end();
    });
  });
  await new Promise<void>((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  receiverUrl = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}`;
  await collections();
});

beforeEach(async () => {
  process.env.RESERVATION_TTL_SECONDS = "120";
  process.env.PARTNER_WEBHOOK_ALLOW_PRIVATE = "true";
  received.length = 0;
  replyStatus = 200;
  const c = await collections();
  await Promise.all([
    c.seats.deleteMany({}),
    c.reservations.deleteMany({}),
    c.jobs.deleteMany({}),
    c.deadLetters.deleteMany({}),
    c.stripeEvents.deleteMany({}),
    c.partnerWebhooks.deleteMany({}),
    c.partnerEvents.deleteMany({}),
    c.partnerRate.deleteMany({}),
    c.waitlist.deleteMany({}),
    c.partnerIdempotency.deleteMany({}),
  ]);
});

afterAll(async () => {
  stopWorker();
  await new Promise((resolve) => receiver.close(resolve));
  await closeDb();
});

// ---- Karta A ------------------------------------------------------------------------

describe("A. API dla partnerów", () => {
  it("bez klucza albo z cudzym kluczem: 401 { error: { code, message } }", async () => {
    const variants: Record<string, string>[] = [{}, { authorization: "Bearer nie-ten-klucz-0000000000" }, { authorization: KEY_A }];
    for (const headers of variants) {
      const res = await body(await partnerEvents(new Request("http://test/api/partner/v1/events", { headers }), undefined as never));
      expect(res.status).toBe(401);
      expect(res.json).toEqual({ error: { code: "UNAUTHORIZED", message: expect.any(String) } });
      expect(res.headers.get("www-authenticate")).toMatch(/^Bearer/);
    }
  });

  it("GET events i events/:id zwracają to samo co publiczne API", async () => {
    const mine = await body(await partnerEvents(new Request("http://test/api/partner/v1/events", { headers: auth(KEY_A) }), undefined as never));
    const pub = await body(await publicEvents(new Request("http://test/api/events"), undefined as never));
    expect(mine.status).toBe(200);
    expect(mine.json).toEqual(pub.json);

    const one = await body(await partnerEvent(new Request(`http://test/api/partner/v1/events/${EVENT}`, { headers: auth(KEY_A) }), ctx(EVENT)));
    const pubOne = await body(await publicEvent(new Request(`http://test/api/events/${EVENT}`), ctx(EVENT)));
    expect(one.json).toEqual(pubOne.json);
    expect(one.json).toMatchObject({ event: { id: EVENT }, takenSeats: [], soldOut: false });
  });

  it("rezerwacja: 201 { reservationId, expiresAt }, fotel zajęty także w sklepie", async () => {
    const res = await reserveAs(KEY_A, "C3");
    expect(res.status).toBe(201);
    expect(res.json).toMatchObject({ reservationId: expect.any(String), expiresAt: expect.any(String) });
    const pub = await body(await publicEvent(new Request(`http://test/api/events/${EVENT}`), ctx(EVENT)));
    expect(pub.json.takenSeats).toContain("C3");

    const taken = await reserveAs(KEY_B, "C3");
    expect(taken.status).toBe(409);
    expect(taken.json.error.code).toBe("SEAT_TAKEN");
  });

  it("timer planuje webhook reservation.expired na termin rezerwacji partnera", async () => {
    const { json } = await reserveAs(KEY_A, "C4");
    expect(await nextDeadline()).toEqual(new Date(json.expiresAt));

    await expireReservation(json.reservationId);
    expect(await nextDeadline()).not.toBeNull();
    expect((await nextDeadline())!.getTime()).toBeLessThanOrEqual(Date.now());
  });

  it("Idempotency-Key jak w Stripe: ta sama odpowiedź, inne parametry 400, klucze partnerów się nie mieszają", async () => {
    const key = { "idempotency-key": "order-2026-0001" };
    const first = await reserveAs(KEY_A, "D4", key);
    const again = await reserveAs(KEY_A, "D4", key);
    expect(first.status).toBe(201);
    expect(again.status).toBe(201);
    expect(again.headers.get("idempotent-replayed")).toBe("true");
    expect(again.json).toEqual(first.json);
    const { reservations } = await collections();
    expect(await reservations.countDocuments({ seatId: "D4" })).toBe(1);

    const other = await reserveAs(KEY_A, "D4", key, { ...person, email: "ktos@example.pl" });
    expect(other.status).toBe(400);
    expect(other.json).toEqual({ error: { code: "IDEMPOTENCY_MISMATCH", message: expect.any(String) } });

    // Ten sam klucz u partnera B to zupełnie inne żądanie.
    const b = await reserveAs(KEY_B, "D5", key);
    expect(b.status).toBe(201);
    expect(b.json.reservationId).not.toBe(first.json.reservationId);

    // Klucz w dowolnym formacie Stripe'a (1–255 znaków), np. krótki albo UUID.
    expect((await reserveAs(KEY_A, "D6", { "idempotency-key": "x1" })).status).toBe(201);
    expect((await reserveAs(KEY_A, "D7", { "idempotency-key": crypto.randomUUID() })).status).toBe(201);
    expect((await reserveAs(KEY_A, "D8", { "idempotency-key": "a".repeat(256) })).status).toBe(400);
  });

  it("Idempotency-Key: zapisana odmowa wraca przy ponowieniu, niepoprawne dane nie zużywają klucza", async () => {
    const holder = await reserveAs(KEY_B, "C5");
    const key = { "idempotency-key": "order-taken-seat" };
    const refused = await reserveAs(KEY_A, "C5", key);
    expect(refused.status).toBe(409);
    expect(refused.json.error.code).toBe("SEAT_TAKEN");

    // Fotel się zwolnił, ale jak w Stripe ten sam klucz oddaje zapisany wynik pierwszego żądania.
    await expireReservation(holder.json.reservationId);
    const replayed = await reserveAs(KEY_A, "C5", key);
    expect(replayed.status).toBe(409);
    expect(replayed.headers.get("idempotent-replayed")).toBe("true");
    expect(replayed.json).toEqual(refused.json);
    // Nowy klucz to nowe żądanie.
    expect((await reserveAs(KEY_A, "C5", { "idempotency-key": "order-taken-seat-2" })).status).toBe(201);

    // Błąd walidacji (400 przed wykonaniem) nie zapisuje wyniku: poprawione żądanie z tym kluczem przechodzi.
    const bad = await reserveAs(KEY_A, "C6", { "idempotency-key": "order-fix-me" }, { ...person, email: "zly" });
    expect(bad.status).toBe(400);
    expect((await reserveAs(KEY_A, "C6", { "idempotency-key": "order-fix-me" })).status).toBe(201);
  });

  it("Idempotency-Key: równoległe żądania z tym samym kluczem dają jedną rezerwację", async () => {
    const key = { "idempotency-key": "order-parallel-1" };
    const results = await Promise.all(Array.from({ length: 6 }, () => reserveAs(KEY_A, "B7", key)));
    const ok = results.filter((r) => r.status === 201);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.json.reservationId)).size).toBe(1);
    for (const r of results.filter((r) => r.status !== 201)) {
      expect(r.status).toBe(409);
      expect(r.json.error.code).toBe("IDEMPOTENCY_IN_PROGRESS");
    }
    const { reservations } = await collections();
    expect(await reservations.countDocuments({ seatId: "B7" })).toBe(1);
    // Po zakończeniu pierwszego żądania ponowienie dostaje jego wynik.
    expect((await reserveAs(KEY_A, "B7", key)).json.reservationId).toBe(ok[0].json.reservationId);
  });

  it("nieznany adres i zła metoda: 404 i 405 w postaci { error: { code, message } }", async () => {
    const { GET: unknownRoute } = await import("@/app/api/partner/v1/[...path]/route");
    const { GET: wrongMethod } = await import("@/app/api/partner/v1/reservations/route");
    const missing = await body(
      await unknownRoute(new Request("http://test/api/partner/v1/nie-ma", { headers: auth(KEY_A) }), undefined as never),
    );
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: { code: "NOT_FOUND", message: expect.any(String) } });
    const noKey = await unknownRoute(new Request("http://test/api/partner/v1/nie-ma"), undefined as never);
    expect(noKey.status).toBe(401);

    const method = await body(await wrongMethod(new Request("http://test/api/partner/v1/reservations")));
    expect(method.status).toBe(405);
    expect(method.headers.get("allow")).toBe("POST");
    expect(method.json).toEqual({ error: { code: "METHOD_NOT_ALLOWED", message: expect.any(String) } });
  });

  it("partner widzi tylko swoje rezerwacje: cudza to 404 przy GET i confirm", async () => {
    const { json } = await reserveAs(KEY_A, "E5");
    expect((await getAs(KEY_A, json.reservationId)).status).toBe(200);
    for (const res of [await getAs(KEY_B, json.reservationId), await confirmAs(KEY_B, json.reservationId)]) {
      expect(res.status).toBe(404);
      expect(res.json.error.code).toBe("NOT_FOUND");
    }
    expect((await getAs(KEY_A, "00000000-0000-0000-0000-000000000000")).status).toBe(404);
  });

  it("confirm: sprzedaż bez płatności, { code }; ponowienie daje ten sam kod; GET pokazuje paid", async () => {
    const { json } = await reserveAs(KEY_A, "F6");
    const held = await getAs(KEY_A, json.reservationId);
    expect(held.json).toMatchObject({ status: "held", expiresAt: json.expiresAt });
    expect(held.json.code).toBeUndefined();

    const sale = await confirmAs(KEY_A, json.reservationId);
    expect(sale.status).toBe(200);
    expect(sale.json).toEqual({ code: expect.stringMatching(/^KP-/) });
    const again = await confirmAs(KEY_A, json.reservationId);
    expect(again.json.code).toBe(sale.json.code);

    const paid = await getAs(KEY_A, json.reservationId);
    expect(paid.json).toMatchObject({ status: "paid", code: sale.json.code, soldBy: "partner" });
    // Nikt nie płacił Stripe'em, a fotel jest sprzedany.
    const { seats, jobs } = await collections();
    expect(await seats.findOne({ reservationId: json.reservationId })).toMatchObject({ status: "sold" });
    expect(await jobs.countDocuments({ topic: "ticket-email" })).toBe(0);
    const pub = await (await publicReservation(new Request("http://x"), ctx(json.reservationId))).json();
    expect(pub).toMatchObject({ status: "paid", emailStatus: "none" });
  });

  it("confirm po wygaśnięciu: 410 RESERVATION_EXPIRED, status expired", async () => {
    const { json } = await reserveAs(KEY_A, "G7");
    await expireReservation(json.reservationId);
    const res = await confirmAs(KEY_A, json.reservationId);
    expect(res.status).toBe(410);
    expect(res.json).toEqual({ error: { code: "RESERVATION_EXPIRED", message: expect.any(String) } });
    expect((await getAs(KEY_A, json.reservationId)).json.status).toBe("expired");
  });

  it("limit 60 żądań na minutę na klucz: 61. dostaje 429 z Retry-After, drugi klucz działa dalej", async () => {
    const call = (key: string) =>
      partnerEvents(new Request("http://test/api/partner/v1/events", { headers: auth(key) }), undefined as never);
    const statuses: number[] = [];
    for (let i = 0; i < 60; i++) statuses.push((await call(KEY_A)).status);
    expect(statuses.every((s) => s === 200)).toBe(true);

    const limited = await body(await call(KEY_A));
    expect(limited.status).toBe(429);
    expect(limited.json.error.code).toBe("RATE_LIMITED");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(limited.headers.get("x-ratelimit-remaining")).toBe("0");

    // MCP liczy się do tego samego limitu.
    expect((await mcp(KEY_A, "tools/list")).status).toBe(429);
    expect((await call(KEY_B)).status).toBe(200);
  });
});

// ---- Karta B ------------------------------------------------------------------------

describe("B. Powiadomienia dla partnerów", () => {
  it("rejestracja: 201 { webhookId, secret }; ten sam adres drugi raz: 200 i ten sam wpis", async () => {
    const first = await registerAs(KEY_A, `${receiverUrl}/a`);
    expect(first.status).toBe(201);
    expect(first.json).toMatchObject({ webhookId: expect.stringMatching(/^wh_/), secret: expect.stringMatching(/^whsec_/) });
    const again = await registerAs(KEY_A, `${receiverUrl}/a`);
    expect(again.status).toBe(200);
    expect(again.json.webhookId).toBe(first.json.webhookId);
  });

  it("zły adres i adresy sieci prywatnej (SSRF): 400", async () => {
    process.env.PARTNER_WEBHOOK_ALLOW_PRIVATE = "false";
    for (const url of [undefined, "nie-adres", "ftp://example.com/x", "http://example.com/hook", `${receiverUrl}/a`, "https://169.254.169.254/latest", "https://localhost/x", "https://user:pass@example.com/"]) {
      const res = await registerAs(KEY_A, url);
      expect(res.status, String(url)).toBe(400);
      expect(res.json.error.code).toBe("VALIDATION");
    }
  });

  it("ticket.purchased: podpisane zdarzenie tylko do właściciela rezerwacji", async () => {
    const hookA = await registerAs(KEY_A, `${receiverUrl}/a`);
    await registerAs(KEY_B, `${receiverUrl}/b`);
    const { json } = await reserveAs(KEY_A, "B2");
    const { json: sale } = await confirmAs(KEY_A, json.reservationId);
    await drainQueue();

    expect(received).toHaveLength(1);
    const [event] = received;
    expect(event.path).toBe("/a");
    expect(verify(hookA.json.secret, event)).toBe(true);
    expect(verify("whsec_zly", event)).toBe(false);
    expect(Math.abs(Number(event.headers["x-timestamp"]) - Date.now() / 1000)).toBeLessThan(30);
    expect(event.json).toEqual({
      id: expect.stringMatching(/^evt_/),
      type: "ticket.purchased",
      createdAt: expect.any(String),
      data: expect.objectContaining({ reservationId: json.reservationId, code: sale.code, status: "paid", soldBy: "partner", channel: "api" }),
    });

    await drainQueue(); // powtórny przebieg nic nie wysyła
    expect(received).toHaveLength(1);
  });

  it("reservation.expired: jedno zdarzenie po wygaśnięciu, nic dla opłaconych", async () => {
    const hook = await registerAs(KEY_A, `${receiverUrl}/a`);
    const lapsed = (await reserveAs(KEY_A, "H8")).json;
    const sold = (await reserveAs(KEY_A, "H9")).json;
    await confirmAs(KEY_A, sold.reservationId);
    await expireReservation(lapsed.reservationId);
    await expireReservation(sold.reservationId);

    await drainQueue();
    await drainQueue();
    const types = received.map((r) => `${r.json.type}:${r.json.data.reservationId}`).sort();
    expect(types).toEqual([`reservation.expired:${lapsed.reservationId}`, `ticket.purchased:${sold.reservationId}`].sort());
    const expired = received.find((r) => r.json.type === "reservation.expired")!;
    expect(verify(hook.json.secret, expired)).toBe(true);
    expect(expired.json.data).toMatchObject({ status: "expired", seatId: "H8" });
  });

  it("odbiorca odpowiada 500: ponowienie wysyła to samo zdarzenie (to samo id i ciało)", async () => {
    await registerAs(KEY_A, `${receiverUrl}/a`);
    const { json } = await reserveAs(KEY_A, "A1");
    replyStatus = 500;
    await confirmAs(KEY_A, json.reservationId);
    await drainQueue();
    expect(received).toHaveLength(1);
    const { jobs } = await collections();
    expect(await jobs.findOne({ topic: "partner-event" })).toMatchObject({ status: "pending", lastError: expect.stringContaining("500") });

    replyStatus = 200;
    await drainQueue();
    expect(received).toHaveLength(2);
    expect(received[1].raw).toBe(received[0].raw);
    expect(await jobs.findOne({ topic: "partner-event" })).toMatchObject({ status: "done" });
  });

  it("DELETE wyłącza adres: kolejne zdarzenia tam nie idą; cudzy webhook to 404", async () => {
    const hook = await registerAs(KEY_A, `${receiverUrl}/a`);
    expect((await deleteAs(KEY_B, hook.json.webhookId)).status).toBe(404);
    const off = await deleteAs(KEY_A, hook.json.webhookId);
    expect(off.status).toBe(200);
    expect(off.json).toEqual({ webhookId: hook.json.webhookId, active: false });
    expect((await deleteAs(KEY_A, hook.json.webhookId)).status).toBe(200);

    const { json } = await reserveAs(KEY_A, "A2");
    await confirmAs(KEY_A, json.reservationId);
    await drainQueue();
    expect(received).toHaveLength(0);
  });
});

// ---- Karta C ------------------------------------------------------------------------

describe("C. Asystent AI (MCP)", () => {
  it("bez klucza: 401", async () => {
    const res = await mcp(undefined, "tools/list");
    expect(res.status).toBe(401);
    expect(res.json.error.code).toBe("UNAUTHORIZED");
  });

  it("udostępnia search_events, get_seats, reserve_seat i get_reservation", async () => {
    const res = await mcp(KEY_A, "tools/list");
    expect(res.status).toBe(200);
    const names = (res.json.result.tools as { name: string }[]).map((t) => t.name).sort();
    expect(names).toEqual(["get_reservation", "get_seats", "reserve_seat", "search_events"]);
  });

  it("szuka seansu, pokazuje miejsca, rezerwuje i podaje link do płatności", async () => {
    const found = await tool(KEY_A, "search_events", { query: "orbita" });
    const events = found.structuredContent.events as { eventId: string; freeSeats: number }[];
    expect(events.map((e) => e.eventId)).toContain(EVENT);

    const seats = await tool(KEY_A, "get_seats", { eventId: EVENT });
    expect(seats.structuredContent.freeSeats).toContain("F7");

    const reserved = await tool(KEY_A, "reserve_seat", { eventId: EVENT, seatId: "f7", ...person });
    expect(reserved.isError).toBeFalsy();
    const { reservationId, expiresAt, paymentUrl } = reserved.structuredContent as Record<string, string>;
    expect(expiresAt).toEqual(expect.any(String));
    expect(paymentUrl).toBe(`${APP_URL}/rezerwacja/${reservationId}`);

    const after = await tool(KEY_A, "get_seats", { eventId: EVENT });
    expect(after.structuredContent.freeSeats).not.toContain("F7");

    const state = await tool(KEY_A, "get_reservation", { reservationId });
    expect(state.structuredContent).toMatchObject({ status: "held", paymentUrl });

    // Rezerwacja z MCP należy do partnera tego klucza: widzi ją też w API, inny partner nie.
    expect((await getAs(KEY_A, reservationId)).json).toMatchObject({ status: "held", channel: "mcp" });
    const foreign = await tool(KEY_B, "get_reservation", { reservationId });
    expect(foreign.isError).toBe(true);
    expect(foreign.structuredContent).toMatchObject({ error: { code: "NOT_FOUND" } });

    const taken = await tool(KEY_B, "reserve_seat", { eventId: EVENT, seatId: "F7", ...person });
    expect(taken.isError).toBe(true);
    expect(taken.structuredContent).toMatchObject({ error: { code: "SEAT_TAKEN" } });
  });

  it("użytkownik płaci za miejsce od asystenta: partner dostaje ticket.purchased", async () => {
    const hook = await registerAs(KEY_A, `${receiverUrl}/a`);
    const reserved = await tool(KEY_A, "reserve_seat", { eventId: EVENT, seatId: "E1", ...person });
    const { reservationId } = reserved.structuredContent as Record<string, string>;

    const checkout = await (
      await checkoutRoute(new Request(`http://test/api/reservations/${reservationId}/checkout`, { method: "POST" }), ctx(reservationId))
    ).json();
    const sessionId = new URL(checkout.url).pathname.split("/").at(-1)!;
    const payload = JSON.stringify({
      id: `evt_stripe_${Date.now()}`,
      object: "event",
      type: "checkout.session.completed",
      data: {
        object: {
          id: sessionId,
          object: "checkout.session",
          client_reference_id: reservationId,
          amount_total: 3200,
          currency: "pln",
          payment_status: "paid",
          payment_intent: `pi_${sessionId}`,
        },
      },
    });
    const header = Stripe.webhooks.generateTestHeaderString({ payload, secret: STRIPE_SECRET });
    const res = await stripeWebhookRoute(
      new Request("http://test/api/webhooks/stripe", {
        method: "POST",
        headers: { "content-type": "application/json", "stripe-signature": header },
        body: payload,
      }),
      undefined as never,
    );
    expect(res.status).toBe(200);

    await drainQueue();
    const event = received.find((r) => r.json.type === "ticket.purchased");
    expect(event).toBeDefined();
    expect(verify(hook.json.secret, event!)).toBe(true);
    expect(event!.json.data).toMatchObject({ reservationId, status: "paid", soldBy: "customer", channel: "mcp", code: expect.any(String) });

    const state = await tool(KEY_A, "get_reservation", { reservationId });
    expect(state.structuredContent).toMatchObject({ status: "paid", code: event!.json.data.code });
  });
});
