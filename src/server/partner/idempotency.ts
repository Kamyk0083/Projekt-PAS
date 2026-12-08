import { createHash } from "node:crypto";
import { collections, isDuplicateKey, type PartnerIdempotencyDoc } from "../db";
import { AppError, badRequest } from "../errors";

// Etap V: Idempotency-Key "jak w API Stripe'a" (https://docs.stripe.com/api/idempotent_requests):
// - pierwszy wynik żądania z danym kluczem (sukces albo odmowa 4xx) jest zapisany, a każde
//   ponowienie z tym kluczem dostaje dokładnie ten sam status i ciało oraz `Idempotent-Replayed: true`;
// - ten sam klucz z innymi parametrami: 400 IDEMPOTENCY_MISMATCH;
// - ponowienie, gdy pierwsze żądanie jeszcze trwa: 409 IDEMPOTENCY_IN_PROGRESS (nic nie zapisujemy);
// - klucz do 255 znaków, żyje co najmniej 24 godziny, klucze są osobne dla każdego partnera.
// Świadoma różnica: błędów 5xx (awaria bazy, przeciążenie) nie zapisujemy, żeby ponowienie
// z tym samym kluczem mogło się udać, gdy awaria minie.

const KEY_TTL_MS = 24 * 3600 * 1000;
const LOCK_MS = 30_000;
const KEY_FORMAT = /^[\x21-\x7e]{1,255}$/; // widoczne znaki ASCII, jak w nagłówku HTTP

export type IdempotentResult = { status: number; body: unknown };

export function parsePartnerIdempotencyKey(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!KEY_FORMAT.test(raw)) {
    throw badRequest("Nagłówek Idempotency-Key: 1–255 znaków ASCII bez spacji.");
  }
  return raw;
}

const hashOf = (endpoint: string, params: unknown) =>
  createHash("sha256").update(`${endpoint}\n${JSON.stringify(params)}`).digest("hex");

const mismatch = () =>
  new AppError(
    400,
    "IDEMPOTENCY_MISMATCH",
    "Ten Idempotency-Key użyto już z innymi parametrami. Klucz może służyć tylko do ponowienia tego samego żądania.",
  );

const inProgress = () =>
  new AppError(409, "IDEMPOTENCY_IN_PROGRESS", "Żądanie z tym Idempotency-Key jeszcze trwa. Ponów je za chwilę.", {
    retryable: true,
    retryAfterSec: 1,
  });

const replay = (doc: PartnerIdempotencyDoc) => ({ status: doc.status!, body: doc.body, replayed: true });

/**
 * Wykonuje `run` najwyżej raz dla danego klucza partnera i zapisuje wynik. `params` to już
 * sprawdzone parametry żądania: niepoprawne dane (400 przed wykonaniem) nie zużywają klucza.
 */
export async function withIdempotency(
  partnerId: string,
  key: string,
  endpoint: string,
  params: unknown,
  run: () => Promise<IdempotentResult>,
): Promise<IdempotentResult & { replayed: boolean }> {
  const { partnerIdempotency } = await collections();
  const _id = `${partnerId}:${key}`;
  const requestHash = hashOf(endpoint, params);
  const now = new Date();

  try {
    await partnerIdempotency.insertOne({
      _id,
      partnerId,
      endpoint,
      requestHash,
      state: "in_progress",
      lockedUntil: new Date(now.getTime() + LOCK_MS),
      createdAt: now,
      expireAt: new Date(now.getTime() + KEY_TTL_MS),
    });
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    const existing = await partnerIdempotency.findOne({ _id });
    if (!existing) throw inProgress(); // właśnie wygasł albo został zwolniony: niech klient ponowi
    if (existing.endpoint !== endpoint || existing.requestHash !== requestHash) throw mismatch();
    if (existing.state === "done") return replay(existing);
    // Pierwsze żądanie padło w połowie (blokada minęła): przejmujemy klucz i wykonujemy jeszcze raz.
    const taken = await partnerIdempotency.findOneAndUpdate(
      { _id, state: "in_progress", lockedUntil: { $lte: now } },
      { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) } },
    );
    if (!taken) throw inProgress();
  }

  let result: IdempotentResult;
  try {
    result = await run();
  } catch (err) {
    if (err instanceof AppError && err.status >= 400 && err.status < 500 && err.status !== 429) {
      // Odmowa po rozpoczęciu wykonania (np. 409 SEAT_TAKEN) jest wynikiem: zapisujemy ją jak Stripe.
      result = { status: err.status, body: { error: { code: err.code, message: err.message } } };
    } else {
      await partnerIdempotency.deleteOne({ _id, state: "in_progress" }).catch(() => undefined);
      throw err;
    }
  }

  await partnerIdempotency.updateOne(
    { _id },
    { $set: { state: "done", status: result.status, body: result.body } },
  );
  return { ...result, replayed: false };
}
