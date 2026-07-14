import type { Metadata } from "next";
import { cookies } from "next/headers";
import "./globals.css";

export const metadata: Metadata = {
  title: "fin-integrity — incidents",
  description: "Payments ↔ ledger reconciliation incidents",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  const t = cookies().get("theme")?.value;
  const theme = t === "dark" || t === "light" ? t : undefined;
  return (
    <html lang="en" data-theme={theme}>
      <body>{children}</body>
    </html>
  );
}
