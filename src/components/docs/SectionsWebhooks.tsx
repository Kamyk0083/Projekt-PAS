import { CodeBlock } from "./CodeBlock";
import { C, Endpoint, Label, Note, Section, Sub, Table } from "./parts";

// Webhooki: rejestracja adresu, typy zdarzeń, ponowienia i sprawdzanie podpisu.

const VERIFY = `import { createHmac, timingSafeEqual } from "node:crypto";

export function verifyKinoSignature(rawBody, timestamp, signature, secret) {
  if (!timestamp || !signature) return false;
  if (Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false; // stare żądanie
  const expected = createHmac("sha256", secret).update(\`\${timestamp}.\${rawBody}\`).digest("hex");
  const a = Buffer.from(signature, "utf8");
  const b = Buffer.from(expected, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}`;

const ROUTE = `// app/api/kino-webhook/route.js
import { verifyKinoSignature } from "./verify";

export async function POST(req) {
  const rawBody = await req.text(); // surowe ciało, przed JSON.parse
  const ok = verifyKinoSignature(
    rawBody,
    req.headers.get("x-timestamp"),
    req.headers.get("x-signature"),
    process.env.KINO_WEBHOOK_SECRET,
  );
  if (!ok) return new Response("Zły podpis", { status: 400 });

  const event = JSON.parse(rawBody);
  // Deduplikuj po event.id: to samo zdarzenie może przyjść więcej niż raz.
  // ...zapisz zdarzenie i obsłuż je w tle...
  return new Response(null, { status: 200 });
}`;

export function SectionsWebhooks({ base }: { base: string }) {
  return (
    <Section id="webhooki" title="Powiadomienia (webhooki)">
      <p>
        Zamiast pytać co chwilę o stan rezerwacji, podaj nam adres. Wyślemy na niego zdarzenie, gdy bilet zostanie
        sprzedany albo rezerwacja wygaśnie.
      </p>

      <Endpoint method="POST" path="/api/partner/v1/webhooks">
        <p>Rejestruje adres, na który wysyłamy zdarzenia.</p>
        <CodeBlock
          label="curl"
          code={`curl -X POST ${base}/api/partner/v1/webhooks \\
  -H "Authorization: Bearer $KLUCZ" \\
  -H "Content-Type: application/json" \\
  -d '{ "url": "https://partner.example.com/kino-webhook" }'`}
        />
        <Label>Odpowiedź 201</Label>
        <CodeBlock label="JSON" code={`{\n  "webhookId": "wh_...",\n  "secret": "whsec_..."\n}`} />
        <Note tone="warn">
          <p>
            <strong>Sekret pokazujemy tylko raz.</strong> Zapisz go od razu, np. w zmiennej środowiskowej. Bez niego
            nie sprawdzisz podpisu zdarzeń.
          </p>
        </Note>
        <p>
          Adres musi zaczynać się od <C>https://</C> i być publiczny. Adresy prywatne i lokalne odrzucamy. Jeden
          partner może mieć najwyżej 5 aktywnych adresów.
        </p>
        <Label>Odmowy</Label>
        <ul>
          <li>
            <C>400 VALIDATION</C>: adres nie jest <C>https://</C> albo jest prywatny lub lokalny.
          </li>
          <li>
            <C>409 WEBHOOK_LIMIT</C>: masz już 5 aktywnych adresów.
          </li>
        </ul>
      </Endpoint>

      <Endpoint method="DELETE" path="/api/partner/v1/webhooks/:id">
        <p>
          Wyłącza adres. Od tej chwili nic na niego nie wysyłamy, także zaległych ponowień.
        </p>
        <CodeBlock
          label="curl"
          code={`curl -X DELETE -H "Authorization: Bearer $KLUCZ" \\\n  ${base}/api/partner/v1/webhooks/wh_...`}
        />
        <Label>Odpowiedź 200</Label>
        <CodeBlock label="JSON" code={`{\n  "webhookId": "wh_...",\n  "active": false\n}`} />
        <Label>Odmowy</Label>
        <ul>
          <li>
            <C>404 NOT_FOUND</C>: nie ma takiego webhooka.
          </li>
        </ul>
      </Endpoint>

      <Sub>Jak wygląda zdarzenie</Sub>
      <p>
        Wysyłamy <C>POST</C> na Twój adres z nagłówkiem <C>Content-Type: application/json</C> i dwoma nagłówkami do
        podpisu: <C>X-Timestamp</C> (sekundy od epoki Unix) i <C>X-Signature</C>. Zdarzenia dotyczą tylko rezerwacji
        założonych Twoim kluczem, także tych z MCP.
      </p>
      <CodeBlock
        label="JSON"
        code={`{
  "id": "evt_...",
  "type": "ticket.purchased",
  "createdAt": "2026-12-10T16:38:12.000Z",
  "data": {
    "reservationId": "3f2b8c1e-7a4d-4e19-9c55-2d8e6f0a1b7c",
    "eventId": "nocny-pociag",
    "seatId": "F7",
    "code": "KP-ABCD-EFGH",
    "amount": 3200,
    "currency": "pln",
    "purchasedAt": "2026-12-10T16:38:11.000Z",
    "channel": "api"
  }
}`}
      />
      <Table label="Typy zdarzeń">
        <thead>
          <tr>
            <th scope="col">type</th>
            <th scope="col">Kiedy</th>
            <th scope="col">data</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td><C>ticket.purchased</C></td>
            <td>
              Bilet sprzedany: po <C>confirm</C> albo gdy klient zapłacił za miejsce zarezerwowane przez asystenta AI
            </td>
            <td>
              <C>reservationId</C>, <C>eventId</C>, <C>seatId</C>, <C>code</C>, <C>amount</C>,{" "}
              <C>currency: &quot;pln&quot;</C>, <C>purchasedAt</C>, <C>channel</C> (<C>api</C> albo <C>mcp</C>)
            </td>
          </tr>
          <tr>
            <td><C>reservation.expired</C></td>
            <td>Rezerwacja wygasła bez sprzedaży</td>
            <td>
              <C>reservationId</C>, <C>eventId</C>, <C>seatId</C>, <C>expiresAt</C>
            </td>
          </tr>
        </tbody>
      </Table>

      <Sub>Odpowiedź, ponowienia i kolejność</Sub>
      <p>
        Gdy przyjmiesz zdarzenie, odpowiedz dowolnym <C>2xx</C>. Jeśli odpowiesz czymś innym, przekierowaniem albo nie
        odpowiesz w 10 sekund, ponowimy wysyłkę. Odstępy rosną: około 1 min, 5 min, 15 min, 1 h, 3 h, 6 h i 12 h.
        Razem to do 8 prób w mniej więcej dobę, zawsze z tym samym <C>id</C> zdarzenia.
      </p>
      <ul>
        <li>
          Dostarczamy „co najmniej raz”. To samo zdarzenie może przyjść dwa razy, więc deduplikuj po <C>id</C>.
        </li>
        <li>
          Kolejność nie jest gwarantowana. Rezerwacja z MCP może dostać <C>reservation.expired</C>, a po nim{" "}
          <C>ticket.purchased</C>, jeśli klient zapłacił w ostatniej chwili. Wtedy obowiązuje{" "}
          <C>ticket.purchased</C>.
        </li>
        <li>Zdarzenie wychodzi zwykle po kilku sekundach od zmiany, najpóźniej po około minucie.</li>
      </ul>

      <Sub>Sprawdzanie podpisu</Sub>
      <p>
        <C>X-Signature</C> to HMAC-SHA256 z tekstu <C>X-Timestamp + &quot;.&quot; + surowe ciało</C>, liczony
        sekretem webhooka i zapisany szesnastkowo małymi literami. Tak samo Stripe podpisuje swoje zdarzenia.
        Na co uważać:
      </p>
      <ul>
        <li>Licz podpis z surowego ciała, zanim sparsujesz JSON. Po parsowaniu bajty mogą się różnić.</li>
        <li>Porównuj w stałym czasie, np. <C>timingSafeEqual</C>, nie zwykłym <C>===</C>.</li>
        <li>Odrzucaj znacznik czasu starszy niż 5 minut. To chroni przed powtórzeniem przechwyconego żądania.</li>
      </ul>
      <CodeBlock label="Node.js · verify.js" code={VERIFY} />
      <p>I przykład użycia w route handlerze Next.js:</p>
      <CodeBlock label="Next.js · route.js" code={ROUTE} />
      <p>
        Na początek nie musisz nic stawiać. Wygeneruj adres na{" "}
        <a href="https://webhook.site">
          webhook.site
        </a>
        , zarejestruj go i obejrzyj, co przychodzi.
      </p>
    </Section>
  );
}
