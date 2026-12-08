import { randomBytes } from "node:crypto";
import type { ClientSession } from "mongodb";
import {
  collections,
  getDb,
  isDuplicateKey,
  type JobDoc,
  type PartnerEventDoc,
  type PartnerEventType,
  type ReservationDoc,
} from "../db";
import { deliverToWebhook, WebhookDeliveryError } from "./webhooks";

// Etap V, kontrakt wewnętrzny: skąd karta B wie o sprzedaży i wygaśnięciu.
//
// - ticket.purchased: każde miejsce, które zmienia rezerwację partnera na opłaconą
//   (webhook Stripe'a, potwierdzenie przez partnera, stary zakup z etapu I), woła
//   `enqueuePartnerEvent` w TEJ SAMEJ transakcji. Bilet bez zdarzenia nie powstanie.
// - reservation.expired: wygaśnięcie dzieje się "po cichu" (mija expiresAt, nikt nic nie
//   zapisuje), więc łapie je skaner `emitPartnerExpirations`: worker, żądania partnera
//   i odpytywanie mapy sali. Znacznik `partnerExpiredAt` gwarantuje jedno zdarzenie.
// - doręczenie: zadanie `partner-event:<typ>:<reservationId>` w kolejce `jobs`
//   (co najmniej raz, ponowienia z backoffem, DLQ). Partner deduplikuje po `id` zdarzenia.

const eventId = () => `evt_${randomBytes(12).toString("hex")}`;

export const partnerEventJob = (type: PartnerEventType, reservationId: string, partnerEventId: string, now: Date): JobDoc => ({
  _id: `partner-event:${type}:${reservationId}`,
  topic: "partner-event",
  payload: { reservationId, partnerEventId },
  status: "pending",
  deliveryCount: 0,
  visibleAt: now,
  createdAt: now,
  updatedAt: now,
});

function eventData(type: PartnerEventType, doc: ReservationDoc, code?: string) {
  const base = {
    reservationId: doc._id,
    eventId: doc.eventId,
    seatId: doc.seatId,
    amount: doc.amount,
    currency: doc.currency,
    channel: doc.partnerChannel ?? "api",
  };
  if (type === "ticket.purchased") {
    return {
      ...base,
      status: "paid",
      code,
      // "partner": potwierdzone przez partnera (rozliczenie miesięczne), "customer": klient zapłacił u nas.
      soldBy: doc.soldBy ?? "customer",
    };
  }
  return { ...base, status: "expired", expiresAt: doc.expiresAt.toISOString() };
}

/**
 * Zdarzenie dla partnera i zadanie jego doręczenia, w transakcji wołającego.
 * Rezerwacja bez partnera: nic nie robi. Drugie wywołanie dla tej samej pary
 * (rezerwacja, typ) odbija się od unikalnego klucza i nic nie dubluje.
 */
export async function enqueuePartnerEvent(
  type: PartnerEventType,
  doc: ReservationDoc,
  now: Date,
  session: ClientSession,
  code?: string,
): Promise<void> {
  if (!doc.partnerId) return;
  const { partnerEvents, jobs } = await collections();
  const id = eventId();
  const body = JSON.stringify({ id, type, createdAt: now.toISOString(), data: eventData(type, doc, code) });
  const event: PartnerEventDoc = {
    _id: id,
    partnerId: doc.partnerId,
    type,
    reservationId: doc._id,
    createdAt: now,
    body,
    deliveredTo: [],
  };
  await partnerEvents.insertOne(event, { session });
  await jobs.insertOne(partnerEventJob(type, doc._id, id, now), { session });
}

/**
 * Skaner wygaśnięć: rezerwacje partnerów, które przepadły bez sprzedaży, dostają zdarzenie
 * reservation.expired. Warunkowe ustawienie `partnerExpiredAt` i wstawienie zdarzenia idą
 * w jednej transakcji, więc równoległe przebiegi (worker, żądania) nie zdublują zdarzenia.
 */
export async function emitPartnerExpirations(now = new Date(), limit = 50, partnerId?: string): Promise<number> {
  const { client } = await getDb();
  const { reservations } = await collections();
  const expiredFilter = {
    partnerId: partnerId ?? { $type: "string" as const },
    partnerExpiredAt: { $exists: false },
    $or: [{ status: "held" as const, expiresAt: { $lte: now } }, { status: "expired" as const }],
  };
  const candidates = await reservations.find(expiredFilter, { limit, projection: { _id: 1 } }).toArray();
  let emitted = 0;
  for (const { _id } of candidates) {
    const session = client.startSession();
    try {
      await session.withTransaction(async () => {
        const doc = await reservations.findOneAndUpdate(
          { _id, ...expiredFilter },
          { $set: { partnerExpiredAt: now } },
          { returnDocument: "after", session },
        );
        if (!doc) return; // w międzyczasie opłacona albo obsłużona przez inny przebieg
        await enqueuePartnerEvent("reservation.expired", doc, now, session);
        emitted++;
      });
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    } finally {
      await session.endSession();
    }
  }
  return emitted;
}

/**
 * Obsługa zadania: zdarzenie idzie na każdy aktywny adres partnera, który go jeszcze nie
 * potwierdził. Udane doręczenia zapisujemy od razu, więc ponowienie zadania wyśle zdarzenie
 * tylko tam, gdzie się nie udało. Jakakolwiek porażka: zadanie wraca do kolejki (backoff).
 */
export async function deliverPartnerEvent(job: JobDoc): Promise<"delivered" | "no-webhooks"> {
  const { partnerEvents, partnerWebhooks } = await collections();
  const event = job.payload.partnerEventId ? await partnerEvents.findOne({ _id: job.payload.partnerEventId }) : null;
  if (!event) throw new MissingPartnerEvent(`Brak zdarzenia dla ${job._id}`);

  const hooks = await partnerWebhooks
    .find({ partnerId: event.partnerId, active: true, _id: { $nin: event.deliveredTo } })
    .toArray();
  if (!hooks.length) return event.deliveredTo.length ? "delivered" : "no-webhooks";

  const failures: string[] = [];
  await Promise.all(
    hooks.map(async (hook) => {
      try {
        await deliverToWebhook(hook, event._id, event.type, event.body);
        await partnerEvents.updateOne({ _id: event._id }, { $addToSet: { deliveredTo: hook._id } });
        await partnerWebhooks.updateOne({ _id: hook._id }, { $set: { lastDeliveryAt: new Date() }, $unset: { lastError: "" } });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        failures.push(message);
        await partnerWebhooks.updateOne({ _id: hook._id }, { $set: { lastError: message.slice(0, 300) } });
      }
    }),
  );
  if (failures.length) throw new WebhookDeliveryError(failures.join("; "));
  return "delivered";
}

export class MissingPartnerEvent extends Error {}
