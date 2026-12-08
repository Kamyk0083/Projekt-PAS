import { notFound } from "@/server/errors";
import { partnerRoute } from "@/server/http";

// Etap V: nieznany adres pod /api/partner/v1 to też odmowa w konwencji partnerów:
// najpierw klucz (401), potem 404 NOT_FOUND w postaci { error: { code, message } }.
const unknown = partnerRoute({ pool: "read" }, async () => {
  throw notFound("endpoint (sprawdź adres w dokumentacji /docs)");
});

export { unknown as GET, unknown as POST, unknown as PUT, unknown as PATCH, unknown as DELETE };
