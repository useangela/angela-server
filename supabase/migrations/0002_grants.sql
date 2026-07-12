-- The service_role (used server-side by our runners/Lambdas via the
-- service-role key) bypasses RLS but still needs table-level privileges. v1 has
-- no RLS; grant service_role full access to the app tables + future ones.
grant usage on schema public to service_role;
grant all privileges on all tables in schema public to service_role;
grant all privileges on all sequences in schema public to service_role;

alter default privileges in schema public grant all on tables to service_role;
alter default privileges in schema public grant all on sequences to service_role;
