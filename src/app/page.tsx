import Link from "next/link";

export default function HomePage() {
  return (
    <main className="landing shell">
      <nav className="landing-nav" aria-label="Primary">
        <Link className="brand" href="/" aria-label="Genie home"><span className="brand-mark">G</span>Genie</Link>
        <div className="nav-actions"><Link className="button ghost" href="/login">Log in</Link></div>
      </nav>
      <section className="landing-main">
        <div>
          <span className="eyebrow">Dinner decisions, solved</span>
          <h1 className="display">Tell us what sounds good.</h1>
          <p className="landing-copy">Genie finds food around you, remembers your diet and allergens, and keeps every order inside your budget.</p>
          <Link className="button primary" href="/chat" style={{ marginTop: 12, minHeight: 52, paddingInline: 24 }}>Try Genie <span aria-hidden="true">→</span></Link>
        </div>
        <div className="hero-card" aria-label="A bowl of colorful food">
          <div className="hero-bubble one">₹300 or less</div>
          <div className="hero-bubble two">Allergens checked</div>
          <div className="bowl" />
        </div>
      </section>
    </main>
  );
}
