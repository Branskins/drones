import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  async redirects() {
    // The bot dashboard used to live at /performance.
    return [{ source: '/performance', destination: '/', permanent: false }];
  },
};

export default nextConfig;
