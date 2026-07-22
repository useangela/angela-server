/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  experimental: {
    // Ledger CSVs post through a server action; the 1 MB default is too small
    // for a real export. Cap at 10 MB (the import Lambda has 5 min to chew it).
    serverActions: { bodySizeLimit: "10mb" },
  },
};

export default nextConfig;
