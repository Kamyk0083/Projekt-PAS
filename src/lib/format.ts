const TZ = "Europe/Warsaw";

const timeFmt = new Intl.DateTimeFormat("pl-PL", { hour: "2-digit", minute: "2-digit", timeZone: TZ });
const dayFmt = new Intl.DateTimeFormat("pl-PL", { weekday: "long", day: "numeric", month: "long", timeZone: TZ });
const shortDayFmt = new Intl.DateTimeFormat("pl-PL", { weekday: "short", day: "numeric", month: "short", timeZone: TZ });
const keyFmt = new Intl.DateTimeFormat("en-CA", { timeZone: TZ });

export const formatTime = (iso: string) => timeFmt.format(new Date(iso));
export const formatDay = (iso: string) => dayFmt.format(new Date(iso));
export const formatShortDay = (iso: string) => shortDayFmt.format(new Date(iso));
export const dayKey = (iso: string | Date) => keyFmt.format(new Date(iso));

export function relativeDayLabel(iso: string, now = new Date()): string {
  const key = dayKey(iso);
  const today = dayKey(now);
  const tomorrow = dayKey(new Date(now.getTime() + 86_400_000));
  const full = formatDay(iso);
  if (key === today) return `Dziś, ${full}`;
  if (key === tomorrow) return `Jutro, ${full}`;
  return full.charAt(0).toUpperCase() + full.slice(1);
}

// Etykieta zakładki dnia w repertuarze: "Jutro" / "Pt." nad "6 lis".
const weekdayFmt = new Intl.DateTimeFormat("pl-PL", { weekday: "short", timeZone: TZ });
const dayMonthFmt = new Intl.DateTimeFormat("pl-PL", { day: "numeric", month: "short", timeZone: TZ });

export function dayTab(iso: string, now = new Date()): { weekday: string; date: string } {
  const key = dayKey(iso);
  const date = dayMonthFmt.format(new Date(iso));
  if (key === dayKey(now)) return { weekday: "Dziś", date };
  if (key === dayKey(new Date(now.getTime() + 86_400_000))) return { weekday: "Jutro", date };
  const wd = weekdayFmt.format(new Date(iso));
  return { weekday: wd.charAt(0).toUpperCase() + wd.slice(1), date };
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

export function formatDuration(min: number): string {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

/** Polska odmiana po liczebniku: 1 minutę, 2–4 minuty (bez 12–14), 5 minut. */
function plForm(n: number, one: string, few: string, many: string): string {
  if (n === 1) return one;
  const last = n % 10;
  const lastTwo = n % 100;
  return last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14) ? few : many;
}

/** Czas trzymania fotela słownie: "15 minut", "2 minuty", "30 sekund" (tryb testowy). */
export function holdLabel(ms: number): string {
  if (ms < 60_000) {
    const s = Math.max(1, Math.round(ms / 1000));
    return `${s} ${plForm(s, "sekundę", "sekundy", "sekund")}`;
  }
  const m = Math.round(ms / 60_000);
  return `${m} ${plForm(m, "minutę", "minuty", "minut")}`;
}

export function pluralSeats(n: number): string {
  if (n === 1) return "wolny fotel";
  const last = n % 10;
  const lastTwo = n % 100;
  if (last >= 2 && last <= 4 && !(lastTwo >= 12 && lastTwo <= 14)) return "wolne fotele";
  return "wolnych foteli";
}

export function posterUrl(seed: string, w = 480, h = 640) {
  return `https://picsum.photos/seed/${encodeURIComponent(seed)}/${w}/${h}`;
}

// Kwoty w API są w groszach (3200 = 32 zł). Pełne złote bez końcówki ",00".
const priceFmt = new Intl.NumberFormat("pl-PL", { style: "currency", currency: "PLN", minimumFractionDigits: 0, maximumFractionDigits: 2 });
export const formatPrice = (grosze: number) => priceFmt.format(grosze / 100);
