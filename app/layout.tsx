import "./globals.css";
import type { Metadata, Viewport } from "next";

export const metadata: Metadata = { title: "Personal agent", description: "Chores in a real browser, with you in the loop." };
export const viewport: Viewport = { width: "device-width", initialScale: 1, themeColor: "#ffffff" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
