import { describe, expect, it } from "vitest";
import { slugContainsSurname, staffPublicSlug } from "@/lib/ids";
import { normalizePhone } from "@/lib/phone";
import { PayBody, AppQuoteSchema, AppPayResultSchema } from "@/server/api-schemas";
import { quoteDisclosures } from "@/server/app-pay";
import { mapHeaders, parseSquireDateTime } from "@/server/importer";
import { openApiDocument } from "@/server/openapi";

describe("booking URLs never contain surnames", () => {
  it("barber slugs are first name + random suffix", () => {
    const slug = staffPublicSlug("Taylor");
    expect(slug).toMatch(/^taylor-[a-z0-9]{4}$/);
    expect(slugContainsSurname(slug, "Robinson")).toBe(false);
    expect(slugContainsSurname("taylor-robinson", "Robinson")).toBe(true);
  });
});

describe("Squire import helpers", () => {
  it("maps varied header spellings", () => {
    expect(mapHeaders(["First Name", "LAST_NAME", "Mobile Phone", "Email Address", "Location"])).toEqual({
      firstName: "First Name",
      lastName: "LAST_NAME",
      phone: "Mobile Phone",
      email: "Email Address",
      shop: "Location",
    });
  });

  it("parses Squire date/time formats in Chicago time", () => {
    expect(parseSquireDateTime("9/14/2026", "10:00 AM")!.toISOString()).toBe("2026-09-14T15:00:00.000Z");
    expect(parseSquireDateTime("12/1/2026", "9:00 am")!.toISOString()).toBe("2026-12-01T15:00:00.000Z");
    expect(parseSquireDateTime(undefined, undefined, "2026-11-02 09:00")!.toISOString()).toBe("2026-11-02T15:00:00.000Z");
    expect(parseSquireDateTime("not a date", "9:00 AM")).toBeNull();
    expect(parseSquireDateTime(undefined, undefined, "2026-11-02T09:00")!.toISOString()).toBe("2026-11-02T15:00:00.000Z");
  });

  it("normalizes US phone numbers to E.164", () => {
    expect(normalizePhone("(319) 519-6700")).toBe("+13195196700");
    expect(normalizePhone("1-563-386-8505")).toBe("+15633868505");
    expect(normalizePhone("555-1234")).toBeNull();
  });
});

describe("OpenAPI", () => {
  it("documents every mobile-facing endpoint with bearer auth", () => {
    const doc = openApiDocument("https://example.test");
    expect(doc.openapi).toBe("3.1.0");
    for (const p of [
      "/shops",
      "/shops/{shop}/services",
      "/shops/{shop}/barbers",
      "/shops/{shop}/availability",
      "/appointments",
      "/appointments/{code}/cancel",
      "/appointments/{code}/reschedule",
      "/auth/otp/start",
      "/auth/otp/verify",
      "/auth/refresh",
      "/auth/step-up/start",
      "/auth/step-up/verify",
      "/auth/help",
      "/me/identity-check",
      "/me/email/start",
      "/me/email/verify",
      "/me/delete",
      "/me/consent",
      "/me/devices",
      "/me/devices/{id}",
      "/me/receipts",
      "/me/receipts/{id}",
      "/me/loyalty",
    ]) {
      expect(doc.paths).toHaveProperty([p]);
    }
    expect(doc.components.securitySchemes.bearerAuth.scheme).toBe("bearer");
    expect(JSON.stringify(doc.components.schemas.Barber)).not.toMatch(/lastName/);
  });

  it("documents every route mounted under /api/v1, and each operation has the 426 response", async () => {
    const { readdirSync } = await import("node:fs");
    const root = "src/app/api/v1";
    const mounted = (readdirSync(root, { recursive: true }) as string[])
      .filter((f) => f.endsWith("route.ts"))
      .map((f) => `/${f.replace(/\\/g, "/").replace(/\/?route\.ts$/, "")}`.replace(/\[(\w+)\]/g, "{$1}"))
      .filter((p) => p !== "/openapi.json");
    const doc = openApiDocument("https://example.test");
    expect(mounted.filter((p) => !(p in doc.paths))).toEqual([]);
    for (const [p, ops] of Object.entries(doc.paths)) {
      if (p === "/app/config") continue;
      for (const op of Object.values(ops) as { responses: Record<string, unknown> }[]) expect(op.responses[426]).toBeTruthy();
    }
    const { LOCATIONS_OPENAPI } = await import("@/domain/location-profile");
    expect(JSON.stringify(LOCATIONS_OPENAPI.paths)).not.toContain("UpgradeRequired");
  });

  it("requires sales tax on a quote, and a null fee label means no fee row", () => {
    const doc = openApiDocument("https://example.test") as unknown as {
      components: { schemas: Record<string, { properties: Record<string, { required?: string[]; properties?: Record<string, { description?: string }> }> }> };
    };
    const quote = doc.components.schemas.QuoteResponse.properties.quote;
    expect(quote.required).toEqual(expect.arrayContaining(["salesTaxCents", "taxRateBps", "feeLabel", "disclosures"]));
    expect(quote.properties?.feeLabel.description).toMatch(/null means there is no fee row/);
    expect(AppQuoteSchema.shape.salesTaxCents.safeParse(undefined).success).toBe(false);
    expect(AppQuoteSchema.shape.taxRateBps.safeParse(undefined).success).toBe(false);
  });

  it("keeps processing off PayResult and documents the 409 and the 3-D Secure second call", () => {
    const doc = openApiDocument("https://example.test") as unknown as {
      paths: Record<string, { post: { description: string; responses: Record<string, { description: string }> } }>;
      components: { schemas: Record<string, { properties: Record<string, { enum?: string[] }> }> };
    };
    const pay = doc.paths["/me/tickets/{id}/pay"].post;
    expect(pay.description).toMatch(/HTTP 200 \{ status: "requires_action", paymentIntentId, clientSecret \}/);
    expect(pay.description).toMatch(/paymentIntentId only/);
    expect(pay.description).toMatch(/details\.status "processing"/);
    expect(pay.responses[409].description).toMatch(/processing/);
    const status = doc.components.schemas.PayResult.properties.status;
    expect(status.enum).toEqual(["paid", "requires_action"]);
    expect(AppPayResultSchema.shape.status.safeParse("processing").success).toBe(false);
    const second = PayBody.safeParse({ paymentIntentId: "pi_123" });
    expect(second.success).toBe(true);
    if (second.success) {
      expect(second.data.paymentMethodId).toBeUndefined();
      expect(second.data.tipChoice).toBeUndefined();
    }
    expect(PayBody.safeParse({ paymentMethodId: "pm_card_visa", expectedTotalCents: 1000 }).success).toBe(false);
  });
});

describe("app quote disclosures", () => {
  it("omits the shop fee disclosure when the fee is 0", () => {
    const notice = "A 3% credit card fee applies to credit card payments only.";
    expect(quoteDisclosures(99, [notice, "Credit card fee (3%): $0.99"])).toEqual([notice, "Credit card fee (3%): $0.99"]);
    expect(quoteDisclosures(0, [notice])).toEqual([]);
  });
});
