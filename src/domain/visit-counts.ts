/**
 * One appointment count for the dashboard and the barber report.
 * Cancelled and no-show visits are left out of the appointment total and shown on their own.
 * A completed visit whose ticket was fully refunded is not done.
 */
export const APPOINTMENT_STATUSES = ["booked", "confirmed", "checked_in", "in_service", "completed"] as const;

export function countsAsAppointment(status: string): boolean {
  return (APPOINTMENT_STATUSES as readonly string[]).includes(status);
}

export function countsAsDone(status: string, saleStatus: string | null | undefined): boolean {
  return status === "completed" && saleStatus !== "refunded";
}
