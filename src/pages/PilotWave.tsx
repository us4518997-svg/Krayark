import React, { useEffect, useMemo, useState } from "react";
import { useParams, useSearchParams } from "react-router-dom";
import { supabase } from "../lib/supabase"; // Keep your working path if different

interface WaveTier {
  min_spots: number;
  discount_pct: number;
}

interface PilotWaveData {
  slug: string;
  brand_name: string;
  product_name: string;
  mrp: number;
  image_url: string | null;
  store_checkout_url: string | null;
  tiers: WaveTier[];
  status: "live" | "ended";
  is_demo: boolean;
  ends_at: string;
  spots_locked: number;
  unlocked_discount_pct: number;
  next_tier: WaveTier | null;
  unlocked_coupon_code: string | null;
}

interface JoinResponse {
  success: boolean;
  already_joined: boolean;
  referral_code: string;
  spots_locked: number;
  unlocked_discount_pct: number;
}

function formatCountdown(endsAt: string, nowMs: number): string {
  const diff = Math.max(0, new Date(endsAt).getTime() - nowMs);
  if (diff <= 0) return "Ended";
  const totalSec = Math.floor(diff / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (days > 0) return `${days}d ${hours}h ${mins}m`;
  return `${String(hours).padStart(2, "0")}:${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export default function PilotWave() {
  const { slug = "demo-nocturne-oud" } = useParams<{ slug: string }>();
  const [searchParams] = useSearchParams();
  const referredBy = searchParams.get("ref") || null;

  const [wave, setWave] = useState<PilotWaveData | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [email, setEmail] = useState("");
  const [handle, setHandle] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [joined, setJoined] = useState<JoinResponse | null>(null);
  const [copied, setCopied] = useState<"ref" | "coupon" | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    const id = window.setInterval(() => setNowMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, []);

  useEffect(() => {
    let active = true;
    async function loadWave() {
      setLoading(true);
      setLoadError(null);
      const { data, error } = await supabase.rpc("get_pilot_wave_public", {
        p_slug: slug,
      });
      if (!active) return;
      if (error || !data) {
        setLoadError(error?.message || "Wave not found.");
        setWave(null);
      } else {
        setWave(data as PilotWaveData);
      }
      setLoading(false);
    }
    loadWave();
    return () => {
      active = false;
    };
  }, [slug]);

  const sortedTiers = useMemo(() => {
    if (!wave?.tiers) return [];
    return [...wave.tiers].sort((a, b) => a.min_spots - b.min_spots);
  }, [wave]);

  const maxSpots = sortedTiers.length > 0 ? sortedTiers[sortedTiers.length - 1].min_spots : 1;
  const maxDiscount = sortedTiers.length > 0 ? sortedTiers[sortedTiers.length - 1].discount_pct : 0;

  async function handleJoin(e: React.FormEvent) {
    e.preventDefault();
    if (!wave) return;
    setSubmitting(true);
    setSubmitError(null);

    const { data, error } = await supabase.rpc("join_pilot_wave", {
      p_slug: wave.slug,
      p_email: email.trim(),
      p_handle: handle.trim() || null,
      p_referred_by: referredBy,
    });

    if (error || !data) {
      setSubmitError(error?.message || "Could not lock your spot. Try again.");
      setSubmitting(false);
      return;
    }

    const res = data as JoinResponse;
    setJoined(res);
    setWave((prev) => {
      if (!prev) return prev;
      const next =
        [...prev.tiers]
          .sort((a, b) => a.min_spots - b.min_spots)
          .find((t) => t.min_spots > res.spots_locked) ?? null;
      return {
        ...prev,
        spots_locked: res.spots_locked,
        unlocked_discount_pct: res.unlocked_discount_pct,
        next_tier: next,
      };
    });
    setSubmitting(false);
  }

  function copyText(text: string, type: "ref" | "coupon") {
    navigator.clipboard.writeText(text);
    setCopied(type);
    window.setTimeout(() => setCopied(null), 2000);
  }

  if (loading) {
    return (
      <div
        className="min-h-screen flex items-center justify-center p-6"
        style={{ backgroundColor: "#F7F6F3", color: "#18181B" }}
      >
        <div
          className="text-sm tracking-widest uppercase animate-pulse"
          style={{ color: "#71717A" }}
        >
          Loading Syndicate Wave...
        </div>
      </div>
    );
  }

  if (loadError || !wave) {
    return (
      <div
        className="min-h-screen flex flex-col items-center justify-center p-6 text-center"
        style={{ backgroundColor: "#F7F6F3", color: "#18181B" }}
      >
        <p className="text-xs uppercase tracking-[0.25em] mb-2" style={{ color: "#71717A" }}>
          KRAYARK
        </p>
        <h1 className="text-2xl font-semibold mb-2" style={{ color: "#111111" }}>
          Wave Not Available
        </h1>
        <p className="text-sm max-w-sm" style={{ color: "#52525B" }}>
          {loadError || "This wave link is invalid or closed."}
        </p>
      </div>
    );
  }

  const progressPct = Math.min(100, Math.round((wave.spots_locked / Math.max(1, maxSpots)) * 100));
  const currentPrice = Math.round(wave.mrp * (1 - wave.unlocked_discount_pct / 100));
  const maxTierPrice = Math.round(wave.mrp * (1 - maxDiscount / 100));
  const spotsToNext = wave.next_tier ? Math.max(0, wave.next_tier.min_spots - wave.spots_locked) : 0;
  const shareUrl = joined ? `${window.location.origin}/pilot/${wave.slug}?ref=${joined.referral_code}` : "";

  return (
    <div className="min-h-screen" style={{ backgroundColor: "#F7F6F3", color: "#18181B" }}>
      <header
        className="border-b px-5 py-4"
        style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
      >
        <div className="max-w-2xl mx-auto flex items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <span
              className="text-sm font-bold tracking-[0.25em] uppercase"
              style={{ color: "#111111" }}
            >
              KRAYARK
            </span>
            <span
              className="text-[11px] font-medium px-2.5 py-0.5 rounded-full border"
              style={{
                backgroundColor: "#FEF3C7",
                borderColor: "#F59E0B",
                color: "#92400E",
              }}
            >
              {wave.is_demo ? "Interactive Demo" : "Syndicate Wave"}
            </span>
          </div>
          <div className="text-xs font-mono font-medium" style={{ color: "#52525B" }}>
            {wave.status === "ended" ? "WAVE CLOSED" : `ENDS IN ${formatCountdown(wave.ends_at, nowMs)}`}
          </div>
        </div>
      </header>

      <main className="max-w-2xl mx-auto px-5 py-7 space-y-5">
        {/* Product & Pricing Card */}
        <section
          className="rounded-2xl border overflow-hidden shadow-sm"
          style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
        >
          {wave.image_url ? (
            <img
              src={wave.image_url}
              alt={wave.product_name}
              className="w-full h-64 object-cover border-b"
              style={{ borderColor: "#E4E4E7" }}
            />
          ) : (
            <div
              className="h-44 border-b flex flex-col items-center justify-center p-6 text-center"
              style={{
                background: "linear-gradient(135deg, #18181B 0%, #27272A 60%, #451A03 100%)",
                borderColor: "#E4E4E7",
              }}
            >
              <span
                className="text-[11px] uppercase tracking-[0.3em] mb-2 font-medium"
                style={{ color: "#FCD34D" }}
              >
                {wave.brand_name}
              </span>
              <span
                className="text-2xl sm:text-3xl font-light tracking-wide"
                style={{ color: "#FAFAFA" }}
              >
                {wave.product_name.replace(" (Demo Wave)", "")}
              </span>
            </div>
          )}

          <div className="p-6 space-y-5">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p
                  className="text-xs uppercase tracking-[0.2em] font-medium"
                  style={{ color: "#71717A" }}
                >
                  {wave.brand_name}
                </p>
                <h1 className="text-xl sm:text-2xl font-semibold mt-1" style={{ color: "#111111" }}>
                  {wave.product_name}
                </h1>
              </div>

              <div className="text-right">
                <div className="text-xs font-medium" style={{ color: "#71717A" }}>
                  {wave.unlocked_discount_pct > 0 ? "Unlocked Price" : "MRP"}
                </div>
                <div className="flex items-baseline gap-2 justify-end">
                  <span className="text-2xl font-bold" style={{ color: "#111111" }}>
                    ₹{currentPrice.toLocaleString("en-IN")}
                  </span>
                  {wave.unlocked_discount_pct > 0 && (
                    <span className="text-sm line-through" style={{ color: "#A1A1AA" }}>
                      ₹{wave.mrp.toLocaleString("en-IN")}
                    </span>
                  )}
                </div>
                {maxDiscount > 0 && (
                  <p className="text-xs font-medium mt-0.5" style={{ color: "#059669" }}>
                    Down to ₹{maxTierPrice.toLocaleString("en-IN")} at {maxSpots} spots ({maxDiscount}% off)
                  </p>
                )}
              </div>
            </div>

            {/* Live Tier Progress */}
            <div className="space-y-3 pt-4 border-t" style={{ borderColor: "#F4F4F5" }}>
              <div className="flex items-center justify-between text-sm">
                <span className="font-medium" style={{ color: "#18181B" }}>
                  <span className="font-bold" style={{ color: "#B45309" }}>
                    {wave.spots_locked}
                  </span>{" "}
                  / {maxSpots} spots locked
                </span>
                <span className="text-xs font-medium" style={{ color: "#52525B" }}>
                  {wave.next_tier
                    ? `${spotsToNext} more to unlock ${wave.next_tier.discount_pct}% off`
                    : "Max tier unlocked"}
                </span>
              </div>

              <div
                className="w-full h-2.5 rounded-full overflow-hidden"
                style={{ backgroundColor: "#E4E4E7" }}
              >
                <div
                  className="h-full rounded-full transition-all duration-500"
                  style={{
                    width: `${Math.max(progressPct, wave.spots_locked > 0 ? 5 : 0)}%`,
                    background: "linear-gradient(90deg, #D97706 0%, #059669 100%)",
                  }}
                />
              </div>

              <div className="grid grid-cols-3 gap-2.5 pt-1">
                {sortedTiers.map((tier) => {
                  const unlocked = wave.spots_locked >= tier.min_spots;
                  return (
                    <div
                      key={tier.min_spots}
                      className="rounded-xl border p-3 text-center transition"
                      style={
                        unlocked
                          ? {
                              backgroundColor: "#ECFDF5",
                              borderColor: "#10B981",
                              color: "#065F46",
                            }
                          : {
                              backgroundColor: "#FAFAFA",
                              borderColor: "#E4E4E7",
                              color: "#18181B",
                            }
                      }
                    >
                      <div className="text-base font-bold">{tier.discount_pct}% OFF</div>
                      <div
                        className="text-[11px] mt-0.5 font-medium"
                        style={{ color: unlocked ? "#047857" : "#71717A" }}
                      >
                        {tier.min_spots} spots {unlocked ? "• Unlocked" : ""}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </section>

        {/* Action Card: Ended Coupon vs Join Form vs Referral Confirmation */}
        <section
          className="rounded-2xl border p-6 shadow-sm"
          style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
        >
          {wave.status === "ended" ? (
            <div className="space-y-4 text-center">
              <h2 className="text-lg font-semibold" style={{ color: "#111111" }}>
                This Syndicate Wave Has Ended
              </h2>
              {wave.unlocked_coupon_code ? (
                <>
                  <p className="text-sm" style={{ color: "#52525B" }}>
                    Final unlocked discount:{" "}
                    <strong style={{ color: "#059669" }}>{wave.unlocked_discount_pct}% OFF</strong>{" "}
                    (prepaid orders only on {wave.brand_name}&apos;s official store).
                  </p>
                  <div className="flex items-center justify-center gap-2">
                    <code
                      className="px-4 py-2.5 rounded-xl border font-mono text-base font-semibold tracking-wider"
                      style={{
                        backgroundColor: "#FEF3C7",
                        borderColor: "#F59E0B",
                        color: "#92400E",
                      }}
                    >
                      {wave.unlocked_coupon_code}
                    </code>
                    <button
                      type="button"
                      onClick={() => copyText(wave.unlocked_coupon_code!, "coupon")}
                      className="px-4 py-2.5 rounded-xl text-sm font-medium cursor-pointer"
                      style={{ backgroundColor: "#18181B", color: "#FFFFFF" }}
                    >
                      {copied === "coupon" ? "Copied" : "Copy"}
                    </button>
                  </div>
                  {wave.store_checkout_url && (
                    <a
                      href={wave.store_checkout_url}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-block w-full sm:w-auto px-6 py-3 rounded-xl font-semibold text-sm transition"
                      style={{ backgroundColor: "#111111", color: "#FFFFFF" }}
                    >
                      Redeem on {wave.brand_name} Store →
                    </a>
                  )}
                </>
              ) : (
                <p className="text-sm" style={{ color: "#52525B" }}>
                  Final tier code is being issued to all locked-in buyers via email.
                </p>
              )}
            </div>
          ) : joined ? (
            <div className="space-y-4">
              <div className="flex items-center gap-2 text-sm font-semibold" style={{ color: "#059669" }}>
                <span>●</span>
                <span>
                  {joined.already_joined
                    ? "Your spot is already locked in"
                    : "Spot locked — ₹0 charged today"}
                </span>
              </div>
              <p className="text-sm" style={{ color: "#3F3F46" }}>
                When the timer hits zero, you&apos;ll receive the unlocked prepaid checkout code to buy
                directly on <strong style={{ color: "#111111" }}>{wave.brand_name}&apos;s website</strong>.
              </p>

              <div
                className="rounded-xl border p-4 space-y-2.5"
                style={{ backgroundColor: "#FAFAFA", borderColor: "#E4E4E7" }}
              >
                <div
                  className="text-xs uppercase tracking-wider font-semibold"
                  style={{ color: "#52525B" }}
                >
                  Push the wave to {maxDiscount}% off — share your link
                </div>
                <div className="flex gap-2">
                  <input
                    readOnly
                    value={shareUrl}
                    className="flex-1 border rounded-lg px-3 py-2 text-xs font-mono outline-none"
                    style={{
                      backgroundColor: "#FFFFFF",
                      borderColor: "#D4D4D8",
                      color: "#18181B",
                    }}
                  />
                  <button
                    type="button"
                    onClick={() => copyText(shareUrl, "ref")}
                    className="px-4 py-2 rounded-lg text-xs font-semibold shrink-0 cursor-pointer"
                    style={{ backgroundColor: "#111111", color: "#FFFFFF" }}
                  >
                    {copied === "ref" ? "Copied!" : "Copy Link"}
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <form onSubmit={handleJoin} className="space-y-4">
              <div>
                <h2 className="text-lg font-semibold" style={{ color: "#111111" }}>
                  Lock Your Spot (₹0 Today)
                </h2>
                <p className="text-xs mt-1" style={{ color: "#52525B" }}>
                  {wave.is_demo
                    ? "Interactive walkthrough: enter any email below to test live tier progression and referral link generation."
                    : "No payment now. You only pay on the brand's official store once the timer ends and your tier unlocks."}
                </p>
              </div>

              <div className="grid sm:grid-cols-2 gap-3">
                <input
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="you@email.com"
                  className="w-full rounded-xl border px-4 py-3 text-sm outline-none"
                  style={{
                    backgroundColor: "#FAFAFA",
                    borderColor: "#D4D4D8",
                    color: "#111111",
                  }}
                />
                <input
                  type="text"
                  value={handle}
                  onChange={(e) => setHandle(e.target.value)}
                  placeholder="Instagram handle (optional)"
                  className="w-full rounded-xl border px-4 py-3 text-sm outline-none"
                  style={{
                    backgroundColor: "#FAFAFA",
                    borderColor: "#D4D4D8",
                    color: "#111111",
                  }}
                />
              </div>

              {submitError && (
                <p className="text-xs font-medium" style={{ color: "#DC2626" }}>
                  {submitError}
                </p>
              )}

              <button
                type="submit"
                disabled={submitting}
                className="w-full rounded-xl font-semibold py-3.5 text-sm transition cursor-pointer disabled:opacity-50"
                style={{ backgroundColor: "#111111", color: "#FFFFFF" }}
              >
                {submitting ? "Locking Spot..." : "Lock My Spot Free →"}
              </button>
            </form>
          )}
        </section>

        {/* Founder + Buyer Trust Strip */}
        <section className="grid sm:grid-cols-3 gap-3 text-xs">
          <div
            className="rounded-xl border p-4 shadow-sm"
            style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
          >
            <div className="font-semibold mb-1" style={{ color: "#111111" }}>
              1. Collective Demand
            </div>
            <p style={{ color: "#52525B" }}>
              Buyers lock spots for ₹0 during a 72h window and share to unlock higher tiers.
            </p>
          </div>
          <div
            className="rounded-xl border p-4 shadow-sm"
            style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
          >
            <div className="font-semibold mb-1" style={{ color: "#111111" }}>
              2. Volume-Gated Discount
            </div>
            <p style={{ color: "#52525B" }}>
              Higher discounts only unlock when the batch threshold actually hits.
            </p>
          </div>
          <div
            className="rounded-xl border p-4 shadow-sm"
            style={{ backgroundColor: "#FFFFFF", borderColor: "#E4E4E7" }}
          >
            <div className="font-semibold mb-1" style={{ color: "#111111" }}>
              3. Brand-Direct Prepaid
            </div>
            <p style={{ color: "#52525B" }}>
              Checkout happens directly on the brand&apos;s own store via prepaid-only code.
            </p>
          </div>
        </section>
      </main>
    </div>
  );
}
