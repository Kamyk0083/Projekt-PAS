import { collections, getDb, type ReservationDoc } from "../db";
import { config } from "../config";
import { AppError, notFound } from "../errors";
import { isPaid, parseReservationId, seatKey, ticketCode } from "../reservations";
import { enqueuePartnerEvent } from "./events";

// Etap V, karta A: rezerwacje partnera. Karty A (API) i C (MCP) korzystają z tej samej logiki:
// rezerwacja to `reserve()` z etapu I z właścicielem (`partnerId`), a stan i sprzedaż są tutaj.

export type PartnerReservationStatus = "held" | "paid" | "expired";

/** Rezerwacja tego partnera. Cudza wygląda dokładnie jak nieistniejąca (404). */
export async function ownedReservation(partnerId: string, rawId: string): Promise<ReservationDoc> {
  const reservationId = parseReservationId(rawId);
  const { reservations } = await collections();
  const doc = await reservations.findOne({ _id: reservationId, partnerId }, { maxTimeMS: config.dbOpTimeoutMs });
  if (!doc) throw notFound("rezerwacja");
  return doc;
}

export function statusOf(doc: ReservationDoc, now = new Date()): PartnerReservationStatus {
  if (isPaid(doc)) return "paid";
  return doc.status === "held" && doc.expiresAt > now ? "held" : "expired";
}

export const paymentUrlFor = (reservationId: string) => `${config.appUrl}/rezerwacja/${reservationId}`;

/** GET /api/partner/v1/reservations/:id: `{ status, expiresAt, code? }` jak w etapie II, plus kontekst. */
export async function partnerReservationView(partnerId: string, rawId: string) {
  const doc = await ownedReservation(partnerId, rawId);
  const status = statusOf(doc);
  return {
    reservationId: doc._id,
    status,
    expiresAt: doc.expiresAt.toISOString(),
    ...(status === "paid" && doc.code ? { code: doc.code } : {}),
    eventId: doc.eventId,
    seatId: doc.seatId,
    amount: doc.amount,
    currency: doc.currency,
    channel: doc.partnerChannel ?? "api",
    ...(status === "paid" ? { soldBy: doc.soldBy ?? "customer" } : {}),
  };
}

/**
 * POST /api/partner/v1/reservations/:id/confirm: sprzedaż przez partnera, bez płatności u nas
 * (rozliczenie raz w miesiącu). Jak zakup z etapu I: warunkowy zapis "held i niewygasła -> paid",
 * fotel "sold" i zdarzenie ticket.purchased w jednej transakcji. Ponowienie oddaje ten sam kod.
 */
export async function confirmPartnerSale(partnerId: string, rawId: string): Promise<{ code: string; replayed: boolean }> {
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
        // Rezerwacja z rozpoczętą płatnością Stripe'a też może być sprzedana przez partnera;
        // gdyby klient mimo to zapłacił, webhook rozpozna drugą płatność i odda pieniądze.
        { _id: reservationId, partnerId, status: "held", expiresAt: { $gt: now } },
        { $set: { status: "paid", soldBy: "partner", purchasedAt: now, code } },
        { returnDocument: "after", session },
      );

      if (!updated) {
        const existing = await reservations.findOne({ _id: reservationId, partnerId }, { session });
        if (!existing) throw notFound("rezerwacja");
        if (isPaid(existing) && existing.code) {
          if (existing.soldBy === "partner") {
            result = { code: existing.code, replayed: true };
            return;
          }
          throw new AppError(409, "ALREADY_PAID", "Klient już zapłacił za ten bilet: nie ma czego potwierdzać.");
        }
        throw new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");
      }

      const seat = await seats.updateOne(
        { _id: seatKey(updated.eventId, updated.seatId), reservationId, status: "held" },
        { $set: { status: "sold", expiresAt: null, updatedAt: now } },
        { session },
      );
      // Fotel przejęty po wygaśnięciu (wyścig na granicy czasu): transakcja się wycofa.
      if (seat.matchedCount !== 1) {
        throw new AppError(410, "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli.");
      }

      await enqueuePartnerEvent("ticket.purchased", updated, now, session, code);
      result = { code, replayed: false };
    });
    return result!;
  } finally {
    await session.endSession();
  }
}
