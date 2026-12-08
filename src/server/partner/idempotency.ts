import { createHash } from "node:crypto";
import { collections, isDuplicateKey } from "../db";
import { config } from "../config";
import { AppError, badRequest, toAppError } from "../errors";
import { partnerErrorBody } from "./http";

// Idempotency-Key partnera "jak w API Stripe'a" (E02):
// - klucz jest osobny dla każdego partnera i żyje 24 godziny,
// - ten sam klucz z tymi samymi parametrami zwraca zapisaną odpowiedź (ten sam status i ciało,
//   nagłówek Idempotent-Replayed), także odmowę 4xx,
// - ten sam klucz z innymi parametrami to 422 IDEMPOTENCY_MISMATCH,
// - żądanie z kluczem, który właśnie jest w użyciu, czeka na wynik pierwszego (do 3 s),
//   a potem dostaje 409 IDEMPOTENCY_IN_PROGRESS z Retry-After,
// - jedyna różnica względem Stripe'a: odpowiedzi 5xx nie zapamiętujemy, więc ponowienie
//   z tym samym kluczem wykona żądanie jeszcze raz (inaczej chwilowa awaria bazy "przykleiłaby
//   się" do klucza na dobę).
// Błędy walidacji (400) powstają przed tą warstwą i też nie są zapisywane, tak jak w Stripe.

const KEY = /^[\x21-\x7E]{1,255}$/;
const LOCK_MS = 15_000;
const WAIT_MS = 3_000;
const POLL_MS = 100;

export type StoredResponse = { status: number; body: unknown };
export type IdempotentResult = StoredResponse & { replayed: boolean };

export function parsePartnerIdempotencyKey(raw: string | null): string | undefined {
  if (raw === null || raw === "") return undefined;
  if (!KEY.test(raw)) throw badRequest("Nagłówek Idempotency-Key: 1–255 drukowalnych znaków ASCII (zalecany UUID).");
  return raw;
}

/** Odcisk parametrów: kolejność pól nie ma znaczenia, wartości po normalizacji tak. */
export function requestHash(params: Record<string, unknown>): string {
  const canonical = JSON.stringify(Object.keys(params).sort().map((k) => [k, params[k]]));
  return createHash("sha256").update(canonical).digest("hex");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function withIdempotency(
  partnerId: string,
  key: string | undefined,
  params: Record<string, unknown>,
  run: () => Promise<StoredResponse>,
): Promise<IdempotentResult> {
  if (!key) return { ...(await run()), replayed: false };

  const { partnerIdempotency } = await collections();
  const id = `${partnerId}/${key}`;
  const hash = requestHash(params);
  const deadline = Date.now() + WAIT_MS;

  for (;;) {
    const now = new Date();
    try {
      await partnerIdempotency.insertOne({
        _id: id,
        requestHash: hash,
        state: "running",
        lockedUntil: new Date(now.getTime() + LOCK_MS),
        createdAt: now,
      });
      break; // nasz klucz: wykonujemy żądanie
    } catch (err) {
      if (!isDuplicateKey(err)) throw err;
    }

    const existing = await partnerIdempotency.findOne({ _id: id }, { maxTimeMS: config.dbOpTimeoutMs });
    if (!existing) continue; // rekord właśnie zniknął (5xx albo TTL): próbujemy jeszcze raz
    if (existing.requestHash !== hash) {
      throw new AppError(
        422,
        "IDEMPOTENCY_MISMATCH",
        "Ten Idempotency-Key użyto już z innymi parametrami. Nowa operacja wymaga nowego klucza.",
      );
    }
    if (existing.state === "done" && existing.response) return { ...existing.response, replayed: true };

    // Pierwsze żądanie padło w połowie (np. restart instancji): przejmujemy klucz.
    if (existing.lockedUntil <= now) {
      const taken = await partnerIdempotency.updateOne(
        { _id: id, state: "running", lockedUntil: { $lte: now } },
        { $set: { lockedUntil: new Date(now.getTime() + LOCK_MS) } },
      );
      if (taken.modifiedCount === 1) break;
      continue;
    }
    if (Date.now() >= deadline) {
      throw new AppError(
        409,
        "IDEMPOTENCY_IN_PROGRESS",
        "Żądanie z tym Idempotency-Key jeszcze trwa. Ponów je za chwilę.",
        { retryable: true, retryAfterSec: 1 },
      );
    }
    await sleep(POLL_MS);
  }

  let response: StoredResponse;
  try {
    response = await run();
  } catch (err) {
    const appErr = toAppError(err);
    if (appErr.status >= 500) {
      // 5xx nie zapamiętujemy: ponowienie z tym kluczem wykona żądanie jeszcze raz.
      await partnerIdempotency.deleteOne({ _id: id, state: "running" }).catch(() => undefined);
      throw appErr;
    }
    response = { status: appErr.status, body: partnerErrorBody(appErr) };
  }

  await partnerIdempotency.updateOne({ _id: id }, { $set: { state: "done", response } });
  return { ...response, replayed: false };
}
