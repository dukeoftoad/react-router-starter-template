"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Focusable } from "@/components/tv/SpatialNav";

/** Full-screen numeric PIN gate (Netflix-profile style keypad). */
export function PinGate({ pinLength = 4 }: { pinLength?: number }) {
  const router = useRouter();
  const [pin, setPin] = useState("");
  const [error, setError] = useState(false);
  const [busy, setBusy] = useState(false);

  const clampedLen = Math.min(8, Math.max(4, pinLength));

  async function submit(candidate: string) {
    if (busy || candidate.length < 4) return;
    setBusy(true);
    try {
      const res = await fetch("/api/pin", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pin: candidate }),
      });
      if (res.ok) {
        // Re-render the server layout, which now sees the auth cookie.
        router.refresh();
      } else {
        setError(true);
        setPin("");
      }
    } catch {
      setError(true);
      setPin("");
    } finally {
      setBusy(false);
    }
  }

  function press(k: string) {
    setError(false);
    if (k === "clear") {
      setPin("");
      return;
    }
    if (k === "ok") {
      void submit(pin);
      return;
    }
    const next = pin.length < 8 ? pin + k : pin;
    setPin(next);
    if (next.length === clampedLen) void submit(next);
  }

  const keys = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "clear", "0", "ok"];

  return (
    <div className="flex min-h-screen flex-col items-center justify-center px-6">
      <h1 className="mb-2 text-2xl font-black tracking-tight">
        <span className="text-[var(--nb-accent)]">NEBULA</span>
      </h1>
      <p className="mb-8 text-sm text-white/60">Enter your {clampedLen}-digit PIN to watch</p>

      <div className="mb-6 flex gap-3" aria-label="PIN">
        {Array.from({ length: clampedLen }, (_, i) => (
          <span
            key={i}
            className={`h-4 w-4 rounded-full border border-white/30 ${
              i < pin.length ? "bg-[var(--nb-accent)]" : ""
            } ${error ? "border-[var(--nb-accent)]" : ""}`}
          />
        ))}
      </div>

      {error && <p className="mb-4 text-sm font-semibold text-[var(--nb-accent)]">Wrong PIN — try again</p>}
      {busy && <p className="mb-4 text-sm text-white/60">Checking…</p>}

      <div className="grid grid-cols-3 gap-3">
        {keys.map((k, i) => (
          <Focusable
            key={k}
            id={`pin-${k}`}
            autoFocus={i === 0}
            onClick={() => press(k)}
            className="h-16 w-16 rounded-full bg-white/10 text-xl font-bold hover:bg-white/25"
          >
            {k === "clear" ? "✕" : k === "ok" ? "✓" : k}
          </Focusable>
        ))}
      </div>

      <p className="mt-10 max-w-xs text-center text-xs leading-relaxed text-white/35">
        PIN protection is enabled (APP_PIN). Remove APP_PIN from your environment to disable.
      </p>
    </div>
  );
}
