# apps/web — dashboard (not built yet)

Scaffold only. The read-only Next.js incidents dashboard is milestone **M6**.
It will read `incidents` / `reconciliation_runs` from Supabase using the **anon**
key (never the service-role key), and deploy to Vercel behind password
protection until real auth lands.
