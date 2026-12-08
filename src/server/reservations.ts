import { randomBytes, randomUUID } from "node:crypto";
import type { ClientSession } from "mongodb";
import { z } from "zod";
import { collections, duplicateKeyField, getDb, isDuplicateKey, type ReservationDoc } from "./db";
import { config } from "./config";
import { AppError, badRequest, notFound } from "./errors";
import { getEventDoc, toEvent } from "./events";
import { ticketEmailJob } from "./jobs";
import { enqueuePartnerEvent } from "./partner/events";
import { cachedBalance } from "./loyalty";
import { isSeatInHall } from "@/lib/hall";
import { maxPointsFor, pointsToGrosze } from "@/lib/loyalty";
import type { EmailStatus, ReservationStatus, ReservationView } from "@/lib/types";

export const reservationInput = z.object({
  eventId: z.string().trim().min(1).max(100),
  seatId: z.string().trim().toUpperCase().min(2).max(10),
  customerName: z
    .string()
    .trim()
    .min(2, "Podaj imię (co najmniej 2 znaki).")
    .max(80, "Imię może mieć najwyżej 80 znaków."),
  email: z.string().trim().toLowerCase().max(200).pipe(z.email("Podaj poprawny adres e-mail.")),
});

export type ReservationInput = z.infer<typeof reservationInput>;

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_.:-]{8,200}$/;
const RESERVATION_ID = /^[0-9a-f-]{36}$/i;

export const seatKey = (eventId: string, seatId: string) => `${eventId}|${seatId}`;

export function parseReservationInput(body: unknown): ReservationInput {
  const result = reservationInput.safeParse(body);
  if (!result.success) {
    const first = result.error.issues[0];
    const field = first?.path.join(".");
    throw badRequest(first ? (field ? `${field}: ${first.message}` : first.message) : "Niepoprawne dane.");
  }
  return result.data;
}

export function parseIdempotencyKey(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!IDEMPOTENCY_KEY.test(raw)) throw badRequest("Nagłówek Idempotency-Key ma niepoprawny format.");
  return raw;
}

type ReserveResult = { reservationId: string; expiresAt: string; amount: number; replayed: boolean };

/** Etap V: kto zakłada rezerwację. Brak = klient w naszym sklepie. */
export type ReservationOwner = { partnerId: string; channel: "api" | "mcp" };

function replayOf(doc: ReservationDoc, input: ReservationInput, owner?: ReservationOwner): ReserveResult {
  // Ten sam klucz, inna treść: to nie jest ponowienie, tylko błąd klienta.
  if (doc.eventId !== input.eventId || doc.seatId !== input.seatId) {
    throw new AppError(422, "IDEMPOTENCY_MISMATCH", "Ten klucz idempotencji użyto już dla innego fotela.");
  }
  // Partnerzy (jak w API Stripe'a): klucz wiąże całą treść żądania, nie tylko fotel.
  if (owner && (doc.customerName !== input.customerName || doc.email !== input.email)) {
    throw new AppError(422, "IDEMPOTENCY_MISMATCH", "Ten klucz idempotencji użyto już z inną treścią żądania.");
  }
  return { reservationId: doc._id, expiresAt: doc.expiresAt.toISOString(), amount: doc.amount, replayed: true };
}

// Rezerwacja fotela (karta B).
// - Atomowość (E01/E02): fotel to dokument o _id `${eventId}|${seatId}`. Zajęcie go to
//   warunkowy upsert: przejdzie tylko, gdy fotela nie ma albo jego blokada wygasła.
//   Gdy ktoś go trzyma, upsert próbuje wstawić duplikat _id i baza odrzuca drugi zapis.
// - Idempotencja (E02): klient wysyła Idempotency-Key; ponowienie zwraca tę samą rezerwację.
// - Transakcja: blokada fotela i rekord rezerwacji powstają razem albo wcale.
export async function reserve(
  input: ReservationInput,
  rawIdempotencyKey?: string,
  owner?: ReservationOwner,
): Promise<ReserveResult> {
  const { client } = await getDb();
  const { reservations, seats } = await collections();
  // Etap V: klucze idempotencji partnerów mają własną przestrzeń nazw, więc klucz partnera A
  // nigdy nie odda rezerwacji partnera B ani klienta sklepu.
  const idempotencyKey =
    rawIdempotencyKey && owner ? `partner:${owner.partnerId}:${rawIdempotencyKey}` : rawIdempotencyKey;

  if (idempotencyKey) {
    const existing = await reservations.findOne({ idempotencyKey }, { maxTimeMS: config.dbOpTimeoutMs });
    if (existing) return replayOf(existing, input, owner);
  }

  const event = await getEventDoc(input.eventId);
  if (!isSeatInHall(input.seatId, event.layout)) {
    throw badRequest(`W sali "${event.hall}" nie ma fotela ${input.seatId}.`);
  }
  if (event.startsAt.getTime() <= Date.now()) {
    throw new AppError(409, "EVENT_STARTED", "Ten seans już się rozpoczął.");
  }

  const now = new Date();
  const expiresAt = new Date(now.getTime() + config.reservationTtlMs);
  const reservationId = randomUUID();
  const key = seatKey(input.eventId, input.seatId);

  const session = client.startSession();
  try {
    await session.withTransaction(async () => {
      const previous = await seats.findOneAndUpdate(
        { _id: key, status: "held", expiresAt: { $lte: now } },
        {
          $set: {
            eventId: input.eventId,
            seatId: input.seatId,
            status: "held",
            reservationId,
            expiresAt,
            updatedAt: now,
          },
        },
        { upsert: true, returnDocument: "before", session },
      );
      // Fotel przejęty po wygasłej rezerwacji: domykamy jej status.
      if (previous) {
        await reservations.updateOne(
          { _id: previous.reservationId, status: "held" },
          { $set: { status: "expired" } },
          { session },
        );
      }
      await reservations.insertOne(
        {
          _id: reservationId,
          eventId: input.eventId,
          seatId: input.seatId,
          customerName: input.customerName,
          email: input.email,
          status: "held",
          // Cena z chwili rezerwacji: zmiana cennika nie zmieni kwoty do zapłaty.
          amount: event.price,
          currency: "pln",
          expiresAt,
          createdAt: now,
          checkouts: [],
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(owner ? { partnerId: owner.partnerId, partnerChannel: owner.channel } : {}),
        },
        { session },
      );
    });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    // Równoległe ponowienie z tym samym kluczem mogło wygrać wyścig: oddajemy jego wynik.
    if (idempotencyKey) {
      const existing = await reservations.findOne({ idempotencyKey });
      if (existing) return replayOf(existing, input, owner);
    }
    const field = duplicateKeyField(err);
    if (field === "_id" || field === undefined) {
      // Identyczne żądanie bez klucza (podwójny klik, retry innego klienta API): ten sam fotel
      // trzyma już ważna rezerwacja tej samej osoby, więc to ponowienie, a nie nowa rezerwacja.
      const same = await reservations.findOne({
        eventId: input.eventId,
        seatId: input.seatId,
        email: input.email,
        customerName: input.customerName,
        status: "held",
        expiresAt: { $gt: new Date() },
        // Ponowienie oddaje rezerwację tylko temu samemu właścicielowi (sklep albo ten sam partner).
        partnerId: owner ? owner.partnerId : { $exists: false },
      });
      if (same) {
        return { reservationId: same._id, expiresAt: same.expiresAt.toISOString(), amount: same.amount, replayed: true };
      }
      throw new AppError(409, "SEAT_TAKEN", `Fotel ${input.seatId} jest już zajęty. Wybierz inny.`);
    }
    throw err;
  } finally {
    await session.endSession();
  }

  return { reservationId, expiresAt: expiresAt.toISOString(), amount: event.price, replayed: false };
}

const CODE_ALPHABET = "23456789ABCDEFGHJKLMNPQRSTUVWXYZ"; // bez 0/O i 1/I

export function ticketCode(): string {
  const bytes = randomBytes(8);
  const chars = Array.from(bytes, (b) => CODE_ALPHABET[b % CODE_ALPHABET.length]).join("");
  return `KP-${chars.slice(0, 4)}-${chars.slice(4)}`;
}

export function parseReservationId(id: string) {
  if (!RESERVATION_ID.test(id)) throw notFound("rezerwacja");
  return id;
}

export const isPaid = (doc: Pick<ReservationDoc, "status">) => doc.status === "paid" || doc.status === "purchased";

/**
 * Etap IV: opłacona rezerwacja z oferty listy oczekujących kończy wpis jako "done" (kupił bilet).
 * Wołane w transakcji opłacenia, więc bilet i stan wpisu zmieniają się razem.
 * Warunek na `reservationId` chroni nowszą ofertę, gdy spóźniona płatność dotyczy starej.
 */
export async function markWaitlistDone(doc: ReservationDoc, now: Date, session: ClientSession) {
  if (!doc.waitlistId) return;
  const { waitlist } = await collections();
  await waitlist.updateOne(
    { _id: doc.waitlistId, $or: [{ reservationId: doc._id }, { status: "waiting" }] },
    {
      $set: {
        status: "done",
        active: false,
        reservationId: doc._id,
        seatId: doc.seatId,
        finishedAt: now,
        updatedAt: now,
      },
    },
    { session },
  );
}

// Zakup z etapu I (POST /purchase). Od etapu II bilet wydaje dopiero opłacenie w Stripe
// (webhook, src/server/payments.ts), więc tu oddajemy tylko kod już opłaconej rezerwacji.
// Stara ścieżka "kod bez płatności" działa wyłącznie z LEGACY_PURCHASE_WITHOUT_PAYMENT=true.
export async function purchase(rawId: string): Promise<{ code: string; replayed: boolean }> {
  const reservationId = parseReservationId(rawId);
  if (!config.legacyPurchase) {
    const { reservations } = await collections();
    const doc = await reservations.findOne({ _id: reservationId }, { maxTimeMS: config.dbOpTimeoutMs });
    if (!doc) throw notFound("rezerwacja");
    if (isPaid(doc) && doc.code) return { code: doc.code, replayed: true };
    if (doc.status === "expired" || doc.expiresAt <= new Date()) {
      throw new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");
    }
    throw new AppError(402, "PAYMENT_REQUIRED", "Bilet wydajemy po opłaceniu: POST /api/reservations/:id/checkout.");
  }
  return legacyPurchase(reservationId);
}

// Etap I: idempotentny z natury warunkowy zapis "held i niewygasła -> paid".
// Ponowne kliknięcie albo retry widzi status "paid" i dostaje ten sam kod.
// W tej samej transakcji trafia do kolejki zadanie wysłania biletu mailem (transactional outbox).
async function legacyPurchase(reservationId: string): Promise<{ code: string; replayed: boolean }> {
  const { client } = await getDb();
  const { reservations, seats, jobs } = await collections();
  const now = new Date();
  const code = ticketCode();

  const session = client.startSession();
  try {
    let result: { code: string; replayed: boolean } | undefined;
    await session.withTransaction(async () => {
      const updated = await reservations.findOneAndUpdate(
        { _id: reservationId, status: "held", expiresAt: { $gt: now } },
        { $set: { status: "paid", purchasedAt: now, code } },
        { returnDocument: "after", session },
      );

      if (!updated) {
        const existing = await reservations.findOne({ _id: reservationId }, { session });
        if (!existing) throw notFound("rezerwacja");
        if (isPaid(existing) && existing.code) {
          result = { code: existing.code, replayed: true };
          return;
        }
        throw new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");
      }

      const seat = await seats.updateOne(
        { _id: seatKey(updated.eventId, updated.seatId), reservationId, status: "held" },
        { $set: { status: "sold", expiresAt: null, updatedAt: now } },
        { session },
      );
      // Fotel przejęty przez kogoś innego po wygaśnięciu: transakcja się wycofa, bilet nie powstanie.
      if (seat.matchedCount !== 1) {
        throw new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");
      }

      await jobs.insertOne(ticketEmailJob(reservationId, now), { session });
      await markWaitlistDone(updated, now, session);
      await enqueuePartnerEvent("ticket.purchased", updated, now, session, code);
      result = { code, replayed: false };
    });
    return result!;
  } finally {
    await session.endSession();
  }
}

export function maskEmail(email: string): string {
  const [local, domain] = email.split("@");
  if (!domain) return email;
  const visible = local.slice(0, Math.min(2, local.length));
  return `${visible}${"•".repeat(Math.max(1, Math.min(6, local.length - visible.length)))}@${domain}`;
}

export async function getReservation(rawId: string): Promise<ReservationView> {
  const reservationId = parseReservationId(rawId);
  const { reservations, jobs, mails } = await collections();
  const doc = await reservations.findOne({ _id: reservationId }, { maxTimeMS: config.dbOpTimeoutMs });
  if (!doc) throw notFound("rezerwacja");

  const now = new Date();
  const event = await getEventDoc(doc.eventId);
  const status: ReservationStatus = isPaid(doc)
    ? "paid"
    : doc.status === "held" && doc.expiresAt > now
      ? "held"
      : "expired";

  let emailStatus: EmailStatus = "none";
  // Etap V: sprzedaż przez partnera nie wysyła maila (bilet przekazuje klientowi partner).
  if (status === "paid" && doc.soldBy !== "partner") {
    const job = await jobs.findOne({ _id: `ticket-email:${reservationId}` }, { projection: { status: 1 } });
    emailStatus = job?.status === "done" ? "sent" : job?.status === "dead" ? "failed" : "pending";
    // Etap IV: Resend może zgłosić webhookiem, że wysłany mail się odbił.
    if (emailStatus === "sent") {
      const mail = await mails.findOne({ _id: `ticket-email:${reservationId}` }, { projection: { bouncedAt: 1 } });
      if (mail?.bouncedAt) emailStatus = "failed";
    }
  }

  // Rozliczenie punktów (etap III). Przed zapłatą pokazujemy punkty zdjęte na bieżącą próbę
  // płatności, po zapłacie to, co faktycznie weszło do rachunku.
  const amount = doc.amount ?? event.price;
  const attempt = (doc.checkouts ?? []).at(-1);
  const reserved =
    attempt && attempt.expiresAt > now && (attempt.pointsState === "reserved" || attempt.pointsState === "pending")
      ? attempt.points
      : 0;
  const pointsUsed = isPaid(doc) ? (doc.pointsUsed ?? 0) : reserved;
  const pointsEarned = isPaid(doc) ? (doc.pointsEarned ?? 0) : 0;
  // Saldo tylko z naszego cache'a: ten endpoint jest odpytywany w pętli, więc nie wolno mu
  // ruszać Voucherify. Świeże saldo daje GET /api/loyalty i /api/reservations/:id/loyalty.
  const balance = await cachedBalance(doc.email);

  return {
    reservationId: doc._id,
    eventId: doc.eventId,
    seatId: doc.seatId,
    customerName: doc.customerName,
    emailMasked: maskEmail(doc.email),
    status,
    // Rezerwacje sprzed etapu II nie mają zapisanej kwoty: wtedy obowiązuje cena seansu.
    amount,
    currency: "pln",
    pointsUsed,
    pointsEarned,
    pointsValue: pointsToGrosze(pointsUsed),
    cardAmount: amount - pointsToGrosze(pointsUsed),
    loyalty: { balance, maxPoints: maxPointsFor(amount) },
    expiresAt: doc.expiresAt.toISOString(),
    ...(status === "paid" && doc.code ? { code: doc.code } : {}),
    purchasedAt: doc.purchasedAt?.toISOString() ?? null,
    refund: doc.refund?.status ?? null,
    emailStatus,
    fromWaitlist: Boolean(doc.waitlistId),
    event: toEvent(event),
    serverTime: now.toISOString(),
  };
}

// Sprzątanie wygasłych rezerwacji (praca w tle). Poprawność nie zależy od niego:
// zapytania i tak traktują wygasłe blokady jak wolne. Operacje są warunkowe,
// więc wielokrotne uruchomienie nic nie psuje.
export async function sweepExpired(now = new Date()) {
  const { reservations, seats } = await collections();
  const [expired, released] = await Promise.all([
    reservations.updateMany({ status: "held", expiresAt: { $lte: now } }, { $set: { status: "expired" } }),
    seats.deleteMany({ status: "held", expiresAt: { $lte: now } }),
  ]);
  return { expired: expired.modifiedCount, released: released.deletedCount };
}
