import { collections, getDb, type PartnerChannel, type ReservationDoc } from "../db";
import { config } from "../config";
import { AppError, notFound } from "../errors";
import { eventDetails, listEvents, takenCounts } from "../events";
import {
  isPaid,
  parseReservationId,
  reserve,
  seatKey,
  ticketCode,
  type ReservationInput,
} from "../reservations";
import { advanceWaitlist, logAdvanceError } from "../waitlist";
import { kickWorker } from "../worker";
import type { Partner } from "./auth";
import { dayKey, formatDay, formatPrice, formatTime } from "@/lib/format";
import { rowsOf, totalSeats } from "@/lib/hall";
import type { CinemaEvent, EventDetails, ReservationStatus } from "@/lib/types";

// Jedna logika dla kart A (REST /api/partner/v1) i C (narzędzia MCP). Route handlery i narzędzia
// MCP są tylko nakładkami na te funkcje, a te z kolei wołają kod z etapów I–IV (rezerwacja,
// kolejka oczekujących, mapa sali), więc partner i klient na stronie widzą to samo.

export const paymentUrl = (reservationId: string) => `${config.appUrl}/rezerwacja/${reservationId}`;

// ---- Seanse ----------------------------------------------------------------------------------

export const partnerEvents = (): Promise<CinemaEvent[]> => listEvents();

/** To samo co publiczne GET /api/events/:id: kolejka oczekujących dogania stan przed mapą. */
export async function partnerEventDetails(eventId: string): Promise<EventDetails> {
  const advanced = await advanceWaitlist(eventId).catch((err) => (logAdvanceError(err), null));
  if (advanced?.offered) kickWorker();
  return eventDetails(eventId);
}

// ---- Rezerwacja i sprzedaż --------------------------------------------------------------------

export async function partnerReserve(
  partner: Partner,
  channel: PartnerChannel,
  input: ReservationInput,
): Promise<{ reservationId: string; expiresAt: string; replayed: boolean }> {
  // Jak w publicznym POST /api/reservations: zwolniony fotel należy się najpierw kolejce.
  const advanced = await advanceWaitlist(input.eventId).catch((err) => (logAdvanceError(err), null));
  if (advanced?.offered) kickWorker();
  const { reservationId, expiresAt, replayed } = await reserve(input, undefined, { partnerId: partner.id, channel });
  return { reservationId, expiresAt, replayed };
}

const expired = () => new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");

/**
 * Sprzedaż przez partnera (karta A), bez płatności: rozliczamy się raz w miesiącu.
 * Warunkowy zapis "held, niewygasła, moja, z kanału api -> paid" i fotel -> sold w jednej
 * transakcji, jak zakup z etapu I. Ponowienie zwraca ten sam kod. Bez maila i bez punktów:
 * klient należy do partnera. Zdarzenie ticket.purchased powstaje w karcie B ze stanu rezerwacji.
 */
export async function partnerConfirm(partner: Partner, rawId: string): Promise<{ code: string; replayed: boolean }> {
  const reservationId = parseReservationId(rawId);
  const { client } = await getDb();
  const { reservations, seats } = await collections();
  const now = new Date();
  const code = ticketCode();

  const session = client.startSession();
  try {
    let result: { code: string; replayed: boolean } | undefined;
    await session.withTransaction(async () => {
      const updated = await reservations.findOneAndUpdate(
        {
          _id: reservationId,
          "partner.id": partner.id,
          "partner.channel": "api",
          status: "held",
          expiresAt: { $gt: now },
        },
        { $set: { status: "paid", purchasedAt: now, code } },
        { returnDocument: "after", session },
      );

      if (!updated) {
        const existing = await reservations.findOne({ _id: reservationId, "partner.id": partner.id }, { session });
        if (!existing) throw notFound("rezerwacja");
        if (isPaid(existing) && existing.code) {
          result = { code: existing.code, replayed: true };
          return;
        }
        if (existing.partner?.channel === "mcp") {
          throw new AppError(
            409,
            "CUSTOMER_PAYMENT_REQUIRED",
            "Rezerwację założoną przez asystenta AI opłaca klient linkiem do płatności, nie potwierdzenie partnera.",
          );
        }
        throw expired();
      }

      const seat = await seats.updateOne(
        { _id: seatKey(updated.eventId, updated.seatId), reservationId, status: "held" },
        { $set: { status: "sold", expiresAt: null, updatedAt: now } },
        { session },
      );
      // Fotel przejęty po wygaśnięciu: transakcja się wycofa, bilet nie powstanie.
      if (seat.matchedCount !== 1) throw expired();
      result = { code, replayed: false };
    });
    return result!;
  } finally {
    await session.endSession();
  }
}

// ---- Stan rezerwacji --------------------------------------------------------------------------

export type PartnerReservationView = { status: ReservationStatus; expiresAt: string; code?: string };

export function statusOf(doc: ReservationDoc, now = new Date()): ReservationStatus {
  if (isPaid(doc)) return "paid";
  return doc.status === "held" && doc.expiresAt > now ? "held" : "expired";
}

/** Rezerwacja tego partnera. Cudza albo nieistniejąca to 404: nie zdradzamy, że istnieje. */
export async function ownReservation(partner: Partner, rawId: string): Promise<ReservationDoc> {
  const reservationId = parseReservationId(rawId);
  const { reservations } = await collections();
  const doc = await reservations.findOne(
    { _id: reservationId, "partner.id": partner.id },
    { maxTimeMS: config.dbOpTimeoutMs },
  );
  if (!doc) throw notFound("rezerwacja");
  return doc;
}

export async function partnerReservation(partner: Partner, rawId: string): Promise<PartnerReservationView> {
  const doc = await ownReservation(partner, rawId);
  const status = statusOf(doc);
  return {
    status,
    expiresAt: doc.expiresAt.toISOString(),
    ...(status === "paid" && doc.code ? { code: doc.code } : {}),
  };
}

// ---- Wyszukiwanie dla asystenta AI (karta C) ---------------------------------------------------

const fold = (text: string) =>
  text
    .toLowerCase()
    .normalize("NFD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/ł/g, "l");

const startsAtLocal = (iso: string) => `${formatDay(iso)}, ${formatTime(iso)}`;

export type EventSummary = {
  eventId: string;
  title: string;
  film: string;
  genre: string;
  startsAt: string;
  startsAtLocal: string;
  hall: string;
  durationMin: number;
  ageRating: string;
  language: string;
  price: number;
  priceText: string;
  freeSeats: number;
  soldOut: boolean;
};

export async function searchEvents(filters: {
  query?: string;
  date?: string;
  onlyAvailable?: boolean;
}): Promise<EventSummary[]> {
  const [events, taken] = await Promise.all([listEvents(), takenCounts()]);
  const now = Date.now();
  const words = filters.query ? fold(filters.query).split(/\s+/).filter(Boolean) : [];
  return events
    .filter((e) => new Date(e.startsAt).getTime() > now)
    .filter((e) => !filters.date || dayKey(e.startsAt) === filters.date)
    .filter((e) => {
      if (!words.length) return true;
      const haystack = fold(`${e.title} ${e.film} ${e.genre} ${e.language}`);
      return words.every((w) => haystack.includes(w));
    })
    .map((e) => {
      const free = Math.max(0, totalSeats(e.layout) - (taken[e.id] ?? 0));
      return {
        eventId: e.id,
        title: e.title,
        film: e.film,
        genre: e.genre,
        startsAt: e.startsAt,
        startsAtLocal: startsAtLocal(e.startsAt),
        hall: e.hall,
        durationMin: e.durationMin,
        ageRating: e.ageRating,
        language: e.language,
        price: e.price,
        priceText: formatPrice(e.price),
        freeSeats: free,
        soldOut: free === 0,
      };
    })
    .filter((e) => !filters.onlyAvailable || e.freeSeats > 0);
}

export type SeatMap = {
  eventId: string;
  title: string;
  startsAt: string;
  startsAtLocal: string;
  hall: string;
  rows: string[];
  seatsPerRow: number;
  price: number;
  priceText: string;
  soldOut: boolean;
  freeSeats: string[];
  takenSeats: string[];
};

export async function seatMap(eventId: string): Promise<SeatMap> {
  const { event, takenSeats, soldOut } = await partnerEventDetails(eventId);
  const taken = new Set(takenSeats);
  const rows = rowsOf(event.layout);
  const free = rows.flatMap((row) =>
    Array.from({ length: event.layout.seatsPerRow }, (_, i) => `${row}${i + 1}`).filter((id) => !taken.has(id)),
  );
  return {
    eventId: event.id,
    title: event.title,
    startsAt: event.startsAt,
    startsAtLocal: startsAtLocal(event.startsAt),
    hall: event.hall,
    rows,
    seatsPerRow: event.layout.seatsPerRow,
    price: event.price,
    priceText: formatPrice(event.price),
    soldOut,
    freeSeats: free,
    takenSeats,
  };
}
