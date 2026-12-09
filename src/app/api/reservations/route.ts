import { route, json, readJson } from "@/server/http";
import { parseIdempotencyKey, parseReservationInput, reserve } from "@/server/reservations";
import { advanceWaitlist, logAdvanceError } from "@/server/waitlist";
import { kickWorker } from "@/server/worker";
import { ensureTimer } from "@/server/timer";

// B. POST /api/reservations { eventId, seatId, customerName, email } -> { reservationId, expiresAt, amount }
// Opcjonalny nagłówek Idempotency-Key: ponowienie zwraca tę samą rezerwację (200 zamiast 201).
export const POST = route({ pool: "write", rateLimitScope: "reserve" }, async (req) => {
  const input = parseReservationInput(await readJson(req));
  const key = parseIdempotencyKey(req.headers.get("idempotency-key"));
  // Etap IV: zwolniony fotel należy się najpierw osobom z listy oczekujących. Kolejka dogania
  // stan przed rezerwacją, więc przypadkowy klient nie "przeskoczy" kogoś, kto czeka.
  const advanced = await advanceWaitlist(input.eventId).catch((err) => (logAdvanceError(err), null));
  if (advanced?.offered) kickWorker();
  ensureTimer();
  const { reservationId, expiresAt, amount, replayed } = await reserve(input, key);
  return json(
    { reservationId, expiresAt, amount },
    { status: replayed ? 200 : 201, headers: replayed ? { "Idempotent-Replayed": "true" } : {} },
  );
});
