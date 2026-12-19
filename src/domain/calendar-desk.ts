/** Toasts the calendar shows when Start or Finish is tapped. */
export const SERVICE_TIME_TOAST = { start: "Started", finish: "Finished" } as const;

/** Drag-to-resize is only for a visit that hasn't started. */
export function canDragAppointment(status: string): boolean {
  return status === "booked" || status === "confirmed";
}

/**
 * The barber a drag lands on. A named column wins when that barber is free. "Any barber" keeps the
 * current barber when they are free, otherwise the first free one.
 */
export function staffForMove(requestedId: string | null, freeIds: readonly string[], currentId: string): string | null {
  if (requestedId && freeIds.includes(requestedId)) return requestedId;
  if (freeIds.includes(currentId)) return currentId;
  return freeIds[0] ?? null;
}

/**
 * The new end, in minutes from midnight, after dragging the bottom edge.
 * Snaps to 15 minutes and never ends sooner than 15 minutes after the start.
 */
export function resizeEndMin(startMin: number, endMin: number, deltaPx: number, pxPerMin: number, minLen = 15): number {
  const raw = endMin + Math.round(deltaPx / pxPerMin);
  const floor = Math.max(15, minLen);
  return Math.max(startMin + floor, Math.round(raw / 15) * 15);
}

/** True when the end is sooner than the service and its add-ons. */
export function endShorterThanService(startMin: number, endMin: number, serviceMin: number): boolean {
  return serviceMin > 0 && endMin - startMin < serviceMin;
}
