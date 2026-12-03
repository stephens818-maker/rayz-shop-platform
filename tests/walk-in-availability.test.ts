import { describe, expect, it } from "vitest";
import { type DayAvailabilityInput, computeDaySlots, isSlotFree, walkInSlotFree } from "@/domain/availability";
import { seatableNow } from "@/domain/clock-live";
import { zonedWallTime } from "@/lib/time";

const SHOP = "coralville";
const DAY = "2026-10-19";
const hours = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMin: 9 * 60, endMin: 18 * 60 }));
const week = (staffId: string) => hours.map((h) => ({ ...h, staffId, shopId: SHOP }));
const at = (hh: number, mm = 0) => zonedWallTime(DAY, hh * 60 + mm).toMillis();

function day(over: Partial<DayAvailabilityInput> = {}): DayAvailabilityInput {
  return {
    date: DAY,
    shopId: SHOP,
    shopHours: hours,
    staffIds: ["jessica", "delaney"],
    schedules: [...week("jessica"), ...week("delaney")],
    blocks: [],
    appointments: [],
    durationMin: 30,
    slotIntervalMin: 15,
    now: new Date(at(8)),
    ...over,
  };
}

describe("walk-in availability follows the time clock", () => {
  it("a clocked-in barber can take a walk-in outside scheduled hours, and someone who is not clocked in cannot", () => {
    const early = day();
    expect(isSlotFree(early, "jessica", at(8))).toBe(false);
    expect(walkInSlotFree(early, "jessica", at(8), ["jessica"])).toBe(true);
    expect(computeDaySlots(early).some((s) => s.start === at(8))).toBe(false);

    const open = day({ now: new Date(at(10)) });
    expect(isSlotFree(open, "delaney", at(10))).toBe(true);
    expect(walkInSlotFree(open, "delaney", at(10), ["jessica"])).toBe(false);
    expect(walkInSlotFree(open, "jessica", at(10), ["jessica"])).toBe(true);

    const late = day({ now: new Date(at(17, 45)) });
    expect(isSlotFree(late, "jessica", at(17, 45))).toBe(false);
    expect(walkInSlotFree(late, "jessica", at(17, 45), ["jessica"])).toBe(true);
  });

  it("an appointment or a block still holds the chair", () => {
    const withClient = day({
      appointments: [{ staffId: "jessica", shopId: SHOP, startsAt: at(8), endsAt: at(8, 30), status: "booked" }],
    });
    expect(walkInSlotFree(withClient, "jessica", at(8), ["jessica"])).toBe(false);
    const blocked = day({
      blocks: [{ staffId: "jessica", shopId: SHOP, startsAt: at(8), endsAt: at(9) }],
    });
    expect(walkInSlotFree(blocked, "jessica", at(8), ["jessica"])).toBe(false);
  });

  it("only someone clocked in here, and not on a break, is seatable", () => {
    expect(seatableNow({ status: "in", elsewhereShopId: null })).toBe(true);
    expect(seatableNow({ status: "break", elsewhereShopId: null })).toBe(false);
    expect(seatableNow({ status: "in", elsewhereShopId: "other" })).toBe(false);
    expect(seatableNow({ status: "not_in", elsewhereShopId: null })).toBe(false);
    expect(seatableNow(null)).toBe(false);
  });
});
