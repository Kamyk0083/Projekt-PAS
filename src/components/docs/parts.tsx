import type { ReactNode } from "react";
import { Info, WarningCircle } from "@phosphor-icons/react/dist/ssr";
import styles from "./Docs.module.css";

// Drobne klocki strony z dokumentacją. Wszystko serwerowe; jedyny klient to CodeBlock i spis treści.

export function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section id={id} className={styles.section} aria-labelledby={`${id}-h`}>
      <h2 id={`${id}-h`}>
        <a href={`#${id}`} className={styles.anchor}>
          {title}
        </a>
      </h2>
      {children}
    </section>
  );
}

type Method = "GET" | "POST" | "DELETE";

export function Endpoint({ method, path, children }: { method: Method; path: string; children: ReactNode }) {
  return (
    <div className={styles.endpoint}>
      <h3 className={styles.endpointHead}>
        <span className={styles.method} data-method={method}>
          {method}
        </span>
        <code className={styles.path}>{path}</code>
      </h3>
      {children}
    </div>
  );
}

export function Sub({ children }: { children: ReactNode }) {
  return <h3 className={styles.sub}>{children}</h3>;
}

export function Table({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className={styles.tableWrap} role="region" aria-label={label} tabIndex={0}>
      <table className={styles.table}>{children}</table>
    </div>
  );
}

export function Note({ tone = "info", children }: { tone?: "info" | "warn"; children: ReactNode }) {
  const Icon = tone === "warn" ? WarningCircle : Info;
  return (
    <div className={styles.note} data-tone={tone}>
      <Icon size={18} weight="fill" className={styles.noteIcon} aria-hidden />
      <div>{children}</div>
    </div>
  );
}

// Krótka etykieta nad przykładem odpowiedzi albo listą odmów.
export function Label({ children }: { children: ReactNode }) {
  return <p className={styles.label}>{children}</p>;
}

export function C({ children }: { children: ReactNode }) {
  return <code className={styles.c}>{children}</code>;
}
