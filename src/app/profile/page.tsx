"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { ALLERGENS, DIETS } from "@/core/data/schemas";
import { SUPPORTED_CITIES } from "@/core/domain/cities";

type Profile = {
  address: string;
  city: string;
  diet: string;
  allergens: string[];
  default_budget: number | null;
};

export default function ProfilePage() {
  const router = useRouter();
  const [profile, setProfile] = useState<Profile | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    fetch("/api/profile", { credentials: "include" }).then(async response => {
      if (response.status === 401) { router.replace("/login"); return; }
      if (!response.ok) throw new Error("Could not load profile");
      const body = await response.json();
      setProfile(body.profile);
    }).catch(() => setError("Could not load your profile."));
  }, [router]);

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!profile) return;
    setBusy(true);
    setError("");
    const form = new FormData(event.currentTarget);
    const payload = {
      address: String(form.get("address")),
      city: String(form.get("city")),
      diet: String(form.get("diet")),
      allergens: form.getAll("allergens").map(String),
      default_budget: form.get("budget") ? Number(form.get("budget")) : null,
    };
    const response = await fetch("/api/profile", {
      method: "PUT", credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const body = await response.json().catch(() => null);
      setError(body?.error?.message || "Could not save your profile.");
      setBusy(false);
      return;
    }
    setBusy(false);
    router.push("/chat");
  }

  if (!profile) return <main className="auth-page"><div className="auth-card">{error || "Loading your profile..."}</div></main>;

  return (
    <main className="auth-page">
      <section className="auth-card" style={{ width: "min(560px, 100%)" }}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <Link className="brand" href="/"><span className="brand-mark">G</span> Genie</Link>
          <Link className="button ghost" href="/chat">Back to chat</Link>
        </div>
        <h1 className="display">Your food profile</h1>
        <p>Genie uses these preferences for every search and order.</p>
        <form className="form" onSubmit={save}>
          {error && <div className="error-banner" role="alert">{error}</div>}
          <div className="field"><label htmlFor="address">Address</label><input id="address" name="address" defaultValue={profile.address} required /></div>
          <div className="two-fields">
            <div className="field"><label htmlFor="city">City</label><select id="city" name="city" defaultValue={profile.city}>{SUPPORTED_CITIES.map(city => <option key={city}>{city}</option>)}</select></div>
            <div className="field"><label htmlFor="diet">Diet</label><select id="diet" name="diet" defaultValue={profile.diet}>{DIETS.map(diet => <option key={diet}>{diet}</option>)}</select></div>
          </div>
          <fieldset className="field" style={{ border: 0, padding: 0 }}>
            <legend>Allergens to avoid</legend>
            <div className="check-grid">{ALLERGENS.map(allergen => (
              <label className="check-pill" key={allergen}>
                <input type="checkbox" name="allergens" value={allergen} defaultChecked={profile.allergens.includes(allergen)} />
                {allergen.replace("_", " ")}
              </label>
            ))}</div>
          </fieldset>
          <div className="field"><label htmlFor="budget">Default budget (₹)</label><input id="budget" name="budget" type="number" min="1" defaultValue={profile.default_budget ?? ""} /></div>
          <button className="button primary" disabled={busy}>{busy ? "Saving..." : "Save profile"}</button>
        </form>
      </section>
    </main>
  );
}
