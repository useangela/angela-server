/**
 * Parse a comma-separated multi-select filter param into an array of values.
 * Empty/absent → [] (meaning "no filter" / all). Used on both sides: the client
 * dropdowns read the current selection from the URL, and the server pages turn
 * it into a `.in(column, values)` query.
 */
export function multi(v: string | null | undefined): string[] {
  return v ? v.split(",").filter(Boolean) : [];
}
