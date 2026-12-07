import type { Metadata } from "next";
import { Space_Grotesk, JetBrains_Mono } from "next/font/google";
import "./globals.css";

const spaceGrotesk = Space_Grotesk({
  subsets: ["latin"],
  weight: ["400", "500", "600", "700"],
  variable: "--font-sans",
  display: "swap",
});

const jetbrainsMono = JetBrains_Mono({
  subsets: ["latin"],
  weight: ["400", "500", "600"],
  variable: "--font-mono",
  display: "swap",
});

export const metadata: Metadata = {
  title: "PRMergePool | GitHub PR Merge Bounty Clearinghouse on GenLayer",
  description:
    "Trustless GitHub Pull Request merge verification, anti-frontrun payout binding, co-author split payouts, and native GEN pull-payment settlement on GenLayer.",
  icons: { icon: "/logo.svg" },
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en" className={`${spaceGrotesk.variable} ${jetbrainsMono.variable}`}>
      <body className="min-h-screen antialiased selection:bg-[#057a55]/15 selection:text-[#045d40]">
        {children}
      </body>
    </html>
  );
}
