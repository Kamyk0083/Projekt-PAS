import { json, partnerMethodNotAllowed, partnerRoute, readJson } from "@/server/http";
import { parseReservationInput, reserve } from "@/server/reservations";
import { parsePartnerIdempotencyKey, withIdempotency } from "@/server/partner/idempotency";
import { advanceWaitlist, logAdvanceError } from "@/server/waitlist";
import { kickWorker } from "@/server/worker";
import { ensureTimer } from "@/server/timer";

// Etap V, karta A. POST /api/partner/v1/reservations { eventId, seatId, customerName, email }
// -> 201 { reservationId, expiresAt, amount }. Ta sama rezerwacja z etapu I, z właścicielem.
// Opcjonalny Idempotency-Key działa jak w API Stripe'a (src/server/partner/idempotency.ts):
// ponowienie dostaje zapisany wynik pierwszego żądania (także odmowę 4xx) z Idempotent-Replayed: true.
export const POST = partnerRoute({ pool: "write" }, async (req, _ctx, partner) => {
  const input = parseReservationInput(await readJson(req));
  const key = parsePartnerIdempotencyKey(req.headers.get("idempotency-key"));

  const execute = async () => {
    const advanced = await advanceWaitlist(input.eventId).catch((err) => (logAdvanceError(err), null));
    if (advanced?.offered) kickWorker();
    const { reservationId, expiresAt, amount } = await reserve(input, undefined, { partnerId: partner.id, channel: "api" });
    ensureTimer();
    return { status: 201, body: { reservationId, expiresAt, amount } };
  };

  if (!key) {
    const { status, body } = await execute();
    return json(body, { status });
  }
  const { status, body, replayed } = await withIdempotency(partner.id, key, "POST /reservations", input, execute);
  return json(body, { status, headers: { "Idempotency-Key": key, ...(replayed ? { "Idempotent-Replayed": "true" } : {}) } });
});

export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("POST");
