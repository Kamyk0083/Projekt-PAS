import { CodeBlock } from "./CodeBlock";
import { C, Endpoint, Label, Note, Section, Sub, Table } from "./parts";

// Rezerwacja, potwierdzenie sprzedaży i stan rezerwacji.

const RID = "3f2b8c1e-7a4d-4e19-9c55-2d8e6f0a1b7c";

export function SectionsReservations({ base }: { base: string }) {
  return (
    <>
      <Section id="rezerwacja" title="Rezerwacja">
        <Endpoint method="POST" path="/api/partner/v1/reservations">
          <p>
            Zakłada rezerwację fotela dla klienta. Trzymamy go 15 minut, do chwili z pola <C>expiresAt</C>. W tym
            czasie potwierdź sprzedaż, inaczej fotel wróci do puli.
          </p>
          <CodeBlock
            label="curl"
            code={`curl -X POST ${base}/api/partner/v1/reservations \\
  -H "Authorization: Bearer $KLUCZ" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: 9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d" \\
  -d '{
    "eventId": "nocny-pociag",
    "seatId": "F7",
    "customerName": "Anna Kowalska",
    "email": "anna.kowalska@example.com"
  }'`}
          />
          <Label>Odpowiedź 201</Label>
          <CodeBlock
            label="JSON"
            code={`{\n  "reservationId": "${RID}",\n  "expiresAt": "2026-12-10T16:45:00.000Z"\n}`}
          />
          <Label>Odmowy</Label>
          <ul>
            <li>
              <C>400 VALIDATION</C>: brakuje pola, e-mail albo fotel ma zły format, fotela nie ma w tej sali.
            </li>
            <li>
              <C>404 NOT_FOUND</C>: nie ma takiego seansu.
            </li>
            <li>
              <C>409 SEAT_TAKEN</C>: fotel jest zajęty.
            </li>
            <li>
              <C>409 EVENT_STARTED</C>: seans już się zaczął.
            </li>
          </ul>
          <p>
            Uwaga na wyprzedane seanse. Jeśli zwolni się w nich fotel, najpierw dostaje go osoba z naszej listy
            oczekujących. Ty wtedy zobaczysz <C>409 SEAT_TAKEN</C>, choć chwilę wcześniej fotel był wolny.
          </p>
        </Endpoint>

        <Sub>Idempotency-Key, czyli bezpieczne ponawianie</Sub>
        <p>
          Sieć czasem zawodzi w złym momencie: wysłałeś rezerwację, odpowiedź nie dotarła i nie wiesz, czy fotel jest
          Twój. Dlatego wysyłaj nagłówek <C>Idempotency-Key</C>. Jest opcjonalny i działa jak w API Stripe&rsquo;a.
        </p>
        <Table label="Jak działa Idempotency-Key">
          <thead>
            <tr>
              <th scope="col">Sytuacja</th>
              <th scope="col">Co dostajesz</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td>Ten sam klucz, te same parametry</td>
              <td>
                Tę samą odpowiedź co za pierwszym razem: ten sam status i ciało, plus nagłówek{" "}
                <C>Idempotent-Replayed: true</C>. Dotyczy też odmów <C>4xx</C>
              </td>
            </tr>
            <tr>
              <td>Ten sam klucz, inne parametry</td>
              <td>
                <C>422 IDEMPOTENCY_MISMATCH</C>
              </td>
            </tr>
            <tr>
              <td>Dwa równoległe żądania z tym samym kluczem</td>
              <td>
                Drugie czeka na wynik pierwszego do 3 sekund. Potem dostaje <C>409 IDEMPOTENCY_IN_PROGRESS</C>{" "}
                z <C>Retry-After</C>
              </td>
            </tr>
            <tr>
              <td>Pierwsza odpowiedź to <C>5xx</C></td>
              <td>
                Nie zapamiętujemy jej. Ponowienie z tym samym kluczem wykona żądanie jeszcze raz. To jedyna różnica
                względem Stripe&rsquo;a
              </td>
            </tr>
          </tbody>
        </Table>
        <p>
          Klucz to od 1 do 255 drukowalnych znaków ASCII. Najlepiej wygeneruj UUID v4. Klucze są osobne dla każdego
          partnera i ważne 24 godziny.
        </p>
        <p>
          Bez klucza też jest siatka bezpieczeństwa. Identyczne żądanie (ten sam seans, fotel, imię i e-mail) przy
          ważnej rezerwacji zwraca tę samą rezerwację, ze statusem <C>200</C> i nagłówkiem{" "}
          <C>Idempotent-Replayed: true</C>.
        </p>
      </Section>

      <Section id="potwierdzenie" title="Potwierdzenie sprzedaży">
        <Endpoint method="POST" path="/api/partner/v1/reservations/:id/confirm">
          <p>Zamienia rezerwację w sprzedany bilet i zwraca jego kod. Żądanie nie ma ciała.</p>
          <CodeBlock
            label="curl"
            code={`curl -X POST -H "Authorization: Bearer $KLUCZ" \\\n  ${base}/api/partner/v1/reservations/${RID}/confirm`}
          />
          <Label>Odpowiedź 200</Label>
          <CodeBlock label="JSON" code={`{\n  "code": "KP-ABCD-EFGH"\n}`} />
          <p>
            Potwierdzenie jest idempotentne. Ponowisz je, to dostaniesz ten sam kod i nagłówek{" "}
            <C>Idempotent-Replayed: true</C>.
          </p>
          <Label>Odmowy</Label>
          <ul>
            <li>
              <C>404 NOT_FOUND</C>: rezerwacja nie istnieje albo jest cudza.
            </li>
            <li>
              <C>409 CUSTOMER_PAYMENT_REQUIRED</C>: rezerwację założył asystent AI przez MCP. Taką opłaca klient
              linkiem do płatności, nie Ty.
            </li>
            <li>
              <C>410 RESERVATION_EXPIRED</C>: minęło 15 minut i fotel wrócił do puli.
            </li>
          </ul>
          <Note>
            <p>
              Nie wysyłamy klientowi maila z biletem. Kod biletu przekazujesz mu Ty.
            </p>
          </Note>
        </Endpoint>
      </Section>

      <Section id="stan-rezerwacji" title="Stan rezerwacji">
        <Endpoint method="GET" path="/api/partner/v1/reservations/:id">
          <p>Sprawdza, co się dzieje z rezerwacją.</p>
          <CodeBlock
            label="curl"
            code={`curl -H "Authorization: Bearer $KLUCZ" \\\n  ${base}/api/partner/v1/reservations/${RID}`}
          />
          <Label>Odpowiedź 200</Label>
          <CodeBlock
            label="JSON"
            code={`{\n  "status": "paid",\n  "expiresAt": "2026-12-10T16:45:00.000Z",\n  "code": "KP-ABCD-EFGH"\n}`}
          />
          <Table label="Wartości pola status">
            <thead>
              <tr>
                <th scope="col">status</th>
                <th scope="col">Znaczenie</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><C>held</C></td>
                <td>Fotel jest trzymany i czeka na potwierdzenie albo zapłatę</td>
              </tr>
              <tr>
                <td><C>paid</C></td>
                <td>Bilet sprzedany. Odpowiedź ma pole <C>code</C></td>
              </tr>
              <tr>
                <td><C>expired</C></td>
                <td>Rezerwacja wygasła, fotel wrócił do puli</td>
              </tr>
            </tbody>
          </Table>
          <Label>Odmowy</Label>
          <ul>
            <li>
              <C>404 NOT_FOUND</C>: rezerwacja nie istnieje albo jest cudza.
            </li>
          </ul>
        </Endpoint>
      </Section>
    </>
  );
}
