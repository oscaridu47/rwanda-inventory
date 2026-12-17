import type { NextConfig } from "next";
import { buildStaticSecurityHeaders } from "./app/lib/security/headers";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    // Static security headers apply globally (including /_next/static assets).
    // Per-request nonce Content-Security-Policy headers are generated in proxy.ts
    // so there is never a conflicting dual-CSP policy on HTML documents.
    const securityHeaders = buildStaticSecurityHeaders({
      isDevelopment: process.env.NODE_ENV !== "production",
    });

    return [
      {
        source: "/:path*",
        headers: securityHeaders,
      },
    ];
  },
};

export default nextConfig;
