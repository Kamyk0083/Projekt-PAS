import { createHash, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import { AppError } from "../errors";

// Klucz partnera (karta A). W env są tylko hashe SHA-256, więc wyciek konfiguracji nie
// zdradza kluczy. Porównanie w stałym czasie, żeby czas odpowiedzi nie podpowiadał,
// ile bajtów hasha się zgadza.

export type Partner = { id: string };

export const hashKey = (key: string) => createHash("sha256").update(key, "utf8").digest();

const unauthorized = () =>
  new AppError(401, "UNAUTHORIZED", "Brak albo zły klucz API. Wyślij go w nagłówku Authorization: Bearer <klucz>.", {
    headers: { "WWW-Authenticate": 'Bearer realm="kino-pasaz"' },
  });

export function bearerToken(req: Request): string | null {
  const header = req.headers.get("authorization");
  if (!header) return null;
  const match = /^Bearer\s+(\S+)\s*$/i.exec(header);
  return match ? match[1] : null;
}

export function authenticate(req: Request): Partner {
  const keys = config.partner.keys;
  if (keys.length === 0) {
    throw new AppError(503, "PARTNER_API_DISABLED", "API partnerów nie jest skonfigurowane (brak PARTNER_KEYS).", {
      retryable: false,
    });
  }
  const token = bearerToken(req);
  if (!token || token.length > 200) throw unauthorized();

  const presented = hashKey(token);
  let found: string | null = null;
  // Sprawdzamy wszystkie klucze bez przerywania pętli: czas nie zależy od tego, który pasuje.
  for (const key of keys) {
    const expected = Buffer.from(key.hash, "hex");
    if (expected.length === presented.length && timingSafeEqual(expected, presented)) found = key.id;
  }
  if (!found) throw unauthorized();
  return { id: found };
}
