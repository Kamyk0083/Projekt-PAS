import type { Metadata } from "next";
import { connection } from "next/server";
import { config } from "@/server/config";
import { holdLabel } from "@/lib/format";
import styles from "./docs.module.css";

export const metadata: Metadata = {
  title: "API dla partnerów",
  description: "Dokumentacja API Kina Pasaż dla partnerów: rezerwacje, sprzedaż, zdarzenia i serwer MCP.",
};

function Code({ children }: { children: string }) {
  return (
    <pre className={styles.code}>
      <code>{children.trim()}</code>
    </pre>
  );
}

type Row = [string, string, string];

function Endpoints({ rows }: { rows: Row[] }) {
  return (
    <div className={styles.tableWrap}>
      <table className={styles.table}>
        <thead>
          <tr>
            <th scope="col">Endpoint</th>
            <th scope="col">Przyjmuje</th>
            <th scope="col">Zwraca</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([endpoint, input, output]) => (
            <tr key={endpoint}>
              <td>
                <code>{endpoint}</code>
              </td>
              <td>{input}</td>
              <td>{output}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

const SECTIONS = [
  ["start", "Klucz i limit"],
  ["bledy", "Odpowiedzi i błędy"],
  ["api", "Endpointy"],
  ["przyklad", "Sprzedaż krok po kroku"],
  ["zdarzenia", "Zdarzenia (webhooki)"],
  ["podpis", "Sprawdzanie podpisu"],
  ["mcp", "Serwer MCP"],
] as const;

export default async function DocsPage() {
  // Adres zależy od wdrożenia (APP_URL / Vercel), więc stronę renderujemy przy żądaniu.
  await connection();
  const base = config.appUrl;
  const api = `${base}/api/partner/v1`;
  // Czas trzymania fotela z konfiguracji: 15 minut, w trybie testowym 2 minuty.
  const hold = holdLabel(config.reservationTtlMs);

  return (
    <div className={`page ${styles.page}`}>
      <header className={styles.intro}>
        <p className={styles.kicker}>Etap V · dla partnerów</p>
        <h1>API Kina Pasaż</h1>
        <p className={styles.lead}>
          Sprzedawaj nasze bilety u siebie: przeglądaj seanse, rezerwuj miejsca dla swoich klientów i potwierdzaj
          sprzedaż. Bilety sprzedane przez partnera rozliczamy raz w miesiącu, więc taka sprzedaż nie przechodzi przez
          płatność u nas. Asystenci AI łączą się z tym samym systemem przez serwer MCP.
        </p>
        <nav aria-label="Spis treści" className={styles.toc}>
          {SECTIONS.map(([id, label]) => (
            <a key={id} href={`#${id}`}>
              {label}
            </a>
          ))}
        </nav>
      </header>

      <section id="start" className={styles.section}>
        <h2>Klucz i limit</h2>
        <p>
          Każde żądanie do API i do serwera MCP niesie klucz partnera w nagłówku <code>Authorization</code>. Klucz
          dostajesz od nas; nie umieszczaj go w aplikacji klienckiej ani w adresie URL.
        </p>
        <Code>{`Authorization: Bearer <klucz>`}</Code>
        <ul>
          <li>
            Adres bazowy API: <code>{api}</code>
          </li>
          <li>
            <strong>Limit: 60 żądań na minutę na klucz</strong> (API i MCP razem), liczony w przesuwanym oknie 60 sekund.
            Każda odpowiedź ma nagłówki <code>X-RateLimit-Limit</code> i <code>X-RateLimit-Remaining</code>. Po
            przekroczeniu dostajesz <code>429 RATE_LIMITED</code> z nagłówkiem <code>Retry-After</code> (w sekundach).
          </li>
          <li>Widzisz tylko rezerwacje założone swoim kluczem. Cudza rezerwacja wygląda jak nieistniejąca (404).</li>
          <li>
            Ceny są w groszach (<code>3200</code> = 32 zł), czasy w ISO 8601 (UTC), fotele w formacie{" "}
            <code>&quot;F7&quot;</code>: rząd F, miejsce 7; rząd A jest najbliżej ekranu.
          </li>
        </ul>
      </section>

      <section id="bledy" className={styles.section}>
        <h2>Odpowiedzi i błędy</h2>
        <p>
          <strong>2xx</strong> to sukces, <strong>4xx</strong> to odmowa, <strong>5xx</strong> to błąd po naszej stronie
          (można ponowić). Odmowa ma zawsze tę samą postać:
        </p>
        <Code>{`{ "error": { "code": "SEAT_TAKEN", "message": "Fotel F7 jest już zajęty. Wybierz inny." } }`}</Code>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Status</th>
                <th scope="col">code</th>
                <th scope="col">Kiedy</th>
              </tr>
            </thead>
            <tbody>
              {[
                ["400", "VALIDATION", "niepoprawne dane (pole, format, JSON)"],
                ["400", "IDEMPOTENCY_MISMATCH", "ten sam Idempotency-Key z innymi parametrami"],
                ["401", "UNAUTHORIZED", "brak klucza albo zły klucz"],
                ["404", "NOT_FOUND", "brak seansu, rezerwacji, webhooka (także cudzego) albo endpointu"],
                ["405", "METHOD_NOT_ALLOWED", "metoda, której endpoint nie obsługuje (nagłówek Allow)"],
                ["409", "SEAT_TAKEN", "fotel ma już ktoś inny"],
                ["409", "EVENT_STARTED", "seans już się zaczął"],
                ["409", "ALREADY_PAID", "confirm rezerwacji, za którą klient zapłacił sam"],
                ["409", "WEBHOOK_LIMIT", "więcej niż 5 aktywnych adresów zdarzeń"],
                ["409", "IDEMPOTENCY_IN_PROGRESS", "żądanie z tym Idempotency-Key jeszcze trwa (Retry-After)"],
                ["410", "RESERVATION_EXPIRED", "rezerwacja wygasła, fotel wrócił do puli"],
                ["429", "RATE_LIMITED", "limit 60 żądań na minutę (Retry-After)"],
                ["503", "OVERLOADED / DEPENDENCY_UNAVAILABLE", "chwilowe przeciążenie albo awaria (Retry-After)"],
              ].map(([status, code, when]) => (
                <tr key={`${status}-${code}`}>
                  <td>{status}</td>
                  <td>
                    <code>{code}</code>
                  </td>
                  <td>{when}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section id="api" className={styles.section}>
        <h2>Endpointy</h2>
        <Endpoints
          rows={[
            ["GET /events", "—", "tablica seansów, jak publiczne GET /api/events"],
            [
              "GET /events/:id",
              "—",
              "{ event, takenSeats, soldOut }: zajęte to kupione i z ważną rezerwacją, jak GET /api/events/:id",
            ],
            [
              "POST /reservations",
              "{ eventId, seatId, customerName, email }, opcjonalny nagłówek Idempotency-Key",
              `201 { reservationId, expiresAt, amount }; fotel czeka ${hold}`,
            ],
            [
              "POST /reservations/:id/confirm",
              "—",
              "200 { code }: sprzedaż przez partnera, bez płatności. 410 po wygaśnięciu",
            ],
            [
              "GET /reservations/:id",
              "—",
              "{ status, expiresAt, code? }; status: held (czeka), paid (sprzedana), expired (przepadła)",
            ],
            ["POST /webhooks", "{ url } (https://)", "201 { webhookId, secret }"],
            ["DELETE /webhooks/:id", "—", "200 { webhookId, active: false }: koniec wysyłania na ten adres"],
          ]}
        />
        <h3>Idempotency-Key</h3>
        <p>
          Działa jak w API Stripe&apos;a. Wyślij w nagłówku unikalny klucz (1–255 znaków ASCII, np. UUID albo numer
          zamówienia). Zapisujemy wynik pierwszego żądania z tym kluczem, a każde ponowienie dostaje dokładnie ten sam
          status i to samo ciało z nagłówkiem <code>Idempotent-Replayed: true</code>, zamiast zakładać drugą rezerwację.
        </p>
        <ul>
          <li>
            Zapisujemy także odmowy 4xx: jeśli pierwsze żądanie dostało <code>409 SEAT_TAKEN</code>, ponowienie z tym
            kluczem też je dostanie. Żeby spróbować jeszcze raz, użyj nowego klucza.
          </li>
          <li>
            Niepoprawne dane (<code>400 VALIDATION</code>), <code>429</code> i błędy 5xx nie zużywają klucza: po poprawce
            albo po awarii ponowienie z tym samym kluczem zostanie wykonane.
          </li>
          <li>
            Ten sam klucz z innymi parametrami to <code>400 IDEMPOTENCY_MISMATCH</code>. Ponowienie w trakcie trwania
            pierwszego żądania to <code>409 IDEMPOTENCY_IN_PROGRESS</code>: ponów po chwili.
          </li>
          <li>Klucz żyje co najmniej 24 godziny. Klucze są osobne dla każdego partnera.</li>
        </ul>
        <p>
          <code>confirm</code> jest idempotentny z natury: ponowienie zwraca ten sam <code>code</code>. Bezpiecznie
          ponawiaj go po timeoucie.
        </p>
      </section>

      <section id="przyklad" className={styles.section}>
        <h2>Sprzedaż krok po kroku</h2>
        <Code>{`
# 1. Seanse i wolne miejsca
curl -H "Authorization: Bearer $KLUCZ" ${api}/events
curl -H "Authorization: Bearer $KLUCZ" ${api}/events/orbita-siedem

# 2. Rezerwacja dla klienta (fotel czeka ${hold})
curl -X POST ${api}/reservations \\
  -H "Authorization: Bearer $KLUCZ" -H "Content-Type: application/json" \\
  -H "Idempotency-Key: zamowienie-1042" \\
  -d '{"eventId":"orbita-siedem","seatId":"F7","customerName":"Ola","email":"ola@example.pl"}'
# 201 {"reservationId":"7c1e…","expiresAt":"2026-12-12T18:15:00.000Z","amount":3200}

# 3. Klient zapłacił u Ciebie: potwierdzasz sprzedaż
curl -X POST -H "Authorization: Bearer $KLUCZ" ${api}/reservations/7c1e…/confirm
# 200 {"code":"KP-7HQ2-M9XR"}

# 4. Stan w dowolnej chwili
curl -H "Authorization: Bearer $KLUCZ" ${api}/reservations/7c1e…
# {"status":"paid","expiresAt":"…","code":"KP-7HQ2-M9XR", …}
`}</Code>
        <p>
          Bilet z kodem przekazujesz klientowi sam: przy sprzedaży przez partnera nie wysyłamy maila. Gdy nie zdążysz
          potwierdzić w {hold} (do <code>expiresAt</code>), rezerwacja przepada (<code>410</code>), a Ty dostajesz zdarzenie{" "}
          <code>reservation.expired</code>.
        </p>
      </section>

      <section id="zdarzenia" className={styles.section}>
        <h2>Zdarzenia (webhooki)</h2>
        <p>
          Zarejestruj adres (<code>POST /webhooks</code>), a wyślemy na niego informacje o{" "}
          <strong>Twoich</strong> rezerwacjach, także tych założonych przez asystenta AI Twoim kluczem. Sekret z
          odpowiedzi zachowaj: tylko nim sprawdzisz podpis. Ten sam adres zarejestrowany drugi raz zwraca ten sam wpis.
        </p>
        <Code>{`
POST https://twoj-serwer.example/kino
Content-Type: application/json
X-Timestamp: 1765562100
X-Signature: 5f1c…e9 (hex)
X-Event-Id: evt_3b9f…
X-Event-Type: ticket.purchased

{
  "id": "evt_3b9f0c7e2a51d4c8e6f1a2b3",
  "type": "ticket.purchased",
  "createdAt": "2026-12-12T18:03:12.000Z",
  "data": {
    "reservationId": "7c1e…", "eventId": "orbita-siedem", "seatId": "F7",
    "amount": 3200, "currency": "pln", "channel": "api",
    "status": "paid", "code": "KP-7HQ2-M9XR", "soldBy": "partner"
  }
}
`}</Code>
        <ul>
          <li>
            <code>ticket.purchased</code>: bilet sprzedany. <code>soldBy</code> to <code>partner</code> (Twój confirm,
            rozliczenie miesięczne) albo <code>customer</code> (klient zapłacił u nas, np. przez link od asystenta AI).{" "}
            <code>channel</code> to <code>api</code> albo <code>mcp</code>.
          </li>
          <li>
            <code>reservation.expired</code>: rezerwacja przepadła bez sprzedaży, fotel wrócił do puli. W{" "}
            <code>data</code> jest <code>expiresAt</code>.
          </li>
          <li>
            Odpowiedz <strong>2xx</strong> w ciągu 5 sekund, gdy przyjmiesz zdarzenie. Inna odpowiedź, przekierowanie albo
            brak odpowiedzi to porażka: ponawiamy z rosnącym odstępem (do 5 minut) przez mniej więcej godzinę, potem zdarzenie trafia do naszej kolejki błędów.
          </li>
          <li>
            Dostarczamy <strong>co najmniej raz</strong>: to samo zdarzenie może przyjść ponownie z tym samym{" "}
            <code>id</code> i tym samym ciałem. Rozpoznawaj powtórki po <code>id</code>.
          </li>
          <li>
            Kolejność nie jest gwarantowana. W rzadkim przypadku klient może zapłacić tuż po wygaśnięciu rezerwacji
            (wolny fotel sprzedajemy): wtedy po <code>reservation.expired</code> przyjdzie <code>ticket.purchased</code>.
            Źródłem prawdy jest <code>GET /reservations/:id</code>.
          </li>
          <li>Adres musi być publiczny i zaczynać się od https://. Adresy w sieci prywatnej odrzucamy.</li>
        </ul>
      </section>

      <section id="podpis" className={styles.section}>
        <h2>Sprawdzanie podpisu</h2>
        <p>
          <code>X-Signature</code> to HMAC-SHA256 z tekstu <code>X-Timestamp + &quot;.&quot; + surowe ciało</code>,
          kluczem jest <code>secret</code> z rejestracji, wynik zapisany szesnastkowo. Licz podpis z surowych bajtów
          ciała (przed parsowaniem JSON), porównuj w stałym czasie i odrzucaj zdarzenia ze znacznikiem czasu starszym niż
          5 minut (ochrona przed powtórzeniem).
        </p>
        <Code>{`
import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyKinoEvent(rawBody, headers, secret) {
  const timestamp = headers["x-timestamp"];
  const signature = headers["x-signature"] ?? "";
  if (!timestamp || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false;
  const expected = createHmac("sha256", secret).update(\`\${timestamp}.\${rawBody}\`).digest("hex");
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature, "hex");
  return a.length === b.length && timingSafeEqual(a, b);
}
`}</Code>
        <Code>{`
# Python
import hmac, hashlib, time

def verify_kino_event(raw_body: bytes, timestamp: str, signature: str, secret: str) -> bool:
    if abs(time.time() - int(timestamp)) > 300:
        return False
    expected = hmac.new(secret.encode(), timestamp.encode() + b"." + raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)
`}</Code>
      </section>

      <section id="mcp" className={styles.section}>
        <h2>Serwer MCP dla asystentów AI</h2>
        <p>
          Asystent łączy się z serwerem MCP (Streamable HTTP) pod adresem <code>{`${base}/api/mcp`}</code> z tym samym
          kluczem w nagłówku <code>Authorization: Bearer &lt;klucz&gt;</code> i tym samym limitem. Asystent nie może
          płacić: dostaje link do płatności i przekazuje go użytkownikowi. Gdy użytkownik zapłaci, partner dostaje{" "}
          <code>ticket.purchased</code> z <code>soldBy: &quot;customer&quot;</code> i <code>channel: &quot;mcp&quot;</code>.
        </p>
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <thead>
              <tr>
                <th scope="col">Narzędzie</th>
                <th scope="col">Argumenty</th>
                <th scope="col">Wynik</th>
              </tr>
            </thead>
            <tbody>
              {[
                ["search_events", "query?, date? (YYYY-MM-DD), onlyAvailable?", "seanse: eventId, film, godzina, sala, cena, wolne miejsca"],
                ["get_seats", "eventId", "freeSeats (np. „F7”), cena, układ sali, soldOut"],
                ["reserve_seat", "eventId, seatId, customerName, email", "reservationId, expiresAt, paymentUrl"],
                ["get_reservation", "reservationId", "status (held, paid, expired), expiresAt, code?, paymentUrl?"],
              ].map(([name, args, out]) => (
                <tr key={name}>
                  <td>
                    <code>{name}</code>
                  </td>
                  <td>{args}</td>
                  <td>{out}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p>
          Odmowa (zajęty fotel, wygasła rezerwacja) wraca jako wynik narzędzia z <code>isError: true</code> i tym samym{" "}
          <code>{"{ error: { code, message } }"}</code>, więc asystent może zaproponować inne miejsce.
        </p>
        <h3>Test w MCP Inspectorze</h3>
        <Code>{`
npx @modelcontextprotocol/inspector
# Transport: Streamable HTTP
# URL: ${base}/api/mcp
# Authentication > Header: Authorization = Bearer <klucz>
`}</Code>
        <h3>Podłączenie w Claude</h3>
        <ul>
          <li>
            <strong>Claude.ai (Team, Enterprise):</strong> Ustawienia → Connectors → Add custom connector, adres{" "}
            <code>{`${base}/api/mcp`}</code>, uwierzytelnianie kluczem API wysyłanym jako{" "}
            <code>Authorization: Bearer</code> (prefiks Bearer dokleja Claude), wartość: sam klucz.
          </li>
          <li>
            <strong>Claude Code:</strong>
          </li>
        </ul>
        <Code>{`claude mcp add --transport http kino-pasaz ${base}/api/mcp --header "Authorization: Bearer <klucz>"`}</Code>
        <ul>
          <li>
            <strong>Claude Desktop</strong> (plik <code>claude_desktop_config.json</code>), przez most{" "}
            <code>mcp-remote</code>, który przekazuje nagłówek:
          </li>
        </ul>
        <Code>{`
{
  "mcpServers": {
    "kino-pasaz": {
      "command": "npx",
      "args": ["-y", "mcp-remote", "${base}/api/mcp", "--header", "Authorization:\${KINO_AUTH}"],
      "env": { "KINO_AUTH": "Bearer <klucz>" }
    }
  }
}
`}</Code>
        <p>
          Przykładowa rozmowa: „Znajdź mi wolne miejsce na piątek wieczorem na Orbitę”. Asystent woła{" "}
          <code>search_events</code>, potem <code>get_seats</code>, rezerwuje fotel przez <code>reserve_seat</code> i podaje
          link do płatności.
        </p>
      </section>
    </div>
  );
}
