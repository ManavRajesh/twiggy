import Link from "next/link";

export default function NotFound() {
  return (
    <main className="auth-page">
      <section className="auth-card">
        <span className="not-found-code">404 · WRONG TABLE</span>
        <h1 className="display">This page isn&apos;t on the menu.</h1>
        <p>That link may be old, or the page may have moved.</p>
        <Link className="button primary" href="/">
          Back to Twiggy
        </Link>
      </section>
    </main>
  );
}
