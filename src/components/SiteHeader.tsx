import Link from "next/link";
import { FilmStrip } from "@phosphor-icons/react/dist/ssr";
import styles from "./SiteHeader.module.css";
import { SiteNav } from "./SiteNav";

export function SiteHeader() {
  return (
    <header className={styles.header}>
      <div className={styles.inner}>
        <Link href="/" className={styles.brand} aria-label="Kino Pasaż, repertuar">
          <FilmStrip size={22} weight="fill" className={styles.mark} aria-hidden />
          <span className={styles.brandText}>Kino Pasaż</span>
        </Link>
        <SiteNav />
      </div>
    </header>
  );
}
