import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { endShorterThanService, resizeEndMin } from "@/domain/calendar-desk";
import { addServiceRetry } from "@/domain/checkout-lines";
import { APPOINTMENT_STATUS_LABEL } from "@/domain/appointment-report";
import { shownBookingStatus } from "@/domain/booking-status";

describe("Dec 18b: Add service, persist, refunded, end time", () => {
  it("ignores a retry of the same Add service pick after the control snaps back", () => {
    const last = { id: "beard", at: 1_000 };
    expect(addServiceRetry(last, "beard", 1_200)).toBe(true);
    expect(addServiceRetry(last, "beard", 1_700)).toBe(false);
    expect(addServiceRetry(last, "lineup", 1_200)).toBe(false);
  });

  it("saves open-ticket lines and restores a custom charge after reload", () => {
    const pos = readFileSync("src/app/admin/checkout/[saleId]/pos.tsx", "utf8");
    const page = readFileSync("src/app/admin/checkout/[saleId]/page.tsx", "utf8");
    expect(pos).toContain("saveOpenTicketAction");
    expect(pos).toContain('defaultValue=""');
    expect(pos).toContain('aria-label="Add service"');
    expect(page).toContain('custom = i.kind === "service" && !i.refId');
    expect(page).toContain("custom: true");
  });

  it("blocks an end shorter than the service on the booking panel and on resize", () => {
    expect(endShorterThanService(11 * 60 + 15, 11 * 60 + 40, 40)).toBe(true);
    expect(endShorterThanService(11 * 60 + 15, 11 * 60 + 55, 40)).toBe(false);
    expect(resizeEndMin(11 * 60 + 15, 11 * 60 + 55, -80, 2, 40)).toBe(11 * 60 + 55);
    const calendar = readFileSync("src/app/admin/calendar/day-calendar.tsx", "utf8");
    expect(calendar).toContain("endShorterThanService");
    expect(calendar).toContain("The end can&apos;t be earlier than that.");
  });

  it("shows Refunded on history, the calendar list, and the appointments report", () => {
    expect(shownBookingStatus("completed", true, "refunded")).toBe("refunded");
    expect(APPOINTMENT_STATUS_LABEL.refunded).toBe("Refunded");
    expect(readFileSync("src/server/appointment-list.ts", "utf8")).toContain("shownBookingStatus(r.a.status, r.finished, r.saleStatus)");
    expect(readFileSync("src/app/admin/customers/[id]/page.tsx", "utf8")).toContain("shownBookingStatus(v.a.status, v.finished, v.saleStatus)");
    expect(readFileSync("src/server/appointments-report.ts", "utf8")).toContain('? "refunded" : r.status');
    expect(readFileSync("src/app/admin/sales/[id]/sale-actions.tsx", "utf8")).toContain("Refund ${formatCents(total)}?");
  });

  it("sends the sales pace alert to the real sales summary, and opens a barber's day from their name", () => {
    expect(readFileSync("src/server/today.ts", "utf8")).toContain('href: "/admin/reports/sales"');
    expect(readFileSync("src/server/today.ts", "utf8")).not.toContain("sales-summary");
    const calendar = readFileSync("src/app/admin/calendar/day-calendar.tsx", "utf8");
    expect(calendar).toContain("`/admin/calendar?shop=${data.shop.id}&staff=${col.id}&date=${data.date}`");
    expect(calendar).toContain(">\n        Clock\n      </button>");
  });
});
