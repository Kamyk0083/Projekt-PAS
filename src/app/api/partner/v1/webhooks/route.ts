import { json, partnerRoute, readJson, partnerMethodNotAllowed } from "@/server/http";
import { badRequest } from "@/server/errors";
import { registerWebhook } from "@/server/partner/webhooks";

// Etap V, karta B. POST /api/partner/v1/webhooks { url } -> 201 { webhookId, secret }
// Sekretem partner sprawdza podpis X-Signature. Ten sam adres drugi raz: 200 i ten sam wpis.
export const POST = partnerRoute({ pool: "write" }, async (req, _ctx, partner) => {
  const body = await readJson(req);
  if (typeof body !== "object" || body === null) throw badRequest("Treść żądania musi być obiektem JSON { url }.");
  const { webhookId, secret, url, created } = await registerWebhook(partner.id, (body as { url?: unknown }).url);
  return json({ webhookId, secret, url }, { status: created ? 201 : 200 });
});

export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("POST");
