import { pools } from "./bulkhead";
import { AppError, toAppError } from "./errors";
import { clientKeyFrom, takeToken } from "./rateLimit";
import { config } from "./config";
import { authenticatePartner, takePartnerRequest, type Partner } from "./partner/auth";
import type { ApiErrorBody } from "@/lib/types";

// Load shedding (E05): globalny limit żądań w locie. Powyżej progu od razu 503,
// żeby reszta była obsłużona w normalnym czasie.
const MAX_IN_FLIGHT = 400;
const g = globalThis as typeof globalThis & { __kinoInFlight?: { n: number } };
const inFlight = g.__kinoInFlight ?? (g.__kinoInFlight = { n: 0 });

export function inFlightCount() {
  return inFlight.n;
}

type RouteOptions = { pool: "read" | "write"; rateLimitScope?: string };
type Handler<C> = (req: Request, ctx: C) => Promise<Response>;

export function route<C>(opts: RouteOptions, handler: Handler<C>): Handler<C> {
  return async (req, ctx) => {
    if (inFlight.n >= MAX_IN_FLIGHT) {
      return errorResponse(
        new AppError(503, "OVERLOADED", "Serwer jest przeciążony. Spróbuj za chwilę.", {
          retryable: true,
          retryAfterSec: 2,
        }),
      );
    }
    inFlight.n++;
    try {
      if (opts.rateLimitScope) await takeToken(clientKeyFrom(req), opts.rateLimitScope);
      return await pools[opts.pool].run(() => handler(req, ctx));
    } catch (err) {
      return errorResponse(toAppError(err));
    } finally {
      inFlight.n--;
    }
  };
}

export function json(body: unknown, init: ResponseInit = {}): Response {
  const headers = new Headers(init.headers);
  headers.set("Cache-Control", "no-store");
  return Response.json(body, { ...init, headers });
}

export function errorResponse(err: AppError): Response {
  const body: ApiErrorBody = { error: err.message, errorCode: err.code, retryable: err.opts.retryable ?? false };
  const headers: Record<string, string> = {};
  if (err.opts.retryAfterSec) headers["Retry-After"] = String(err.opts.retryAfterSec);
  return json(body, { status: err.status, headers });
}

export async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    throw new AppError(400, "VALIDATION", "Treść żądania musi być poprawnym JSON-em.");
  }
}

// ---- Etap V: API partnerów -------------------------------------------------------

/** Odmowa w konwencji partnerów: `{ error: { code, message } }`. */
export function partnerErrorResponse(err: AppError, extraHeaders: Record<string, string> = {}): Response {
  const headers: Record<string, string> = { ...extraHeaders };
  if (err.opts.retryAfterSec) headers["Retry-After"] = String(err.opts.retryAfterSec);
  if (err.status === 401) headers["WWW-Authenticate"] = 'Bearer realm="kino-pasaz-partner"';
  return json({ error: { code: err.code, message: err.message } }, { status: err.status, headers });
}

type PartnerHandler<C> = (req: Request, ctx: C, partner: Partner) => Promise<Response>;

/**
 * Endpoint partnera: klucz z nagłówka, limit 60 żądań na minutę na klucz, te same pule
 * i load shedding co publiczne API, błędy w kształcie `{ error: { code, message } }`.
 */
export function partnerRoute<C>(opts: { pool: "read" | "write" }, handler: PartnerHandler<C>): Handler<C> {
  return async (req, ctx) => {
    if (inFlight.n >= MAX_IN_FLIGHT) {
      return partnerErrorResponse(
        new AppError(503, "OVERLOADED", "Serwer jest przeciążony. Spróbuj za chwilę.", { retryable: true, retryAfterSec: 2 }),
      );
    }
    inFlight.n++;
    let rateHeaders: Record<string, string> = {};
    try {
      const partner = authenticatePartner(req);
      try {
        const rate = await takePartnerRequest(partner.id);
        rateHeaders = {
          "X-RateLimit-Limit": String(rate.limit),
          "X-RateLimit-Remaining": String(rate.remaining),
          "X-RateLimit-Reset": String(rate.resetSec),
        };
      } catch (err) {
        const limit = String(config.partners.perMinute);
        rateHeaders = { "X-RateLimit-Limit": limit, "X-RateLimit-Remaining": "0" };
        throw err;
      }
      const res = await pools[opts.pool].run(() => handler(req, ctx, partner));
      for (const [k, v] of Object.entries(rateHeaders)) res.headers.set(k, v);
      return res;
    } catch (err) {
      return partnerErrorResponse(toAppError(err), rateHeaders);
    } finally {
      inFlight.n--;
    }
  };
}

const ALL_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;
type Method = (typeof ALL_METHODS)[number];

/**
 * Metody, których endpoint partnera nie obsługuje: 405 w konwencji `{ error: { code, message } }`
 * z nagłówkiem Allow (zamiast pustej odpowiedzi Next.js). Użycie:
 * `export const { GET, PUT, PATCH, DELETE } = partnerMethodNotAllowed("POST");`
 */
export function partnerMethodNotAllowed(...allowed: Method[]): Record<Method, (req: Request) => Promise<Response>> {
  const handler = async () =>
    partnerErrorResponse(
      new AppError(405, "METHOD_NOT_ALLOWED", `Ten endpoint obsługuje tylko: ${allowed.join(", ")}.`),
      { Allow: allowed.join(", ") },
    );
  return Object.fromEntries(ALL_METHODS.map((m) => [m, handler])) as unknown as Record<Method, (req: Request) => Promise<Response>>;
}
