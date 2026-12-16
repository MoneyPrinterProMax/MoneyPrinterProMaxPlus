/** Format a Unix epoch (seconds or ms) or ISO timestamp as local DD/MM/YYYY HH:mm. */
export function formatDateTime(value?: number | string | null): string {
  if (value === null || value === undefined || value === "") return "-";
  let date: Date;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return "-";
    date = new Date(value > 1e12 ? value : value * 1000);
  } else {
    date = new Date(value);
  }
  if (Number.isNaN(date.getTime())) return "-";
  const dd = String(date.getDate()).padStart(2, "0");
  const mm = String(date.getMonth() + 1).padStart(2, "0");
  const yyyy = String(date.getFullYear());
  const hh = String(date.getHours()).padStart(2, "0");
  const min = String(date.getMinutes()).padStart(2, "0");
  return `${dd}/${mm}/${yyyy} ${hh}:${min}`;
}

/** Pick the best available publication/completion timestamp for a render task. */
export function resolveTaskTimestamp(
  task?: {
    cross_post_published_at?: number;
    updated_at?: number;
    created_at?: number;
  } | null,
  link?: { created_at?: number } | null,
): number | null {
  const candidates = [
    task?.cross_post_published_at,
    task?.updated_at,
    task?.created_at,
    link?.created_at,
  ];
  for (const val of candidates) {
    if (typeof val === "number" && Number.isFinite(val) && val > 0) {
      return val;
    }
  }
  return null;
}
