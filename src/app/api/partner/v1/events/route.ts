import { json, partnerRoute, partnerMethodNotAllowed } from "@/server/http";
import { listEvents } from "@/server/events";

// Etap V, karta A. GET /api/partner/v1/events: to samo co publiczne GET /api/events.
export const GET = partnerRoute({ pool: "read" }, async () => json(await listEvents()));

export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("GET");
