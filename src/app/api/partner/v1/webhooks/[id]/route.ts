import { json, partnerRoute, partnerMethodNotAllowed } from "@/server/http";
import { disableWebhook } from "@/server/partner/webhooks";

type Ctx = { params: Promise<{ id: string }> };

// Etap V, karta B. DELETE /api/partner/v1/webhooks/:id -> 200 { webhookId, active: false }
// Wyłącza wysyłanie na ten adres (zdarzenia w drodze też już tam nie pójdą). Cudzy: 404.
export const DELETE = partnerRoute<Ctx>({ pool: "write" }, async (_req, { params }, partner) => {
  const { id } = await params;
  return json(await disableWebhook(partner.id, id));
});

export const { GET, POST, PUT, PATCH } = partnerMethodNotAllowed("DELETE");
