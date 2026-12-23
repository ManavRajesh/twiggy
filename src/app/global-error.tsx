"use client";

import "./globals.css";

export default function GlobalError({
  retry,
}: {
  error: Error & { digest?: string };
  retry: () => void;
}) {
  return (
    <html lang="en">
      <body>
        <main className="auth-page">
          <section className="auth-card">
            <span className="not-found-code">GENIE NEEDS A MOMENT</span>
            <h1 className="display">Something went wrong.</h1>
            <p>We couldn&apos;t load this page. Your information is safe.</p>
            <button className="button primary" onClick={() => retry()}>
              Try again
            </button>
          </section>
        </main>
      </body>
    </html>
  );
}
