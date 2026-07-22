-- Environment isolation for ledger imports.
--
-- 0020 widened the natural keys of the SDK-written tables to include environment
-- but assumed ledger_entries was insert-only. It isn't: ledger-import upserts on
-- uq_ledger_file_row (workspace_id, source_filename, source_row_num). Since
-- source_filename is the CSV's basename, the same file imported into two
-- environments (staging/ledger.csv and production/ledger.csv) collides on that
-- key and the second import overwrites the first — the same isolation break we
-- fixed for financial_events. Add environment to the key.
--
-- Safe on existing data: adding a column to a unique index only makes it more
-- permissive, so no current row can violate it.
drop index if exists uq_ledger_file_row;
create unique index uq_ledger_file_row
  on ledger_entries (workspace_id, source_filename, source_row_num, environment);
