import { json, partnerRoute, readJson } from "@/server/http";
import { parseIdempotencyKey, parseReservationInput, reserve } from "@/server/reservations";
import { advanceWaitlist, logAdvanceError } from "@/server/waitlist";
import { kickWorker } from "@/server/worker";

// Etap V, karta A. POST /api/partner/v1/reservations { eventId, seatId, customerName, email }
// -> 201 { reservationId, expiresAt, amount }. Ta sama rezerwacja z etapu I, z właścicielem.
// Idempotency-Key jak w API Stripe'a: ponowienie z tym samym kluczem i tą samą treścią oddaje
// tę samą odpowiedź (201, nagłówek Idempotent-Replayed: true); inna treść: 422 IDEMPOTENCY_MISMATCH.
export const POST = partnerRoute({ pool: "write" }, async (req, _ctx, partner) => {
  const input = parseReservationInput(await readJson(req));
  const key = parseIdempotencyKey(req.headers.get("idempotency-key"));
  const advanced = await advanceWaitlist(input.eventId).catch((err) => (logAdvanceError(err), null));
  if (advanced?.offered) kickWorker();
  const { reservationId, expiresAt, amount, replayed } = await reserve(input, key, {
    partnerId: partner.id,
    channel: "api",
  });
  return json(
    { reservationId, expiresAt, amount },
    {
      status: replayed && !key ? 200 : 201,
      headers: replayed ? { "Idempotent-Replayed": "true" } : {},
    },
  );
});
