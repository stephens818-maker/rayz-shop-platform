import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { poolOptions } from "@/db";

/**
 * A card charge used to run inside the pay transaction. On Vercel the pool has one connection,
 * so a stuck Stripe call held it and every admin page on that instance waited until the function
 * timed out. The charge now happens after a short claim and before the recording transaction.
 */
describe("checkout does not hold a database connection during the card charge", () => {
  const text = readFileSync(resolve(__dirname, "../src/server/checkout.ts"), "utf8");
  const fn = text.slice(text.indexOf("export async function finalizeSale"));

  it("charges the card before the recording transaction, which never calls chargeCard", () => {
    const chargeAt = fn.indexOf("l.charge = await chargeCard(");
    const recordAt = fn.lastIndexOf("await db.transaction(async (tx: Tx)");
    expect(chargeAt).toBeGreaterThan(-1);
    expect(recordAt).toBeGreaterThan(chargeAt);
    expect(fn.slice(recordAt)).not.toMatch(/chargeCard\(/);
  });

  it("claims the ticket first so a second pay does not wait on Stripe", () => {
    const claimAt = fn.indexOf("await claimSaleForPay(");
    const chargeAt = fn.indexOf("l.charge = await chargeCard(");
    expect(claimAt).toBeGreaterThan(-1);
    expect(claimAt).toBeLessThan(chargeAt);
  });
});

describe("the database pool", () => {
  it("gives a Vercel pooler a few connections and cancels a statement after 15 seconds", () => {
    const pooled = poolOptions("postgres://u:p@ep-x-pooler.neon.tech/rayz", true);
    expect(pooled.max).toBeGreaterThanOrEqual(3);
    expect(pooled.max).toBeLessThanOrEqual(5);
    expect(pooled.prepare).toBe(false);
    expect(pooled.connect_timeout).toBeGreaterThan(0);
    expect(pooled.idle_timeout).toBeGreaterThan(0);
    expect(pooled.max_lifetime).toBeGreaterThan(0);
    expect(pooled.connection.statement_timeout).toBe(15_000);
    expect(pooled.connection.lock_timeout).toBe(5_000);
  });

  it("keeps a direct Vercel connection at one, and a local pool wider", () => {
    expect(poolOptions("postgres://u:p@ep-x.neon.tech/rayz", true).max).toBe(1);
    expect(poolOptions("postgres://rayz:rayz@localhost:5432/rayz", false).max).toBe(10);
  });
});

describe("send to checkout stays on one connection", () => {
  it("opens the ticket and its rates on the transaction, not a second connection from the pool", () => {
    const checkout = readFileSync(resolve(__dirname, "../src/server/checkout.ts"), "utf8");
    const lines = readFileSync(resolve(__dirname, "../src/server/family-ticket.ts"), "utf8");
    expect(checkout).toContain("await assertOpenForSales(appt.shopId, tx)");
    expect(checkout).toContain("await getShop(shopId, tx)");
    expect(checkout).toContain('await ratesForShop(shop, "pos", tx)');
    expect(lines).toContain("shopCatalog(appt.shopId, {}, tx)");
  });
});
