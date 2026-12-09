import { createMcpHandler } from "mcp-handler";
import { z } from "../zod";
import { config } from "../config";
import { toAppError } from "../errors";
import { eventDetails, freeSeats, getEventDoc, listEvents, takenCounts } from "../events";
import { parseReservationInput, reserve } from "../reservations";
import { advanceWaitlist, logAdvanceError } from "../waitlist";
import { kickWorker } from "../worker";
import { ensureTimer } from "../timer";
import { dayKey, formatPrice, holdLabel } from "@/lib/format";
import { seatLabel, totalSeats } from "@/lib/hall";
import { ownedReservation, paymentUrlFor, statusOf } from "./reservations";

// Etap V, karta C: serwer MCP dla asystentów AI. Te same operacje co API partnera (karta A),
// na tej samej logice: rezerwacja to `reserve()` z właścicielem `{ partnerId, channel: "mcp" }`.
// Asystent nie płaci: dostaje `paymentUrl` i przekazuje go użytkownikowi.

const whenFmt = new Intl.DateTimeFormat("pl-PL", {
  weekday: "long",
  day: "numeric",
  month: "long",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "Europe/Warsaw",
});

// Godzina wygaśnięcia blokady: "01:08" (czas warszawski), bez dnia tygodnia w mianowniku.
const timeFmt = new Intl.DateTimeFormat("pl-PL", { hour: "2-digit", minute: "2-digit", timeZone: "Europe/Warsaw" });

type ToolResult = {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const ok = (summary: string, data: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: `${summary}\n\n${JSON.stringify(data, null, 2)}` }],
  structuredContent: data,
});

// Odmowy (zajęty fotel, wygasła rezerwacja...) to wynik narzędzia z isError, nie błąd protokołu:
// asystent widzi powód i może zaproponować inny fotel.
async function guarded(fn: () => Promise<ToolResult>): Promise<ToolResult> {
  try {
    return await fn();
  } catch (err) {
    const e = toAppError(err);
    return {
      content: [{ type: "text", text: `Błąd ${e.code}: ${e.message}` }],
      structuredContent: { error: { code: e.code, message: e.message } },
      isError: true,
    };
  }
}

export function buildPartnerMcpHandler(partnerId: string) {
  return createMcpHandler(
    (server) => {
      server.registerTool(
        "search_events",
        {
          title: "Szukaj seansów",
          description:
            "Wyszukuje seanse w Kinie Pasaż. Filtruje po tytule filmu (fragment, bez wielkości liter) i po dniu " +
            "(YYYY-MM-DD, czas warszawski). Zwraca eventId potrzebne do get_seats i reserve_seat, godzinę, salę, " +
            "cenę i liczbę wolnych miejsc.",
          inputSchema: z.object({
            query: z.string().trim().max(100).optional().describe("Fragment tytułu filmu, np. „Diuna”."),
            date: z
              .string()
              .regex(/^\d{4}-\d{2}-\d{2}$/, "Data w formacie YYYY-MM-DD.")
              .optional()
              .describe("Dzień seansu w formacie YYYY-MM-DD (czas warszawski)."),
            onlyAvailable: z.boolean().optional().describe("Tylko seanse z wolnymi miejscami (domyślnie true)."),
          }),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ query, date, onlyAvailable }) =>
          guarded(async () => {
            const [events, taken] = await Promise.all([listEvents(), takenCounts()]);
            const now = Date.now();
            const needle = query?.toLowerCase();
            const results = events
              .filter((e) => new Date(e.startsAt).getTime() > now)
              .filter((e) => !needle || `${e.film} ${e.title}`.toLowerCase().includes(needle))
              .filter((e) => !date || dayKey(e.startsAt) === date)
              .map((e) => {
                const free = totalSeats(e.layout) - (taken[e.id] ?? 0);
                return {
                  eventId: e.id,
                  film: e.film,
                  title: e.title,
                  startsAt: e.startsAt,
                  startsAtLocal: whenFmt.format(new Date(e.startsAt)),
                  hall: e.hall,
                  language: e.language,
                  ageRating: e.ageRating,
                  durationMin: e.durationMin,
                  price: e.price,
                  priceLabel: formatPrice(e.price),
                  freeSeats: Math.max(0, free),
                };
              })
              .filter((e) => onlyAvailable === false || e.freeSeats > 0)
              .slice(0, 25);
            const summary = results.length
              ? `Znalezione seanse: ${results.length}.`
              : "Brak seansów spełniających kryteria (sprawdź datę albo tytuł).";
            return ok(summary, { events: results });
          }),
      );

      server.registerTool(
        "get_seats",
        {
          title: "Wolne miejsca na seansie",
          description:
            "Zwraca wolne fotele seansu (np. „F7”: rząd F, miejsce 7; rząd A jest najbliżej ekranu) oraz cenę. " +
            "Fotel z tej listy można zarezerwować narzędziem reserve_seat.",
          inputSchema: z.object({
            eventId: z.string().trim().min(1).max(100).describe("eventId z search_events."),
          }),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ eventId }) =>
          guarded(async () => {
            // Jak mapa sali w sklepie: kolejka oczekujących dogania stan przed policzeniem wolnych.
            const advanced = await advanceWaitlist(eventId).catch((err) => (logAdvanceError(err), null));
            if (advanced?.offered) kickWorker();
            const doc = await getEventDoc(eventId);
            const details = await eventDetails(eventId);
            const free = freeSeats(doc, details.takenSeats);
            return ok(
              free.length
                ? `Wolnych miejsc: ${free.length} z ${totalSeats(doc.layout)}. Cena: ${formatPrice(doc.price)}.`
                : "Seans jest wyprzedany.",
              {
                eventId,
                film: doc.film,
                startsAt: doc.startsAt.toISOString(),
                startsAtLocal: whenFmt.format(doc.startsAt),
                hall: doc.hall,
                price: doc.price,
                priceLabel: formatPrice(doc.price),
                rows: doc.layout.rows,
                seatsPerRow: doc.layout.seatsPerRow,
                soldOut: details.soldOut,
                freeSeats: free,
              },
            );
          }),
      );

      server.registerTool(
        "reserve_seat",
        {
          title: "Zarezerwuj miejsce",
          description:
            `Rezerwuje fotel dla użytkownika na ${holdLabel(config.reservationTtlMs)}. Asystent NIE płaci: zwraca paymentUrl, który trzeba ` +
            "przekazać użytkownikowi, żeby zapłacił w przeglądarce przed expiresAt. Bez zapłaty rezerwacja przepada.",
          inputSchema: z.object({
            eventId: z.string().trim().min(1).max(100).describe("eventId z search_events."),
            seatId: z.string().trim().min(2).max(10).describe("Fotel z get_seats, np. „F7”."),
            customerName: z.string().trim().min(2).max(80).describe("Imię użytkownika."),
            email: z.string().trim().max(200).describe("E-mail użytkownika: tam pójdzie bilet po zapłacie."),
          }),
          annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
        },
        async (args) =>
          guarded(async () => {
            const input = parseReservationInput(args);
            const advanced = await advanceWaitlist(input.eventId).catch((err) => (logAdvanceError(err), null));
            if (advanced?.offered) kickWorker();
            const { reservationId, expiresAt, amount } = await reserve(input, undefined, { partnerId, channel: "mcp" });
            ensureTimer();
            const paymentUrl = paymentUrlFor(reservationId);
            return ok(
              `Zarezerwowano ${seatLabel(input.seatId)}. Miejsce czeka na zapłatę do ${timeFmt.format(new Date(expiresAt))}. ` +
                `Przekaż użytkownikowi link do zapłaty (${formatPrice(amount)}): ${paymentUrl}`,
              { reservationId, expiresAt, paymentUrl, amount, priceLabel: formatPrice(amount), seatId: input.seatId },
            );
          }),
      );

      server.registerTool(
        "get_reservation",
        {
          title: "Stan rezerwacji",
          description:
            "Sprawdza rezerwację założoną przez reserve_seat: status held (czeka na zapłatę), paid (opłacona, jest " +
            "kod biletu) albo expired (przepadła, fotel wrócił do puli).",
          inputSchema: z.object({
            reservationId: z.string().trim().min(1).max(100).describe("reservationId z reserve_seat."),
          }),
          annotations: { readOnlyHint: true, openWorldHint: false },
        },
        async ({ reservationId }) =>
          guarded(async () => {
            const doc = await ownedReservation(partnerId, reservationId);
            const status = statusOf(doc);
            const data = {
              reservationId: doc._id,
              status,
              expiresAt: doc.expiresAt.toISOString(),
              eventId: doc.eventId,
              seatId: doc.seatId,
              amount: doc.amount,
              ...(status === "paid" && doc.code ? { code: doc.code } : {}),
              ...(status === "held" ? { paymentUrl: paymentUrlFor(doc._id) } : {}),
            };
            const summary =
              status === "paid"
                ? `Opłacona. Kod biletu: ${doc.code}.`
                : status === "held"
                  ? `Czeka na zapłatę do ${whenFmt.format(doc.expiresAt)}: ${paymentUrlFor(doc._id)}`
                  : "Rezerwacja wygasła, fotel wrócił do puli.";
            kickWorker(10_000);
            return ok(summary, data);
          }),
      );
    },
    {
      serverInfo: { name: "kino-pasaz", version: "5.0.0" },
      instructions:
        "Kino Pasaż: repertuar i rezerwacja miejsc. Kolejność: search_events -> get_seats -> reserve_seat. " +
        "Płatności nie da się wykonać przez MCP: przekaż użytkownikowi paymentUrl z reserve_seat.",
    },
  );
}
