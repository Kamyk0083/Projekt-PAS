import { json, partnerRoute, partnerMethodNotAllowed } from "@/server/http";
import { eventDetails } from "@/server/events";
import { advanceWaitlist, logAdvanceError } from "@/server/waitlist";
import { kickWorker } from "@/server/worker";

type Ctx = { params: Promise<{ id: string }> };

// Etap V, karta A. GET /api/partner/v1/events/:id: to samo co publiczne GET /api/events/:id
// ({ event, takenSeats, soldOut }). Kolejka seansu dogania stan tak samo jak w sklepie, więc
// partner nie widzi jako wolnego fotela, który należy się osobie z listy oczekujących.
export const GET = partnerRoute<Ctx>({ pool: "read" }, async (_req, { params }) => {
  const id = decodeURIComponent((await params).id);
  const advanced = await advanceWaitlist(id).catch((err) => (logAdvanceError(err), null));
  kickWorker(advanced?.offered ? 0 : 15_000);
  return json(await eventDetails(id));
});

export const { POST, PUT, PATCH, DELETE } = partnerMethodNotAllowed("GET");
