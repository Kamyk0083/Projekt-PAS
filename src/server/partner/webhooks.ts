import { createHmac, randomBytes } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { collections, isDuplicateKey, type PartnerWebhookDoc } from "../db";
import { config } from "../config";
import { AppError, badRequest, notFound } from "../errors";

// Etap V, karta B: adresy partnerów i podpis zdarzeń.
// Podpis jak u Stripe'a: X-Signature = hex(HMAC-SHA256(secret, `${X-Timestamp}.${ciało}`)).

const WEBHOOK_ID = /^wh_[A-Za-z0-9]{24}$/;

const token = (bytes: number) => randomBytes(bytes).toString("base64url").replace(/[-_]/g, "").slice(0, bytes);

export function signPayload(secret: string, timestamp: string, body: string): string {
  return createHmac("sha256", secret).update(`${timestamp}.${body}`, "utf8").digest("hex");
}

// ---- Ochrona przed SSRF: adres partnera nie może wskazywać naszej sieci -------------

function isPrivateIPv4(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT
    (a === 169 && b === 254) || // link-local, w tym metadane chmury 169.254.169.254
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

export function isPrivateAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return isPrivateIPv4(ip);
  if (kind === 6) {
    const lower = ip.toLowerCase();
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
    if (mapped) return isPrivateIPv4(mapped[1]);
    return (
      lower === "::" ||
      lower === "::1" ||
      lower.startsWith("fc") ||
      lower.startsWith("fd") ||
      lower.startsWith("fe8") ||
      lower.startsWith("fe9") ||
      lower.startsWith("fea") ||
      lower.startsWith("feb") ||
      lower.startsWith("ff")
    );
  }
  return false;
}

/** Walidacja adresu przy rejestracji. Zwraca adres w postaci kanonicznej. */
export function validateWebhookUrl(raw: unknown): string {
  if (typeof raw !== "string" || !raw.trim()) throw badRequest("url: podaj adres, na który mamy wysyłać zdarzenia.");
  if (raw.length > 2000) throw badRequest("url: adres może mieć najwyżej 2000 znaków.");
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw badRequest("url: to nie jest poprawny adres URL.");
  }
  const allowPrivate = config.partners.allowPrivateWebhooks;
  if (url.protocol !== "https:" && !(allowPrivate && url.protocol === "http:")) {
    throw badRequest("url: adres musi zaczynać się od https://.");
  }
  if (url.username || url.password) throw badRequest("url: adres nie może zawierać loginu ani hasła.");
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!allowPrivate && (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || isPrivateAddress(host))) {
    throw badRequest("url: adres w sieci prywatnej albo lokalnej jest niedozwolony.");
  }
  url.hash = "";
  return url.toString();
}

/** Sprawdzenie przy każdym wysłaniu: nazwa mogła zacząć wskazywać adres prywatny (DNS). */
async function assertPublicTarget(url: URL): Promise<void> {
  if (config.partners.allowPrivateWebhooks) return;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (!addresses.length || addresses.some((a) => isPrivateAddress(a.address))) {
    throw new Error(`Adres ${url.hostname} wskazuje sieć prywatną: nie wysyłamy`);
  }
}

// ---- Rejestracja i wyłączenie -------------------------------------------------------

export async function registerWebhook(
  partnerId: string,
  rawUrl: unknown,
): Promise<{ webhookId: string; secret: string; url: string; created: boolean }> {
  const url = validateWebhookUrl(rawUrl);
  const { partnerWebhooks } = await collections();

  // Ten sam adres drugi raz: ponowienie, oddajemy ten sam wpis i ten sam sekret.
  const existing = await partnerWebhooks.findOne({ partnerId, url, active: true });
  if (existing) return { webhookId: existing._id, secret: existing.secret, url, created: false };

  const active = await partnerWebhooks.countDocuments({ partnerId, active: true });
  if (active >= config.partners.maxWebhooks) {
    throw new AppError(
      409,
      "WEBHOOK_LIMIT",
      `Można mieć najwyżej ${config.partners.maxWebhooks} aktywnych adresów. Wyłącz któryś przez DELETE.`,
    );
  }

  const doc: PartnerWebhookDoc = {
    _id: `wh_${token(24)}`,
    partnerId,
    url,
    secret: `whsec_${randomBytes(32).toString("hex")}`,
    active: true,
    createdAt: new Date(),
  };
  try {
    await partnerWebhooks.insertOne(doc);
  } catch (err) {
    if (!isDuplicateKey(err)) throw err;
    const raced = await partnerWebhooks.findOne({ partnerId, url, active: true });
    if (raced) return { webhookId: raced._id, secret: raced.secret, url, created: false };
    throw err;
  }
  return { webhookId: doc._id, secret: doc.secret, url, created: true };
}

/** Wyłączenie adresu. Cudzy albo nieistniejący: 404 (nie zdradzamy, że istnieje). Ponowienie: to samo. */
export async function disableWebhook(partnerId: string, webhookId: string): Promise<{ webhookId: string; active: false }> {
  if (!WEBHOOK_ID.test(webhookId)) throw notFound("webhook");
  const { partnerWebhooks } = await collections();
  const res = await partnerWebhooks.updateOne(
    { _id: webhookId, partnerId },
    [{ $set: { active: false, disabledAt: { $ifNull: ["$disabledAt", new Date()] } } }],
  );
  if (res.matchedCount !== 1) throw notFound("webhook");
  return { webhookId, active: false };
}

// ---- Doręczenie -----------------------------------------------------------------

export class WebhookDeliveryError extends Error {}

/** Jedno doręczenie zdarzenia na jeden adres. Sukces tylko przy odpowiedzi 2xx. */
export async function deliverToWebhook(hook: PartnerWebhookDoc, eventId: string, type: string, body: string): Promise<void> {
  const url = new URL(hook.url);
  await assertPublicTarget(url);
  const timestamp = String(Math.floor(Date.now() / 1000));
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "KinoPasaz-Webhooks/1.0",
        "X-Timestamp": timestamp,
        "X-Signature": signPayload(hook.secret, timestamp, body),
        "X-Event-Id": eventId,
        "X-Event-Type": type,
      },
      body,
      // Przekierowanie mogłoby zaprowadzić do sieci prywatnej: traktujemy je jak błąd.
      redirect: "manual",
      signal: AbortSignal.timeout(config.partners.webhookTimeoutMs),
    });
  } catch (err) {
    throw new WebhookDeliveryError(`${hook._id}: ${err instanceof Error ? err.message : String(err)}`);
  }
  // Treści odpowiedzi nie czytamy (może być duża); zamykamy strumień.
  await res.body?.cancel().catch(() => undefined);
  if (res.status < 200 || res.status >= 300) {
    throw new WebhookDeliveryError(`${hook._id}: odpowiedź ${res.status}`);
  }
}
