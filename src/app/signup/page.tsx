"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { SUPPORTED_CITIES } from "@/core/domain/cities";
import { ALLERGENS, DIETS } from "@/core/data/schemas";

export default function SignupPage() {
  const router = useRouter();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    const payload = {
      name: String(form.get("name")),
      email: String(form.get("email")),
      password: String(form.get("password")),
      city: String(form.get("city")),
      address: String(form.get("address") || ""),
      diet: String(form.get("diet")),
      allergens: form.getAll("allergens").map(String),
      default_budget: form.get("budget") ? Number(form.get("budget")) : null,
    };
    const response = await fetch("/api/auth/signup", {
      method: "POST", headers: { "Content-Type": "application/json" },
      credentials: "include", body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      setError(body?.error?.message || "We couldn't create your account.");
      setBusy(false);
      return;
    }
    router.push("/profile");
  }

  return (
    <main className="auth-page">
      <section className="auth-card">
        <Link className="brand" href="/"><span className="brand-mark">G</span> Genie</Link>
        <h1 className="display">Set your table</h1>
        <p>Create an account. You can fine-tune preferences next.</p>
        <form className="form" onSubmit={submit}>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <div className="field"><label htmlFor="name">Name</label><input id="name" name="name" required /></div>
          <div className="field"><label htmlFor="email">Email</label><input id="email" name="email" type="email" required /></div>
          <div className="field"><label htmlFor="password">Password</label><input id="password" name="password" type="password" minLength={8} required /></div>
          <div className="two-fields">
            <div className="field"><label htmlFor="city">City</label><select id="city" name="city">{SUPPORTED_CITIES.map(city => <option key={city}>{city}</option>)}</select></div>
            <div className="field"><label htmlFor="diet">Diet</label><select id="diet" name="diet">{DIETS.map(diet => <option key={diet}>{diet}</option>)}</select></div>
          </div>
          <div className="field"><label htmlFor="address">Delivery address</label><input id="address" name="address" placeholder="Street, area, landmark" /></div>
          <fieldset className="field" style={{ border: 0, padding: 0 }}>
            <legend>Allergens to avoid</legend>
            <div className="check-grid">{ALLERGENS.map(allergen => <label className="check-pill" key={allergen}><input type="checkbox" name="allergens" value={allergen} />{allergen.replace("_", " ")}</label>)}</div>
          </fieldset>
          <div className="field"><label htmlFor="budget">Default budget (₹)</label><input id="budget" name="budget" type="number" min="1" /></div>
          <button className="button primary" disabled={busy}>{busy ? "Creating..." : "Create account"}</button>
        </form>
        <p style={{ marginTop: 18 }}>Already have an account? <Link className="text-link" href="/login">Log in</Link></p>
      </section>
    </main>
  );
}
