import { z } from "zod";

// Domyślne komunikaty walidacji po polsku (API publiczne, API partnerów i MCP),
// żeby odpowiedź nie mieszała języków: "customerName: Nieprawidłowe dane wejściowe...".
// Własne komunikaty w schematach (np. "Podaj imię") mają pierwszeństwo.
z.config(z.locales.pl());

export { z };
