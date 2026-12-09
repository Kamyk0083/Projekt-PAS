import { after } from "next/server";
import { route, json } from "@/server/http";
import { config } from "@/server/config";
import { runTimerLoop, wakeTimer } from "@/server/timer";

// Zegar kolejki (etap IV): odpowiada od razu 202, a po odpowiedzi czeka na najbliższe
// wygaśnięcie fotela albo oferty i przesuwa kolejkę bez udziału klientów (src/server/timer.ts).
// Gdy kończy mu się czas funkcji, a terminy zostały, budzi swoje następne wywołanie.
export const maxDuration = 60;

const handler = route({ pool: "read" }, async (req) => {
  if (config.cronSecret && req.headers.get("authorization") !== `Bearer ${config.cronSecret}`) {
    return json({ error: "Brak uprawnień.", errorCode: "UNAUTHORIZED" }, { status: 401 });
  }
  after(async () => {
    const outcome = await runTimerLoop().catch((err) => {
      console.error("[timer] pętla nieudana", err instanceof Error ? err.message : err);
      return "idle" as const;
    });
    if (outcome === "continue") await wakeTimer();
  });
  return json({ started: true }, { status: 202 });
});

export const GET = handler;
export const POST = handler;
