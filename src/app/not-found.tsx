import Link from "next/link";
import type { Metadata } from "next";
import styles from "./status.module.css";

export const metadata: Metadata = { title: "Nie znaleziono" };

export default function NotFound() {
  return (
    <div className={`page ${styles.center}`}>
      <h1>Nie ma takiej strony</h1>
      <p>Ten seans lub ta rezerwacja nie istnieje. Może link jest niepełny?</p>
      <Link href="/" className="btn btn-primary">
        Zobacz repertuar
      </Link>
    </div>
  );
}
