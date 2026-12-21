import type { Metadata } from "next";
import "./globals.css";
import "./chat.css";

export const metadata: Metadata = {
  title: "Genie — Food, figured out",
  description: "A warm, conversational food ordering assistant.",
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
