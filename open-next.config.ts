// OpenNext Cloudflare adapter configuration.
// `npm run build` produces .open-next/worker.js + .open-next/assets which
// `wrangler deploy` publishes to the Nebula Worker (see wrangler.json).
//
// The incremental cache is intentionally left unconfigured: Nebula caches
// catalog/TMDB data in isolate memory, which is enough for TV browsing and
// keeps the Worker free of extra KV/R2 bindings.
import { defineCloudflareConfig } from "@opennextjs/cloudflare";

export default defineCloudflareConfig({});
