"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";

export default function LoginPage() {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    const response = await fetch("/api/auth/login", {
      method: "POST", headers: { "Content-Type": "application/json" },
      credentials: "include",
      body: JSON.stringify({ email: String(form.get("email")), password: String(form.get("password")) }),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      setError(body?.error?.message || "We couldn't log you in.");
      setBusy(false);
      return;
    }
    router.push("/chat");
  }

  return (
    <main className="auth-page">
      <section className="auth-card">
        <Link className="brand" href="/"><span className="brand-mark">G</span> Genie</Link>
        <h1 className="display">Welcome back</h1>
        <p>Your usual table is ready.</p>
        <form className="form" onSubmit={handleSubmit}>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" required /></div>
          <div className="field"><label htmlFor="password">Password</label><input id="password" name="password" type="password" required /></div>
          <button className="button primary" disabled={busy}>{busy ? "Logging in..." : "Log in"}</button>
        </form>
        <p style={{ marginTop: 18 }}>New here? <Link className="text-link" href="/signup">Create an account</Link></p>
      </section>
    </main>
  );
}
