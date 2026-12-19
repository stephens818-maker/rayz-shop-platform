/** One pick in Add service adds one line. A second change for the same pick in the same turn is ignored. */
export function addServiceOnce<T>(lines: readonly T[], line: T, pick: { id: string; armed: boolean }, id: string): { lines: T[]; pick: { id: string; armed: boolean } } {
  if (!id || (pick.armed && pick.id === id)) return { lines: [...lines], pick };
  return { lines: [...lines, line], pick: { id, armed: true } };
}
