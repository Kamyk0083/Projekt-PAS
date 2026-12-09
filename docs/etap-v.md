# Etap V — stan realizacji

Stan: **implementacja ukończona; testy lokalne przechodzą**. Dokument opisuje kod w repozytorium i oddziela go od czynności wdrożeniowych, których nie da się potwierdzić bez dostępu do środowiska produkcyjnego i partnerów.

## Zrealizowane

- **API partnera** pod `/api/partner/v1`: odczyt repertuaru, rezerwacja, potwierdzenie sprzedaży bez Stripe i odczyt własnej rezerwacji. Partnerzy są rozdzielani kluczem; cudza rezerwacja zwraca `404`.
- **Klucze i limit**: `Authorization: Bearer <klucz>`, wspólny limit 60 żądań/minutę na klucz dla API i MCP. Klucze są konfigurowane przez `PARTNER_KEYS`.
- **Idempotencja rezerwacji** przez `Idempotency-Key`.
- **Webhooki**: rejestracja i wyłączenie adresu, zdarzenia `ticket.purchased` i `reservation.expired`, podpis HMAC-SHA256 oraz ponawianie niedostarczonych zdarzeń.
- **MCP** pod `/api/mcp`: `search_events`, `get_seats`, `reserve_seat`, `get_reservation`. Rezerwacja przez MCP zwraca link do płatności; płaci użytkownik.
- **Zegar wygaśnięć partnera**: po utworzeniu rezerwacji przez API albo MCP timer planuje pracę na jej termin wygaśnięcia, aby webhook nie zależał od kolejnego żądania partnera.
- Dokumentacja kontraktu i przykłady integracji są dostępne w aplikacji pod `/docs`.

## Weryfikacja lokalna

- `npm test` — 112 testów przechodzi.
- `npm run typecheck` — przechodzi.
- `npm run build` — przechodzi.
- `tests/partner.test.ts` obejmuje autoryzację, izolację partnerów, limit, idempotencję, webhooki, MCP i planowanie wygaśnięcia.

## Pozostałe czynności przed testem zewnętrznym

To czynności konfiguracyjne i akceptacyjne, a nie brakujące endpointy:

1. Wygenerować dwa odrębne klucze testowe i skonfigurować `PARTNER_KEYS` w `.env.local` lub w zmiennych środowiskowych wdrożenia:

   ```powershell
   node scripts/partner-keys.mjs
   ```

   Skrypt wypisuje sekrety w terminalu. Nie dodawać ich do repozytorium, logów ani dokumentacji; przekazać je partnerom bezpiecznym kanałem. Wdrożenie bez `PARTNER_KEYS` odrzuci każde żądanie.

2. Na środowisku testowym ustawić bazę MongoDB obsługującą transakcje (`MONGODB_URI`) oraz poprawny adres aplikacji (`APP_URL`, albo konfigurację Vercel). Sprawdzić dostępność workera/timera.
3. Przetestować wdrożone API i MCP z kluczami partnera A i B, w tym brak dostępu partnera B do rezerwacji A. MCP można sprawdzić MCP Inspectorem; webhook wymaga publicznego adresu HTTPS, np. z webhook.site.
4. Potwierdzić odbiór obu typów zdarzeń, walidację podpisu po stronie odbiorcy i ścieżkę płatności użytkownika dla rezerwacji MCP.

Klucze nie zostały tu wygenerowane ani zapisane: wymagają przekazania poza repozytorium. Rzeczywistego wdrożenia i odbioru webhooków u partnera nie można potwierdzić testami lokalnymi.
