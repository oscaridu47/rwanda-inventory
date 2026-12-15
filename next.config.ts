import type { NextConfig } from "next";
import { buildSecurityHeaders } from "./app/lib/security/headers";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    const securityHeaders = buildSecurityHeaders({
      supabaseUrl:
        process.env.SUPABASE_URL || process.env.NEXT_PUBLIC_SUPABASE_URL,
      isDevelopment: process.env.NODE_ENV !== "production",
      reportOnly: process.env.CSP_REPORT_ONLY === "true",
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
