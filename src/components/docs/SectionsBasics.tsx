import { CodeBlock } from "./CodeBlock";
import { C, Endpoint, Label, Note, Section, Table } from "./parts";
import styles from "./Docs.module.css";

// Szybki start, autoryzacja, konwencja odpowiedzi i seanse.

const ERRORS: [string, string, React.ReactNode][] = [
  ["400", "VALIDATION", <>Zły JSON, brak pola, zły e-mail albo fotel, zły format <C>Idempotency-Key</C>, zły adres webhooka</>],
  ["401", "UNAUTHORIZED", "Brak klucza API albo zły klucz"],
  ["404", "NOT_FOUND", "Nie ma takiego seansu, rezerwacji (albo jest cudza), webhooka lub ścieżki"],
  ["409", "SEAT_TAKEN", "Fotel jest zajęty"],
  ["409", "EVENT_STARTED", "Seans już się zaczął"],
  ["409", "CUSTOMER_PAYMENT_REQUIRED", "Próba potwierdzenia rezerwacji założonej przez asystenta AI (MCP). Za taką rezerwację płaci klient, linkiem do płatności"],
  ["409", "IDEMPOTENCY_IN_PROGRESS", <>Pierwsze żądanie z tym kluczem idempotencji jeszcze trwa. Przychodzi z <C>Retry-After</C></>],
  ["409", "WEBHOOK_LIMIT", "Partner ma już 5 aktywnych adresów webhooków"],
  ["410", "RESERVATION_EXPIRED", "Rezerwacja wygasła, fotel wrócił do puli"],
  ["413", "PAYLOAD_TOO_LARGE", "Ciało żądania ma więcej niż 16 KB"],
  ["422", "IDEMPOTENCY_MISMATCH", <>Ten sam <C>Idempotency-Key</C>, ale inne parametry</>],
  ["429", "RATE_LIMITED", <>Przekroczony limit 60 żądań na minutę. Przychodzi z <C>Retry-After</C></>],
  ["503", "OVERLOADED", <>Chwilowe przeciążenie. Przychodzi z <C>Retry-After</C>, ponów później</>],
  ["503", "DEPENDENCY_UNAVAILABLE", <>Awaria usługi, od której zależymy. Przychodzi z <C>Retry-After</C>, ponów później</>],
];

const EVENT_FIELDS: [string, string, React.ReactNode][] = [
  ["id", "string", <>Identyfikator seansu, np. <C>nocny-pociag</C></>],
  ["film", "string", "Tytuł filmu"],
  ["title", "string", "Nazwa seansu na liście (film i wersja)"],
  ["genre", "string", "Gatunek"],
  ["durationMin", "number", "Długość filmu w minutach"],
  ["ageRating", "string", <>Kategoria wiekowa, np. <C>16+</C> albo <C>b.o.</C></>],
  ["language", "string", <>Wersja językowa, np. <C>PL</C>, <C>EN, napisy PL</C></>],
  ["startsAt", "string", "Początek seansu, ISO 8601 w UTC"],
  ["hall", "string", <>Sala, np. <C>Sala 1</C></>],
  ["layout", "object", <><C>{"{ rows, seatsPerRow, aisleAfter }"}</C>. Rzędy liczymy od A (w dużych salach A–H), miejsca od 1 (tam 1–10). <C>aisleAfter</C> mówi, za którym miejscem jest przejście, albo <C>null</C>. Służy tylko do rysowania sali</>],
  ["posterSeed", "string", "Ziarno plakatu, ten sam obrazek co na naszej stronie"],
  ["synopsis", "string", "Krótki opis filmu"],
  ["price", "number", "Cena jednego fotela w groszach: 3200 to 32 zł"],
];

export function SectionsBasics({ base }: { base: string }) {
  return (
    <>
      <Section id="szybki-start" title="Szybki start">
        <p>
          Przez to API sprzedajesz bilety Kina Pasaż u siebie: w porównywarce, w biurze podróży albo w asystencie AI.
          Każde żądanie podpisujesz kluczem API, który dostajesz od nas. Do testów mamy dwa konta partnerów,{" "}
          <C>partner-a</C> i <C>partner-b</C>, każde z własnym kluczem. Przydają się, gdy chcesz sprawdzić, że jeden
          partner nie widzi rezerwacji drugiego.
        </p>
        <p>
          Klucz wysyłasz w nagłówku <C>Authorization: Bearer &lt;klucz&gt;</C>. Tak samo w REST API i w serwerze MCP.
        </p>
        <CodeBlock
          label="curl"
          code={`export KLUCZ="kp_test_..."\n\ncurl -H "Authorization: Bearer $KLUCZ" ${base}/api/partner/v1/events`}
        />
        <p>Cała sprzedaż to cztery kroki:</p>
        <ol className={styles.steps}>
          <li>
            <span>
              Przeglądasz seanse i wolne fotele (<a href="#seanse">Seanse</a>).
            </span>
          </li>
          <li>
            <span>
              Rezerwujesz fotel dla klienta. Trzymamy go dla Ciebie 15 minut (<a href="#rezerwacja">Rezerwacja</a>).
            </span>
          </li>
          <li>
            <span>
              Potwierdzasz sprzedaż (<a href="#potwierdzenie">Potwierdzenie sprzedaży</a>).
            </span>
          </li>
          <li>
            <span>Dostajesz kod biletu, np. <C>KP-ABCD-EFGH</C>, i przekazujesz go klientowi.</span>
          </li>
        </ol>
        <Note>
          <p>
            Sprzedaż przez partnera nie przechodzi przez Stripe. Rozliczamy się z Tobą raz w miesiącu.
          </p>
        </Note>
      </Section>

      <Section id="autoryzacja" title="Autoryzacja i limity">
        <p>
          Bez klucza albo ze złym kluczem dostaniesz <C>401 UNAUTHORIZED</C> i nagłówek <C>WWW-Authenticate</C> ze
          schematem <C>Bearer</C>.
        </p>
        <p>
          Limit to <strong>60 żądań na minutę na klucz</strong>, w dowolnych 60 sekundach. REST API i MCP liczą się
          razem. Po przekroczeniu dostaniesz <C>429 RATE_LIMITED</C>. Nagłówek <C>Retry-After</C> mówi, ile sekund
          odczekać.
        </p>
        <Table label="Nagłówki odpowiedzi związane z limitem i autoryzacją">
          <thead>
            <tr>
              <th scope="col">Nagłówek</th>
              <th scope="col">Kiedy</th>
              <th scope="col">Co znaczy</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td><C>X-RateLimit-Limit: 60</C></td>
              <td>W każdej odpowiedzi</td>
              <td>Ile żądań możesz wysłać w ciągu minuty</td>
            </tr>
            <tr>
              <td><C>X-RateLimit-Remaining</C></td>
              <td>W każdej odpowiedzi</td>
              <td>Ile jeszcze zostało</td>
            </tr>
            <tr>
              <td><C>Retry-After</C></td>
              <td>Przy <C>429</C>, <C>503</C> i <C>409 IDEMPOTENCY_IN_PROGRESS</C></td>
              <td>Po ilu sekundach ponowić</td>
            </tr>
            <tr>
              <td><C>WWW-Authenticate</C></td>
              <td>Przy <C>401</C></td>
              <td>Schemat autoryzacji: <C>Bearer</C></td>
            </tr>
          </tbody>
        </Table>
        <p>
          Widzisz tylko swoje rezerwacje. Pytanie o cudzą kończy się tak samo jak pytanie o nieistniejącą:{" "}
          <C>404</C>.
        </p>
      </Section>

      <Section id="odpowiedzi" title="Konwencja odpowiedzi">
        <p>
          <C>2xx</C> to sukces. <C>4xx</C> to odmowa: popraw żądanie albo zmień plan, ponowienie bez zmian nic nie da.{" "}
          <C>5xx</C> to błąd po naszej stronie i takie żądanie możesz ponowić. Odmowa zawsze ma to samo ciało:
        </p>
        <CodeBlock
          label="JSON"
          code={`{\n  "error": {\n    "code": "SEAT_TAKEN",\n    "message": "..."\n  }\n}`}
        />
        <p>
          W kodzie sprawdzaj <C>code</C>. Pole <C>message</C> jest dla ludzi i jego treść może się zmienić.
        </p>
        <Table label="Kody błędów">
          <thead>
            <tr>
              <th scope="col">Status</th>
              <th scope="col">Kod</th>
              <th scope="col">Kiedy</th>
            </tr>
          </thead>
          <tbody>
            {ERRORS.map(([status, code, when]) => (
              <tr key={code}>
                <td className="mono">{status}</td>
                <td><C>{code}</C></td>
                <td>{when}</td>
              </tr>
            ))}
          </tbody>
        </Table>
      </Section>

      <Section id="seanse" title="Seanse">
        <Endpoint method="GET" path="/api/partner/v1/events">
          <p>
            Lista seansów w repertuarze. Zwraca to samo co publiczne <C>GET /api/events</C>.
          </p>
          <CodeBlock label="curl" code={`curl -H "Authorization: Bearer $KLUCZ" ${base}/api/partner/v1/events`} />
          <Label>Odpowiedź 200</Label>
          <CodeBlock
            label="JSON"
            code={`[
  {
    "id": "nocny-pociag",
    "film": "Nocny pociąg",
    "title": "Nocny pociąg",
    "genre": "Thriller",
    "durationMin": 112,
    "ageRating": "16+",
    "language": "PL",
    "startsAt": "2026-12-10T17:15:00.000Z",
    "hall": "Sala 1",
    "layout": { "rows": 8, "seatsPerRow": 10, "aisleAfter": 5 },
    "posterSeed": "kino-nocny-pociag",
    "synopsis": "Ostatni kurs z Gdyni do Zakopanego. Konduktorka zauważa, że jeden z pasażerów nie ma odbicia w szybie.",
    "price": 3200
  }
]`}
          />
          <Table label="Pola seansu">
            <thead>
              <tr>
                <th scope="col">Pole</th>
                <th scope="col">Typ</th>
                <th scope="col">Opis</th>
              </tr>
            </thead>
            <tbody>
              {EVENT_FIELDS.map(([field, type, desc]) => (
                <tr key={field}>
                  <td><C>{field}</C></td>
                  <td className="mono">{type}</td>
                  <td className={styles.wrap}>{desc}</td>
                </tr>
              ))}
            </tbody>
          </Table>
        </Endpoint>

        <Endpoint method="GET" path="/api/partner/v1/events/:id">
          <p>Jeden seans i zajęte fotele. Tego użyj, zanim pokażesz klientowi salę.</p>
          <CodeBlock
            label="curl"
            code={`curl -H "Authorization: Bearer $KLUCZ" ${base}/api/partner/v1/events/nocny-pociag`}
          />
          <Label>Odpowiedź 200</Label>
          <CodeBlock
            label="JSON"
            code={`{\n  "event": { "id": "nocny-pociag", "film": "Nocny pociąg", "price": 3200, ... },\n  "takenSeats": ["C4", "F7"],\n  "soldOut": false\n}`}
          />
          <p>
            Fotel zapisujemy jako rząd i numer: <C>F7</C> to rząd F, miejsce 7. W <C>takenSeats</C> są fotele
            kupione i te z ważną rezerwacją. <C>soldOut</C> ma wartość <C>true</C>, gdy wolnych miejsc już nie ma.
          </p>
          <Label>Odmowy</Label>
          <ul>
            <li>
              <C>404 NOT_FOUND</C>: nie ma takiego seansu.
            </li>
          </ul>
        </Endpoint>
      </Section>
    </>
  );
}
