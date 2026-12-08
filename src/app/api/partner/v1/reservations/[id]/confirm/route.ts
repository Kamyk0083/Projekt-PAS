import { json, partnerRoute, partnerMethodNotAllowed } from "@/server/http";
import { confirmPartnerSale } from "@/server/partner/reservations";
import { kickWorker } from "@/server/worker";

type Ctx = { params: Promise<{ id: string }> };

// Etap V, karta A. POST /api/partner/v1/reservations/:id/confirm -> 200 { code }
// Sprzedaż przez partnera bez płatności (rozliczenie miesięczne). Ponowienie: ten sam kod.
// Odmowy: 404 (brak albo cudza), 410 RESERVATION_EXPIRED, 409 ALREADY_PAID (klient zapłacił sam).
export const POST = partnerRoute<Ctx>({ pool: "write" }, async (_req, { params }, partner) => {
  const { id } = await params;
  const { code, replayed } = await confirmPartnerSale(partner.id, id);
  if (!replayed) kickWorker(); // zdarzenie ticket.purchased wychodzi zaraz po odpowiedzi
  return json({ code }, { headers: replayed ? { "Idempotent-Replayed": "true" } : {} });
});

export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("POST");
