import { after } from "next/server";
import { randomUUID } from "node:crypto";
import { collections } from "./db";
import { config } from "./config";
import { runWorkerTick } from "./worker";

// Zegar kolejki (etap IV, kryteria IV.B1 i IV.B4). Rezerwacja i oferta wygasają po cichu: mija
// `expiresAt`, a w tym czasie nikt nie musi wysyłać żądań. Na serverless nie ma stale działającego
// procesu, a Vercel Cron na darmowym planie budzi nas raz dziennie. Dlatego zegar sam czeka na
// najbliższy termin (wygaśnięcie fotela w seansie z listą oczekujących, oferta, zaległy mail),
// robi wtedy przebieg workera (przesunięcie kolejki i wysyłka maila), a gdy kończy mu się czas
// funkcji, budzi swoje następne wywołanie. Gdy nic nie czeka, zegar się zatrzymuje.
//
// Naraz czeka tylko jeden przebieg (dzierżawa w bazie). Każdy krok jest i tak idempotentny
// (IV.B3), więc zdublowany zegar niczego by nie zepsuł, tylko zużył zasoby.

const LEASE_ID = "waitlist-clock";
const GRACE_MS = 500; // po expiresAt, żeby "expiresAt <= now" na pewno było prawdą
export const TIMER_BUDGET_MS = 45_000; // z zapasem poniżej maxDuration trasy /api/cron/timer (60 s)

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Najbliższa chwila, w której kolejka może się przesunąć albo powinien wyjść mail. */
export async function nextDeadline(now = new Date()): Promise<Date | null> {
  const { waitlist, reservations, jobs } = await collections();
  const eventIds = await waitlist.distinct("eventId", { status: { $in: ["waiting", "offered"] } });
  const candidates: Date[] = [];
  if (eventIds.length) {
    const held = await reservations.findOne(
      { eventId: { $in: eventIds }, status: "held", expiresAt: { $gt: now } },
      { sort: { expiresAt: 1 }, projection: { expiresAt: 1 }, maxTimeMS: config.dbOpTimeoutMs },
    );
    if (held) candidates.push(held.expiresAt);
    // Fotel, który wygasł, ale kolejka jeszcze go nie przejęła: trzeba działać od razu.
    const due = await reservations.findOne(
      { eventId: { $in: eventIds }, status: "held", expiresAt: { $lte: now } },
      { projection: { _id: 1 }, maxTimeMS: config.dbOpTimeoutMs },
    );
    if (due) candidates.push(now);
  }
  const mail = await jobs.findOne(
    { topic: "waitlist-offer", status: { $in: ["pending", "processing"] } },
    { sort: { visibleAt: 1 }, projection: { visibleAt: 1 }, maxTimeMS: config.dbOpTimeoutMs },
  );
  if (mail) candidates.push(mail.visibleAt);

  const expiredPartnerReservation = await reservations.findOne(
    {
      partnerId: { $type: "string" },
      partnerExpiredAt: { $exists: false },
      $or: [{ status: "expired" }, { status: "held", expiresAt: { $lte: now } }],
    },
    { projection: { _id: 1 }, maxTimeMS: config.dbOpTimeoutMs },
  );
  if (expiredPartnerReservation) candidates.push(now);

  const nextPartnerExpiration = await reservations.findOne(
    {
      partnerId: { $type: "string" },
      partnerExpiredAt: { $exists: false },
      status: "held",
      expiresAt: { $gt: now },
    },
    { sort: { expiresAt: 1 }, projection: { expiresAt: 1 }, maxTimeMS: config.dbOpTimeoutMs },
  );
  if (nextPartnerExpiration) candidates.push(nextPartnerExpiration.expiresAt);

  if (!candidates.length) return null;
  return new Date(Math.min(...candidates.map((d) => d.getTime())));
}

async function acquireLease(holder: string, untilMs: number): Promise<boolean> {
  const { timers } = await collections();
  const now = new Date();
  try {
    const res = await timers.updateOne(
      { _id: LEASE_ID, leaseUntil: { $lte: now } },
      { $set: { leaseUntil: new Date(untilMs), holder } },
      { upsert: true },
    );
    return res.modifiedCount + res.upsertedCount === 1;
  } catch {
    return false; // duplikat klucza przy upsercie: dzierżawę trzyma ktoś inny
  }
}

async function releaseLease(holder: string): Promise<void> {
  const { timers } = await collections();
  await timers.updateOne({ _id: LEASE_ID, holder }, { $set: { leaseUntil: new Date(0) } });
}

/**
 * Czeka na kolejne terminy i przesuwa kolejkę, najwyżej `budgetMs`. Zwraca "continue", gdy
 * terminy jeszcze zostały, a czas się skończył (wtedy trzeba obudzić następne wywołanie).
 */
export async function runTimerLoop(budgetMs = TIMER_BUDGET_MS): Promise<"idle" | "continue" | "busy"> {
  const holder = randomUUID();
  const start = Date.now();
  if (!(await acquireLease(holder, start + budgetMs + 5_000))) return "busy";
  try {
    let lastTick = 0;
    for (;;) {
      const deadline = await nextDeadline();
      if (!deadline) return "idle";
      // Najwyżej jeden przebieg na sekundę: zaległy mail przy otwartym bezpieczniku nie zapętli zegara.
      const wait = Math.max(0, deadline.getTime() + GRACE_MS - Date.now(), lastTick + 1_000 - Date.now());
      const remaining = budgetMs - (Date.now() - start);
      if (wait > remaining) {
        // Termin wypada po końcu tego wywołania: śpimy do końca budżetu i przekazujemy pałeczkę.
        await sleep(Math.max(0, remaining));
        return "continue";
      }
      if (wait > 0) await sleep(wait);
      lastTick = Date.now();
      await runWorkerTick().catch((err) => {
        console.error("[timer] przebieg workera nieudany", err instanceof Error ? err.message : err);
      });
    }
  } finally {
    await releaseLease(holder).catch(() => undefined);
  }
}

/** Budzi zegar w osobnym wywołaniu funkcji (z własnym limitem czasu). */
export async function wakeTimer(): Promise<void> {
  const headers: Record<string, string> = {};
  if (config.cronSecret) headers.authorization = `Bearer ${config.cronSecret}`;
  try {
    await fetch(`${config.appUrl}/api/cron/timer`, { method: "POST", headers, signal: AbortSignal.timeout(5_000) });
  } catch (err) {
    console.warn("[timer] nie udało się obudzić zegara", err instanceof Error ? err.message : err);
  }
}

const ensured = (globalThis as typeof globalThis & { __kinoTimerAt?: { at: number } }).__kinoTimerAt ?? { at: 0 };
(globalThis as typeof globalThis & { __kinoTimerAt?: { at: number } }).__kinoTimerAt = ensured;

/**
 * Po odpowiedzi na żądanie: obudź zegar, jeśli jest na co czekać. Żeby nie pytać bazy przy każdym
 * odczycie mapy, instancja budzi go najwyżej raz na 10 s (`force` pomija ten limit, np. przy
 * zapisie na listę). Gdy zegar już działa, nowe wywołanie kończy się od razu ("busy").
 */
export function ensureTimer(opts: { force?: boolean } = {}): void {
  if (!config.timerEnabled) return;
  if (!opts.force && Date.now() - ensured.at < 10_000) return;
  try {
    after(async () => {
      if (!(await nextDeadline().catch(() => null))) return;
      ensured.at = Date.now();
      await wakeTimer();
    });
  } catch {
    /* poza kontekstem żądania (testy, skrypty) */
  }
}
