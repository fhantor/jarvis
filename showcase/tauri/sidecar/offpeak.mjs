// Phase 1: deterministic Bangladesh off-peak windows for non-urgent background jobs (nightly wiki, skill
// distillation, memory compaction). DeepSeek discounts off-peak calls, so schedulers can ask this cheaply.
const BD_OFFSET_MS = 6 * 3600_000; // Bangladesh is UTC+6 year-round (no DST)

/**
 * Returns true during Bangladesh (UTC+6) DeepSeek off-peak windows:
 * - Weekends (Saturday & Sunday in UTC+6)
 * - Weekdays: 16:00–07:00 or 10:00–12:00 (UTC+6)
 */
export function isBangladeshOffPeak(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(d.getTime())) return false;
  // Same arithmetic as the work order: normalise the host timezone, then read the UTC+6 wall clock.
  const utcMs = d.getTime() + d.getTimezoneOffset() * 60_000;
  const bd = new Date(utcMs + BD_OFFSET_MS);
  const day = bd.getDay(); // 0 = Sun, 6 = Sat
  if (day === 0 || day === 6) return true;
  const hour = bd.getHours();
  return hour >= 16 || hour < 7 || (hour >= 10 && hour < 12);
}

/**
 * The first moment at or after `date` that is inside an off-peak window (hour granularity), or null if none is found
 * within a week (it always is, by definition). Handy for deferring a job instead of polling.
 */
export function nextOffPeak(date = new Date()) {
  const start = date instanceof Date ? date : new Date(date);
  if (!Number.isFinite(start.getTime())) return null;
  if (isBangladeshOffPeak(start)) return new Date(start.getTime());
  for (let hours = 1; hours <= 24 * 8; hours++) {
    const candidate = new Date(start.getTime() + hours * 3600_000);
    if (isBangladeshOffPeak(candidate)) return candidate;
  }
  return null;
}

export default isBangladeshOffPeak;
