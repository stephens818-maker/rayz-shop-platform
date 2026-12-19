/**
 * Add a service and a $0 custom charge, then reload the ticket the way checkout does.
 * Exactly one saved Beard Trim line, and the $0 Neck Trim is still there.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Mods, actor, loadModules } from "./setup";

vi.mock("server-only", () => ({}));

let m: Mods;
const shopId: Record<string, string> = {};
const eq = (...a: Parameters<Mods["drizzle"]["eq"]>) => m.drizzle.eq(...a);

beforeAll(async () => {
  m = await loadModules();
  for (const s of await m.db.db.select().from(m.schema.shops)) shopId[s.slug] = s.id;
}, 120_000);

afterAll(async () => {
  await m?.db.closeDb();
});

describe("checkout lines survive a reload", () => {
  it("adds Beard Trim once, reloads, and keeps exactly one saved line plus a $0 custom charge", async () => {
    const sale = await m.checkout.openBlankSale(shopId.coralville, actor);
    const catalog = await m.catalog.shopCatalog(shopId.coralville);
    const beard = catalog.find((s) => s.name === "Beard Trim" && s.kind === "service");
    expect(beard).toBeTruthy();

    await m.checkout.saveOpenTicketLines(
      sale.id,
      [{ kind: "service", refId: beard!.id, name: beard!.name, qty: 1 }],
      { canCustomCharge: true },
    );
    const afterAdd = await m.checkout.loadCheckoutContext(sale.id);
    expect(afterAdd.items.filter((i) => i.refId === beard!.id)).toHaveLength(1);

    await m.checkout.saveOpenTicketLines(
      sale.id,
      [
        { kind: "service", refId: beard!.id, name: beard!.name, qty: 1 },
        { kind: "service", refId: null, name: "Neck Trim", unitPriceCents: 0, qty: 1, custom: true },
      ],
      { canCustomCharge: true },
    );
    const reloaded = await m.checkout.loadCheckoutContext(sale.id);
    expect(reloaded.items.filter((i) => i.refId === beard!.id)).toHaveLength(1);
    const neck = reloaded.items.filter((i) => i.kind === "service" && !i.refId && i.name === "Neck Trim");
    expect(neck).toHaveLength(1);
    expect(neck[0].unitPriceCents).toBe(0);
  });
});
