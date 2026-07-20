import type { Metadata } from "next";
import { cookies } from "next/headers";
import { Hanken_Grotesk, Newsreader } from "next/font/google";
import "./globals.css";

// UI grotesque + editorial serif for titles — the identity lives here, not in
// the system stack (which reads as "no decision made").
const sans = Hanken_Grotesk({ subsets: ["latin"], variable: "--font-sans", display: "swap" });
const display = Newsreader({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-display",
  display: "swap",
  adjustFontFallback: false, // Newsreader has no metric-override data in next/font; skip it
});

export const metadata: Metadata = {
  title: "fin-integrity — incidents",
  description: "Payments ↔ ledger reconciliation incidents",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const t = cookies().get("theme")?.value;
  const theme = t === "dark" || t === "light" ? t : undefined;
  return (
    <html lang="en" data-theme={theme} className={`${sans.variable} ${display.variable}`}>
      <body>{children}</body>
    </html>
  );
}
