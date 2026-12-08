"use client";

import { useEffect, useState } from "react";
import { CaretDown } from "@phosphor-icons/react";
import styles from "./DocsToc.module.css";

export type TocItem = { id: string; label: string };

// Spis treści: na desktopie przyklejony z boku i podświetla bieżącą sekcję,
// na telefonie zwinięty w <details> nad treścią. Działa też bez JS (zwykłe kotwice).
export function DocsToc({ items }: { items: TocItem[] }) {
  const [active, setActive] = useState<string | null>(null);

  useEffect(() => {
    const sections = items
      .map((item) => document.getElementById(item.id))
      .filter((el): el is HTMLElement => el !== null);
    if (sections.length === 0) return;

    const visible = new Set<string>();
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) visible.add(entry.target.id);
          else visible.delete(entry.target.id);
        }
        const first = items.find((item) => visible.has(item.id));
        if (first) setActive(first.id);
      },
      // Pas od dołu nagłówka strony do ~40% wysokości okna.
      { rootMargin: "-72px 0px -60% 0px" },
    );
    sections.forEach((s) => observer.observe(s));
    return () => observer.disconnect();
  }, [items]);

  const list = (
    <ol className={styles.list}>
      {items.map((item) => (
        <li key={item.id}>
          <a
            href={`#${item.id}`}
            className={styles.link}
            aria-current={active === item.id ? "location" : undefined}
          >
            {item.label}
          </a>
        </li>
      ))}
    </ol>
  );

  return (
    <>
      <nav className={styles.desktop} aria-label="Spis treści">
        <p className={styles.title} aria-hidden>
          Na tej stronie
        </p>
        {list}
      </nav>
      <details className={styles.mobile}>
        <summary className={styles.summary}>
          Spis treści
          <CaretDown size={16} weight="bold" className={styles.caret} aria-hidden />
        </summary>
        <nav aria-label="Spis treści">{list}</nav>
      </details>
    </>
  );
}
