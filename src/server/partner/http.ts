import { AppError } from "../errors";
import { errorHeaders, json, route } from "../http";
import { authenticate, type Partner } from "./auth";
import { kickWorker } from "../worker";
import { takePartnerToken } from "./rateLimit";

// Konwencja API partnera (etap V): 2xx sukces, 4xx odmowa z ciałem { error: { code, message } },
// 5xx błąd serwera. Publiczne API z etapów I–IV zostaje przy swoim formacie.

export const partnerErrorBody = (err: AppError) => ({ error: { code: err.code, message: err.message } });

export function partnerErrorResponse(err: AppError): Response {
  return json(partnerErrorBody(err), { status: err.status, headers: errorHeaders(err) });
}

/** Kopia odpowiedzi z dopisanymi nagłówkami (odpowiedzi z bibliotek mogą mieć niezmienne nagłówki). */
export function withHeaders(res: Response, headers: Record<string, string>): Response {
  const copy = new Response(res.body, res);
  for (const [k, v] of Object.entries(headers)) copy.headers.set(k, v);
  return copy;
}

/**
 * Wspólna bramka REST i MCP: klucz (401), limit 60/min na klucz (429), a po odpowiedzi
 * szturchnięcie karty B, żeby zdarzenia dla partnerów nie czekały na workera.
 */
export async function partnerGate(req: Request, handler: (partner: Partner) => Promise<Response>): Promise<Response> {
  const partner = authenticate(req);
  const { limit, remaining } = await takePartnerToken(partner.id);
  const res = await handler(partner);
  // Najwyżej raz na 5 s w instancji: zdarzenia (sprzedaż, wygaśnięcie) i ich wysyłka.
  kickWorker(5_000);
  return withHeaders(res, { "X-RateLimit-Limit": String(limit), "X-RateLimit-Remaining": String(remaining) });
}

type PartnerHandler<C> = (req: Request, ctx: C, partner: Partner) => Promise<Response>;

export function partnerRoute<C>(opts: { pool: "read" | "write" }, handler: PartnerHandler<C>) {
  return route<C>({ pool: opts.pool, errorFormat: partnerErrorResponse }, (req, ctx) =>
    partnerGate(req, (partner) => handler(req, ctx, partner)),
  );
}

const MAX_BODY_BYTES = 16 * 1024;

/** Ciało JSON z limitem 16 KB. Puste ciało to `undefined` (confirm nie wymaga ciała). */
export async function readPartnerJson(req: Request): Promise<unknown> {
  const tooLarge = () => new AppError(413, "PAYLOAD_TOO_LARGE", "Ciało żądania może mieć najwyżej 16 KB.");
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) throw tooLarge();
  const raw = await req.text();
  if (Buffer.byteLength(raw, "utf8") > MAX_BODY_BYTES) throw tooLarge();
  if (!raw.trim()) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    throw new AppError(400, "VALIDATION", "Treść żądania musi być poprawnym JSON-em.");
  }
}
