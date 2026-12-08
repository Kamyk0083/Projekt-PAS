// Etap V: generuje dwa klucze testowe partnerów (partner-a, partner-b).
// Wynik wklej do PARTNER_KEYS (lokalnie .env.local, na Vercelu Settings > Environment Variables)
// i przekaż klucze partnerom bezpiecznym kanałem. Uruchomienie: node scripts/partner-keys.mjs
import { randomBytes } from "node:crypto";

const key = (name) => `kp_test_${name.replace(/[^a-z0-9]/gi, "")}_${randomBytes(24).toString("hex")}`;
const partners = process.argv.slice(2).length ? process.argv.slice(2) : ["partner-a", "partner-b"];
const pairs = partners.map((name) => [name, key(name)]);

for (const [name, k] of pairs) console.log(`${name}: ${k}`);
console.log(`\nPARTNER_KEYS=${pairs.map(([name, k]) => `${name}=${k}`).join(",")}`);
