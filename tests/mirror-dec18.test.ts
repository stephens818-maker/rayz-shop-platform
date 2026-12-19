import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { computeDaySlots, isSlotFree, squeezeCheck, type DayAvailabilityInput } from "@/domain/availability";
import { shownBookingStatus } from "@/domain/booking-status";
import { checkoutFeeLabel, computeCheckout, type CardFeeConfig, type CartLine } from "@/domain/checkout";
import { addServiceOnce } from "@/domain/checkout-lines";
import { PROBE_RULES } from "@/domain/client-search";
import { receiptEmail } from "@/domain/receipts";
import { taxRatesConfirmed } from "@/domain/tax-confirmed";
import { countsAsAppointment, countsAsDone } from "@/domain/visit-counts";
import { zonedWallTime } from "@/lib/time";

const fee: CardFeeConfig = { enabled: true, rate: 0.03, appliesToTip: false };
const coralville = { serviceRate: 0.07, productRate: 0.07 };

/** Ticket #14905: Haircut $29, Pocket Comb $12, 7% tax, $7 tip, 3% credit fee. */
const ticket14905: CartLine[] = [
  { key: "svc", kind: "service", name: "Haircut (No Shampoo)", unitPriceCents: 2900, qty: 1 },
  { key: "comb", kind: "product", name: "Ray'z Pocket Comb", unitPriceCents: 1200, qty: 1 },
];

describe("Dec 18 mirror: checkout fee stays off the tax lines", () => {
  it("shows ticket #14905 tax and the 3% card fee as separate amounts, and the credit total is $52.10", () => {
    const credit = computeCheckout({
      lines: ticket14905,
      taxRates: coralville,
      tipCents: 700,
      cardFee: fee,
      cardFeeTaxable: false,
      tender: { method: "card", cardFunding: "credit" },
    });
    expect(credit.serviceTaxCents).toBe(203);
    expect(credit.productTaxCents).toBe(84);
    expect(credit.taxCents).toBe(287);
    expect(credit.cardFeeCents).toBe(123);
    expect(credit.preFeeTotalCents).toBe(5087);
    expect(credit.totalCents).toBe(5210);
    expect(credit.primaryChargeCents).toBe(5210);
    expect(checkoutFeeLabel(fee)).toBe("Card fee (3%)");
  });

  it("leaves the fee off debit, and does not fold a credit fee into tax when the fee is not taxable", () => {
    const debit = computeCheckout({
      lines: ticket14905,
      taxRates: coralville,
      tipCents: 700,
      cardFee: fee,
      tender: { method: "card", cardFunding: "debit" },
    });
    expect(debit.cardFeeCents).toBe(0);
    expect(debit.taxCents).toBe(287);
    expect(debit.totalCents).toBe(5087);
  });

  it("prints tax and the card fee on separate receipt lines", () => {
    const email = receiptEmail({
      title: "Ray'z Barber Shop · Coralville",
      number: 14905,
      when: "Mon, Dec 14 4:00 PM",
      barber: "Michelle",
      lines: [
        { name: "Haircut (No Shampoo)", qty: 1, cents: 2900 },
        { name: "Ray'z Pocket Comb", qty: 1, cents: 1200 },
      ],
      discounts: [],
      taxCents: 287,
      taxLines: [
        { label: "State of Iowa (6%)", cents: 246 },
        { label: "City of Coralville (1%)", cents: 41 },
      ],
      tipCents: 700,
      fee: { label: "Card fee (3%)", cents: 123 },
      totalCents: 5210,
      tenders: [{ label: "Visa", cents: 5210 }],
      refunds: [],
      loyalty: null,
      url: "https://x/receipt/t",
      footer: "",
    });
    expect(email.body).toContain("State of Iowa (6%)  $2.46");
    expect(email.body).toContain("City of Coralville (1%)  $0.41");
    expect(email.body).toContain("Card fee (3%)  $1.23");
    expect(email.body).toContain("Total  $52.10");
    expect(email.body).not.toMatch(/tax.*fee|fee.*tax/i);
  });

  it("keeps Tax and Credit card fees as separate report columns", () => {
    const shop = readFileSync("src/server/shop-reports.ts", "utf8");
    const summary = readFileSync("src/server/report-data.ts", "utf8");
    const pos = readFileSync("src/app/admin/checkout/[saleId]/pos.tsx", "utf8");
    expect(shop).toContain('m("Tax", "money", x, (v) => v.taxCents)');
    expect(shop).toContain('m("Credit card fees", "money", x, (v) => v.cardFeeCents)');
    expect(summary).toContain('m("Tax", "money", x, (v) => v.taxCents)');
    expect(summary).toContain('m("Credit card fees", "money", x, (v) => v.cardFeeCents)');
    expect(pos).toContain("checkoutFeeLabel(props.config.cardFee)");
    expect(pos).toContain('card?.funding === "debit" || card?.funding === "prepaid"');
    expect(pos).toContain(': "credit"');
  });
});

describe("Dec 18 mirror: one Add service pick adds one line", () => {
  it("ignores a second change for the same pick in the same turn", () => {
    const first = addServiceOnce<string>(["Haircut"], "Beard Trim", { id: "", armed: false }, "beard");
    expect(first.lines).toEqual(["Haircut", "Beard Trim"]);
    const again = addServiceOnce(first.lines, "Beard Trim", first.pick, "beard");
    expect(again.lines).toEqual(["Haircut", "Beard Trim"]);
    const other = addServiceOnce(again.lines, "Beard Line Up", { id: "", armed: false }, "lineup");
    expect(other.lines).toEqual(["Haircut", "Beard Trim", "Beard Line Up"]);
  });
});

describe("Dec 18 mirror: counts, search, tax flag, past booking", () => {
  it("counts appointments without cancelled or no-show, and drops a refunded visit from done", () => {
    expect(countsAsAppointment("completed")).toBe(true);
    expect(countsAsAppointment("no_show")).toBe(false);
    expect(countsAsAppointment("cancelled")).toBe(false);
    expect(countsAsDone("completed", "paid")).toBe(true);
    expect(countsAsDone("completed", "refunded")).toBe(false);
    expect(shownBookingStatus("completed", true, "refunded")).toBe("refunded");
  });

  it("ranks an exact client number above a ticket with the same digits", () => {
    expect(PROBE_RULES.client_number.rank).toBeGreaterThan(PROBE_RULES.ticket.rank);
  });

  it("treats Coralville's 7% as confirmed and leaves other shops on the saved flag", () => {
    expect(taxRatesConfirmed({ slug: "coralville", taxRatesVerified: false })).toBe(true);
    expect(taxRatesConfirmed({ slug: "dubuque", taxRatesVerified: false })).toBe(false);
    expect(taxRatesConfirmed({ slug: "dubuque", taxRatesVerified: true })).toBe(true);
  });

  it("lets a manager book earlier today, and still refuses that time for everyone else", () => {
    const shopHours = [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMin: 9 * 60, endMin: 18 * 60 }));
    const at = (hh: number, mm = 0) => zonedWallTime("2026-10-19", hh * 60 + mm).toMillis();
    const base: DayAvailabilityInput = {
      date: "2026-10-19",
      shopId: "coralville",
      shopHours,
      staffIds: ["michelle"],
      schedules: shopHours.map((h) => ({ ...h, staffId: "michelle", shopId: "coralville" })),
      blocks: [],
      appointments: [],
      durationMin: 20,
      slotIntervalMin: 15,
      now: new Date(at(16, 0)),
      minLeadMin: 0,
    };
    expect(isSlotFree(base, "michelle", at(9, 0))).toBe(false);
    expect(squeezeCheck(base, "michelle", at(9, 0))).toMatchObject({ ok: false, reason: "That time has already passed" });
    const back = { ...base, allowPast: true };
    expect(isSlotFree(back, "michelle", at(9, 0))).toBe(true);
    expect(squeezeCheck(back, "michelle", at(9, 0)).ok).toBe(true);
    expect(computeDaySlots(back).some((s) => s.start === at(9, 0))).toBe(true);
  });
});
