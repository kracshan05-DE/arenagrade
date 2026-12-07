import type { NextConfig } from "next";

// Content-Security-Policy. 'unsafe-inline' is needed for Next.js inline
// bootstrap scripts, the Google Analytics snippet and inline styles (a nonce
// would force every page to render dynamically). What it still blocks: scripts
// from any other site, plugins, <base> hijacking, framing, and data being sent
// to hosts other than this site, Supabase and Google Analytics.
// form-action is deliberately NOT set: the PayHere checkout form redirects on
// to banks' 3-D Secure pages, and browsers apply form-action to those redirects.
const supabase = (() => {
  try { return new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? "").host } catch { return "" }
})();
const dev = process.env.NODE_ENV !== "production";
const ga = "https://*.google-analytics.com https://*.analytics.google.com https://www.googletagmanager.com";
const csp = [
  "default-src 'self'",
  `script-src 'self' 'unsafe-inline'${dev ? " 'unsafe-eval'" : ""} https://www.googletagmanager.com`,
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "font-src 'self' data:",
  `connect-src 'self'${supabase ? ` https://${supabase} wss://${supabase}` : ""} ${ga}`,
  "object-src 'none'",
  "base-uri 'self'",
  "frame-ancestors 'none'",
  "frame-src 'none'",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
].join("; ");

const securityHeaders = [
  { key: "Strict-Transport-Security", value: "max-age=63072000; includeSubDomains" },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Content-Security-Policy", value: csp },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=(), payment=()" },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
