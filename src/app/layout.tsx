import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import { SpatialNavProvider } from "@/components/tv/SpatialNav";
import { PinGate } from "@/components/PinGate";
import { TopBar } from "@/components/tv/TopBar";
import { isPinEnabled, AUTH_COOKIE, authCookieValue } from "@/lib/auth";
import { appName, appPin, isDemoMode } from "@/lib/env";

export const metadata: Metadata = {
  title: `${appName()} — Movies on your TV`,
  description: "A personal streaming platform for LG webOS TVs.",
};

export const viewport: Viewport = {
  themeColor: "#0a0a10",
  width: "device-width",
  initialScale: 1,
};

export default async function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  let authed = true;
  const pin = appPin();
  if (isPinEnabled()) {
    const store = await cookies();
    authed = store.get(AUTH_COOKIE)?.value === authCookieValue();
  }

  return (
    <html lang="en">
      <body>
        <SpatialNavProvider>
          {authed ? (
            <>
              <TopBar demo={isDemoMode()} />
              <main className="pt-16">{children}</main>
            </>
          ) : (
            <PinGate pinLength={pin?.length ?? 4} />
          )}
        </SpatialNavProvider>
      </body>
    </html>
  );
}
