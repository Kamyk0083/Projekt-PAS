import { createHash, timingSafeEqual } from "node:crypto";
import { collections, isDuplicateKey } from "../db";
import { config } from "../config";
import { AppError } from "../errors";

// Etap V, karta A: klucze partnerów i limit żądań.
// Klucz przychodzi w nagłówku `Authorization: Bearer <klucz>`, tak samo w API i w MCP.

export type Partner = { id: string };

// Klucze lokalne, gdy PARTNER_KEYS nie jest ustawione i nie jesteśmy na Vercelu.
// Na produkcji ich nie ma: brak PARTNER_KEYS znaczy, że żaden klucz nie przejdzie.
const LOCAL_KEYS = "partner-a=kp_test_partner_a_local,partner-b=kp_test_partner_b_local";

type KeyEntry = { partnerId: string; digest: Buffer };

const digest = (key: string) => createHash("sha256").update(key, "utf8").digest();

let cache: { raw: string; entries: KeyEntry[] } | undefined;

function keyEntries(): KeyEntry[] {
  let raw = config.partners.keys;
  if (!raw && !process.env.VERCEL) raw = LOCAL_KEYS;
  if (cache?.raw === raw) return cache.entries;
  const entries = raw
    .split(",")
    .map((pair) => pair.trim())
    .filter(Boolean)
    .map((pair) => {
      const at = pair.indexOf("=");
      return { partnerId: pair.slice(0, at).trim(), key: pair.slice(at + 1).trim() };
    })
    .filter((e) => e.partnerId && e.key.length >= 16)
    .map((e) => ({ partnerId: e.partnerId, digest: digest(e.key) }));
  cache = { raw, entries };
  return entries;
}

export const unauthorized = (message = "Brak klucza API albo klucz jest niepoprawny.") =>
  new AppError(401, "UNAUTHORIZED", message);

/** Odczyt klucza z nagłówka i dopasowanie partnera. Porównanie skrótów w stałym czasie. */
export function authenticatePartner(req: Request): Partner {
  const header = req.headers.get("authorization") ?? "";
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  if (!match) throw unauthorized("Brak nagłówka Authorization: Bearer <klucz>.");
  const presented = digest(match[1]);
  let found: string | undefined;
  for (const entry of keyEntries()) {
    // Bez wczesnego wyjścia: czas nie zdradza, który klucz był "prawie" dobry.
    if (timingSafeEqual(entry.digest, presented)) found ??= entry.partnerId;
  }
  if (!found) throw unauthorized();
  return { id: found };
}

/**
 * Limit żądań na klucz: najwyżej `perMinute` żądań w każdej przesuwanej minucie.
 * Przesuwane okno (a nie token bucket ani okno "od pełnej minuty"), żeby 61. żądanie
 * w ciągu dowolnych 60 sekund zawsze dostało 429. Jedna atomowa operacja na dokumencie.
 */
export async function takePartnerRequest(partnerId: string): Promise<{ limit: number; remaining: number; resetSec: number }> {
  const limit = config.partners.perMinute;
  const { partnerRate } = await collections();
  const now = new Date();
  const cutoff = new Date(now.getTime() - 60_000);

  const run = () =>
    partnerRate.findOneAndUpdate(
      { _id: partnerId },
      [
        {
          $set: {
            hits: { $filter: { input: { $ifNull: ["$hits", []] }, cond: { $gt: ["$$this", cutoff] } } },
          },
        },
        { $set: { allowed: { $lt: [{ $size: "$hits" }, limit] } } },
        {
          $set: {
            hits: { $cond: ["$allowed", { $concatArrays: ["$hits", [now]] }, "$hits"] },
            expireAt: new Date(now.getTime() + 120_000),
          },
        },
      ],
      { upsert: true, returnDocument: "after", maxTimeMS: config.dbOpTimeoutMs },
    );

  let doc;
  try {
    doc = await run();
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    doc = await run(); // dwa pierwsze żądania naraz: drugie ponawiamy
  }

  const state = doc as unknown as { hits: Date[]; allowed: boolean } | null;
  const hits = state?.hits ?? [];
  const oldest = hits[0] ? new Date(hits[0]).getTime() : now.getTime();
  const resetSec = Math.max(1, Math.ceil((oldest + 60_000 - now.getTime()) / 1000));
  if (state && state.allowed === false) {
    throw new AppError(429, "RATE_LIMITED", `Limit ${limit} żądań na minutę dla tego klucza. Spróbuj za ${resetSec} s.`, {
      retryable: true,
      retryAfterSec: resetSec,
    });
  }
  return { limit, remaining: Math.max(0, limit - hits.length), resetSec };
}
