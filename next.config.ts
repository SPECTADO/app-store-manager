import type { NextConfig } from "next";

// security.md §9. 'unsafe-inline' scripts are needed for the Next bootstrap without nonces (internal tool).
const csp = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'self'",
  "base-uri 'self'",
].join("; ");

const securityHeaders = [
  { key: "Content-Security-Policy", value: csp },
  { key: "X-Content-Type-Options", value: "nosniff" },
  { key: "Referrer-Policy", value: "no-referrer" },
  { key: "X-Frame-Options", value: "DENY" },
  { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
];

/**
 * security.md §5: host of BASE_URL as the server-action allowed origin, for proxies that rewrite Host. Next 16.3.8
 * reads it from `experimental.serverActions.allowedOrigins` (verified in node_modules/next config-shared.d.ts).
 * next.config is evaluated at build time and serialized into the standalone server, so BASE_URL must be set when
 * building for this to apply; otherwise Next's default Origin == Host check is the only gate.
 */
function allowedOrigins(): string[] | undefined {
  const raw = process.env.BASE_URL;
  if (!raw) return undefined;
  try {
    return [new URL(raw).host];
  } catch {
    return undefined;
  }
}

const origins = allowedOrigins();

const nextConfig: NextConfig = {
  output: "standalone",
  // Native modules must not be bundled by Turbopack.
  serverExternalPackages: ["better-sqlite3", "@node-rs/argon2"],
  poweredByHeader: false,
  experimental: {
    ...(origins ? { serverActions: { allowedOrigins: origins } } : {}),
    // The proxy (src/proxy.ts) buffers request bodies up to this size (Next default 10 MB): the backup restore upload
    // takes up to 512 MB (docs/design/backup.md §3). Server actions keep their own 1 MB limit.
    proxyClientMaxBodySize: "520mb",
  },
  async headers() {
    return [{ source: "/:path*", headers: securityHeaders }];
  },
};

export default nextConfig;
