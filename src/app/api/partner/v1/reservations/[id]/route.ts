import { json, partnerRoute, partnerMethodNotAllowed } from "@/server/http";
import { partnerReservationView } from "@/server/partner/reservations";
import { kickWorker } from "@/server/worker";

type Ctx = { params: Promise<{ id: string }> };

// Etap V, karta A. GET /api/partner/v1/reservations/:id -> { status, expiresAt, code? }
// (status: held, paid, expired jak w etapie II). Cudza rezerwacja: 404.
export const GET = partnerRoute<Ctx>({ pool: "read" }, async (_req, { params }, partner) => {
  const { id } = await params;
  const view = await partnerReservationView(partner.id, id);
  // Odpytywanie stanu to też "zegar" dla zdarzeń reservation.expired (jak kolejka w etapie IV).
  kickWorker(10_000);
  return json(view);
});

export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("GET");
