import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "PRMergePool — GitHub PR Merge-Verified Bounty Hub on GenLayer",
  description:
    "Autonomous GitHub Pull Request merge verification, anti-frontrun payout binding, co-author split payouts, and native GEN pull-payment ledger on GenLayer.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className="dark">
      <body className="min-h-screen bg-slate-950 text-slate-100 antialiased selection:bg-emerald-500/30">
        {children}
      </body>
    </html>
  );
}
