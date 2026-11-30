export type RouteRetry = { failures: number; retryAt: number | null; retryable: boolean };

const delays = [15_000, 60_000, 240_000];

export function failedRoute(previous: RouteRetry | undefined, retryable: boolean, now = Date.now()): RouteRetry {
  const failures = (previous?.failures ?? 0) + 1;
  const delay = delays[failures - 1];
  return { failures, retryable, retryAt: retryable && delay !== undefined ? now + delay : null };
}

export function routeCanRun(retry: RouteRetry | undefined, now: number) {
  return !retry || (retry.retryAt !== null && retry.retryAt <= now);
}

export function nextRouteRetry(retries: Array<RouteRetry | undefined>, now: number) {
  // A deadline can pass while a batch is waiting for a slower leg. The
  // caller schedules only after that batch completes and excludes fresh legs.
  let next: number | null = null;
  for (const retry of retries) {
    if (retry?.retryAt == null) continue;
    const deadline = Math.max(now + 1_000, retry.retryAt);
    if (next === null || deadline < next) next = deadline;
  }
  return next;
}

export function restoreRouteRetry(value: unknown, now: number): RouteRetry | null {
  // Older browsers persisted the next retry as a single timestamp.
  if (typeof value === "number") return Number.isFinite(value) && value > now ? { failures: 1, retryAt: value, retryable: true } : null;
  if (!value || typeof value !== "object") return null;
  const { failures, retryAt } = value as Partial<RouteRetry>;
  if (typeof failures !== "number" || !Number.isInteger(failures) || failures < 1 || failures > delays.length
    || typeof retryAt !== "number" || !Number.isFinite(retryAt) || retryAt <= now) return null;
  return { failures, retryAt, retryable: true };
}
