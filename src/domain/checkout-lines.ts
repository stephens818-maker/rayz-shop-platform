/** One pick in Add service adds one line. A second change for the same pick in the same turn is ignored. */
export function addServiceOnce<T>(lines: readonly T[], line: T, pick: { id: string; armed: boolean }, id: string): { lines: T[]; pick: { id: string; armed: boolean } } {
  if (!id || (pick.armed && pick.id === id)) return { lines: [...lines], pick };
  return { lines: [...lines, line], pick: { id, armed: true } };
}

/** The Add service control snaps back to Choose. A driver that retries the same pick within this window must not add a second line. */
export const ADD_SERVICE_RETRY_MS = 600;

export function addServiceRetry(last: { id: string; at: number } | null, id: string, now: number, windowMs = ADD_SERVICE_RETRY_MS): boolean {
  return !!id && !!last && last.id === id && now - last.at < windowMs;
}
