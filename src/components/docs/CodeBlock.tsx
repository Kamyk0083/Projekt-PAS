"use client";

import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "@phosphor-icons/react";
import styles from "./CodeBlock.module.css";

type Props = {
  code: string;
  // Co jest w bloku: "curl", "JSON", "Node.js". Trafia do nagłówka i do etykiety przycisku.
  label: string;
};

async function writeClipboard(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // Starsze przeglądarki albo brak uprawnień: kopiowanie przez ukryte pole tekstowe.
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  }
}

export function CodeBlock({ code, label }: Props) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  async function copy() {
    const ok = await writeClipboard(code);
    setState(ok ? "copied" : "failed");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setState("idle"), 2000);
  }

  return (
    <figure className={styles.block}>
      <figcaption className={styles.bar}>
        <span className={styles.label}>{label}</span>
        <button type="button" className={styles.copy} onClick={copy} aria-label={`Kopiuj kod: ${label}`}>
          {state === "copied" ? (
            <Check size={14} weight="bold" aria-hidden />
          ) : (
            <Copy size={14} aria-hidden />
          )}
          <span aria-hidden>{state === "copied" ? "Skopiowano" : "Kopiuj"}</span>
        </button>
        <span className="visually-hidden" aria-live="polite">
          {state === "copied" ? "Skopiowano" : state === "failed" ? "Nie udało się skopiować" : ""}
        </span>
      </figcaption>
      <pre className={styles.pre} tabIndex={0} aria-label={`Kod: ${label}`}>
        <code>{code}</code>
      </pre>
    </figure>
  );
}
