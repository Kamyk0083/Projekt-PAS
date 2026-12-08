import { collections, isDuplicateKey } from "../db";
import { config } from "../config";
import { AppError } from "../errors";

// Limit 60 żądań na minutę na klucz (E05), wspólny dla API i MCP oraz dla wszystkich instancji.
// Okno przesuwne: w dokumencie klucza trzymamy chwile żądań z ostatnich 60 sekund, więc
// w dowolnych 60 sekundach przejdzie najwyżej 60 żądań (token bucket przepuściłby ich więcej).
// Odfiltrowanie starych wpisów, policzenie i dopisanie nowego to jedna atomowa operacja.

const WINDOW_MS = 60_000;

export type PartnerLimit = { limit: number; remaining: number };

export async function takePartnerToken(partnerId: string): Promise<PartnerLimit> {
  const limit = config.partner.ratePerMinute;
  if (limit <= 0) return { limit, remaining: 0 };
  const { rateBuckets } = await collections();
  const now = new Date();
  const windowStart = new Date(now.getTime() - WINDOW_MS);

  const run = () =>
    rateBuckets.findOneAndUpdate(
      { _id: `partner:${partnerId}` },
      [
        {
          $set: {
            hits: {
              $filter: { input: { $ifNull: ["$hits", []] }, as: "t", cond: { $gt: ["$$t", windowStart] } },
            },
          },
        },
        { $set: { allowed: { $lt: [{ $size: "$hits" }, limit] } } },
        {
          $set: {
            hits: { $cond: ["$allowed", { $concatArrays: ["$hits", [now]] }, "$hits"] },
            updatedAt: now,
            expireAt: new Date(now.getTime() + 2 * WINDOW_MS),
          },
        },
      ],
      { upsert: true, returnDocument: "after", maxTimeMS: config.dbOpTimeoutMs },
    );

  let doc;
  try {
    doc = await run();
  } catch (err) {
    // Dwa pierwsze żądania naraz mogą oba próbować utworzyć dokument klucza: drugie ponawiamy.
    if (!isDuplicateKey(err)) throw err;
    doc = await run();
  }

  const state = doc as unknown as { allowed?: boolean; hits?: Date[] } | null;
  const hits = state?.hits ?? [];
  if (state?.allowed === false) {
    // Miejsce zwolni się, gdy najstarsze żądanie z okna skończy 60 sekund.
    const oldest = Math.min(...hits.map((t) => new Date(t).getTime()));
    const retryAfterSec = Math.max(1, Math.ceil((oldest + WINDOW_MS - now.getTime()) / 1000));
    throw new AppError(429, "RATE_LIMITED", `Limit ${limit} żądań na minutę dla tego klucza. Odczekaj chwilę.`, {
      retryable: true,
      retryAfterSec,
      headers: { "X-RateLimit-Limit": String(limit), "X-RateLimit-Remaining": "0" },
    });
  }
  return { limit, remaining: Math.max(0, limit - hits.length) };
}
