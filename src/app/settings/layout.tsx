import type { ReactNode } from "react";

// The settings page is the only route that needs no server data of its own,
// while the root layout reads cookies() for the PIN gate. Without this flag a
// build that runs without APP_PIN (Workers Builds hides secrets) classifies
// the route as static; at runtime the prerender-mode render then hits
// cookies() and crashes with DYNAMIC_SERVER_USAGE. Every other page already
// exports force-dynamic; this keeps /settings consistent with them.
export const dynamic = "force-dynamic";

export default function SettingsLayout({ children }: { children: ReactNode }) {
  return children;
}
