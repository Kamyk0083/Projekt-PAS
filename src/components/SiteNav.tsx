"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import styles from "./SiteHeader.module.css";

const LINKS = [
  { href: "/", label: "Repertuar", match: (p: string) => p === "/" || p.startsWith("/seanse") || p.startsWith("/rezerwacja") },
  { href: "/status", label: "Stan systemu", match: (p: string) => p.startsWith("/status") },
  { href: "/docs", label: "Dla partnerów", match: (p: string) => p.startsWith("/docs") },
];

// Nawigacja główna z zaznaczeniem bieżącej sekcji (aria-current dla czytników ekranu).
export function SiteNav() {
  const pathname = usePathname() ?? "/";
  return (
    <nav aria-label="Główna" className={styles.nav}>
      {LINKS.map((l) => (
        <Link key={l.href} href={l.href} aria-current={l.match(pathname) ? "page" : undefined}>
          {l.label}
        </Link>
      ))}
    </nav>
  );
}
