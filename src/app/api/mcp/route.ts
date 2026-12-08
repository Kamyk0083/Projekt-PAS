import { partnerErrorResponse } from "@/server/http";
import { toAppError } from "@/server/errors";
import { pools } from "@/server/bulkhead";
import { authenticatePartner, takePartnerRequest } from "@/server/partner/auth";
import { buildPartnerMcpHandler } from "@/server/partner/mcp";

// Etap V, karta C. Serwer MCP (Streamable HTTP) pod /api/mcp.
// Klucz partnera w nagłówku `Authorization: Bearer <klucz>`, ten sam limit 60 żądań na minutę
// co API (jedno wiadro na klucz). Rezerwacje z MCP należą do partnera tego klucza, więc
// partner dostaje o nich zdarzenia (np. ticket.purchased, gdy użytkownik zapłaci).

// Serwer jest bezstanowy: handler na partnera budujemy raz i trzymamy w pamięci instancji.
type McpHandler = (req: Request) => Promise<Response>;
const g = globalThis as typeof globalThis & { __kinoMcp?: Map<string, McpHandler> };
const handlers: Map<string, McpHandler> = (g.__kinoMcp ??= new Map<string, McpHandler>());

function handlerFor(partnerId: string): McpHandler {
  let handler = handlers.get(partnerId);
  if (!handler) {
    handler = buildPartnerMcpHandler(partnerId);
    handlers.set(partnerId, handler);
  }
  return handler;
}

async function handle(req: Request): Promise<Response> {
  let rateHeaders: Record<string, string> = {};
  try {
    const partner = authenticatePartner(req);
    const rate = await takePartnerRequest(partner.id);
    rateHeaders = { "X-RateLimit-Limit": String(rate.limit), "X-RateLimit-Remaining": String(rate.remaining) };
    const res = await pools.write.run(() => handlerFor(partner.id)(req));
    const headers = new Headers(res.headers);
    for (const [k, v] of Object.entries(rateHeaders)) headers.set(k, v);
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  } catch (err) {
    return partnerErrorResponse(toAppError(err), rateHeaders);
  }
}

export { handle as GET, handle as POST, handle as DELETE };
