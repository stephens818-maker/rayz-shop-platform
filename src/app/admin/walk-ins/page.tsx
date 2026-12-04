import type { Metadata } from "next";
import { and, eq, gt, inArray, lt } from "drizzle-orm";
import { db } from "@/db";
import { appointments, services, shops, staffSchedules } from "@/db/schema";
import { Empty, PageHeader } from "@/components/ui";
import { localMinutesOf, todayLocal, weekdayOf } from "@/lib/time";
import { can, guardPage, workingShopId } from "@/server/auth/staff";
import { ShopRequired } from "../shop-pick";
import { estimateWait, waitlistForShop } from "@/server/booking";
import { briefsFor } from "@/server/client-notes";
import { clientPolicy } from "@/server/client-privacy";
import { shopBarbers, shopCatalog } from "@/server/catalog";
import { seatableNow } from "@/domain/clock-live";
import { liveClock } from "@/server/clock-live";
import { entryFields } from "@/server/client-entry";
import { WalkIns } from "./walk-ins";

export const metadata: Metadata = { title: "Walk-ins" };

export default async function WalkInsPage({ searchParams }: { searchParams: Promise<{ shop?: string }> }) {
  const ctx = await guardPage("/admin/walk-ins");
  const shopId = workingShopId(ctx, (await searchParams).shop);
  if (!shopId) return <ShopRequired ctx={ctx} base="/admin/walk-ins" />;
  const shop = ctx.shops.find((s) => s.id === shopId)!;
  const now = new Date();
  const today = todayLocal(now);
  const nowMin = localMinutesOf(now);
  const [catalog, barbers, waitlist, policy, [shopClock]] = await Promise.all([
    shopCatalog(shopId),
    shopBarbers(shopId),
    waitlistForShop(shopId),
    clientPolicy(ctx),
    db.select({ timeClock: shops.timeClock }).from(shops).where(eq(shops.id, shopId)),
  ]);
  const ids = barbers.map((b) => b.id);
  const [scheds, current, svcNames] = await Promise.all([
    ids.length ? db.select().from(staffSchedules).where(and(inArray(staffSchedules.staffId, ids), eq(staffSchedules.weekday, weekdayOf(today)))) : [],
    ids.length
      ? db
          .select({ staffId: appointments.staffId, endsAt: appointments.endsAt, startsAt: appointments.startsAt, status: appointments.status })
          .from(appointments)
          .where(
            and(
              inArray(appointments.staffId, ids),
              inArray(appointments.status, ["booked", "confirmed", "checked_in", "in_service"]),
              lt(appointments.startsAt, new Date(now.getTime() + 45 * 60_000)),
              gt(appointments.endsAt, now),
            ),
          )
      : [],
    waitlist.length ? db.select({ id: services.id, name: services.name }).from(services).where(inArray(services.id, waitlist.map((w) => w.serviceId!).filter(Boolean))) : [],
  ]);
  const clock = ids.length ? await liveClock({ id: shopId, timeClock: shopClock?.timeClock }, today, ids, now) : null;
  const board = barbers
    .map((b) => {
      const here = scheds.filter((s) => s.staffId === b.id && s.shopId === shopId);
      const working = here.some((s) => s.startMin <= nowMin && s.endMin > nowMin);
      const elsewhere = scheds.some((s) => s.staffId === b.id && s.shopId !== shopId && s.startMin <= nowMin && s.endMin > nowMin);
      const mine = current.filter((c) => c.staffId === b.id).sort((a, z) => a.startsAt.getTime() - z.startsAt.getTime());
      const busyNow = mine.find((m) => m.startsAt <= now);
      const nextAt = mine.find((m) => m.startsAt > now)?.startsAt ?? null;
      const day = clock?.days.get(b.id);
      const clockedHere = (day?.status === "in" || day?.status === "break") && !day.elsewhereShopId;
      const onBreak = day?.status === "break" && clockedHere;
      const notIn = day?.status === "not_in";
      const hereNow = working || clockedHere;
      const state: "free" | "busy" | "off" = !hereNow ? "off" : busyNow || onBreak ? "busy" : "free";
      return {
        id: b.id,
        label: b.displayName,
        color: b.color,
        state: elsewhere && !clockedHere ? ("off" as const) : state,
        note: notIn ? "Not clocked in" : elsewhere && !clockedHere ? "At another shop" : onBreak ? "On break" : busyNow ? `Busy until ${busyNow.endsAt.toISOString()}` : nextAt ? `Next appt ${nextAt.toISOString()}` : hereNow ? "Open" : "Not working now",
        until: busyNow?.endsAt.toISOString() ?? nextAt?.toISOString() ?? null,
        untilKind: busyNow ? ("busy" as const) : nextAt ? ("next" as const) : null,
        seatable: seatableNow(day),
      };
    })
    .filter((b) => b.state !== "off" || scheds.some((s) => s.staffId === b.id && s.shopId === shopId));
  const seatable = board.filter((b) => b.seatable).map((b) => b.id);
  const [wait, briefs] = await Promise.all([estimateWait(shopId, seatable.length ? seatable : board.filter((b) => b.state !== "off").map((b) => b.id), now), briefsFor(ctx, waitlist.map((w) => w.customerId))]);

  return (
    <div className="mx-auto max-w-6xl">
      <PageHeader title="Walk-ins & waitlist" subtitle={seatable.length ? `${shop.name} · current quoted wait about ${wait} min` : `${shop.name} · nobody is clocked in`} />
      {barbers.length === 0 ? (
        <Empty title={`No barbers are set up at ${shop.name} yet`}>Walk-ins need at least one barber with hours at this shop. Add one under Staff &amp; schedules.</Empty>
      ) : (
        <WalkIns
          shopId={shopId}
          canAddPhone={policy.canAdd("phone")}
          entry={entryFields(policy)}
          canFamily={can(ctx, "clients.family")}
          services={catalog.filter((s) => s.kind === "service").map((s) => ({ id: s.id, name: s.name, durationMin: s.durationMin, priceCents: s.priceCents }))}
          barbers={board}
          waitlist={waitlist.map((w) => ({
            id: w.id,
            name: policy.typedName(w.name),
            hasPhone: !!w.phone,
            status: w.status,
            service: svcNames.find((s) => s.id === w.serviceId)?.name ?? "—",
            preferredStaffId: w.preferredStaffId,
            quotedWaitMin: w.quotedWaitMin,
            joinedAt: w.joinedAt.toISOString(),
            customerId: w.customerId,
            notes: (w.customerId && briefs.get(w.customerId)) || null,
          }))}
        />
      )}
    </div>
  );
}
