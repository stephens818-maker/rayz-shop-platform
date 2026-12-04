import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { and, asc, eq, gte, inArray, isNull, ne } from "drizzle-orm";
import { db } from "@/db";
import { shops, staff, timePunches } from "@/db/schema";
import { Badge, Card, CardHeader, Empty, Notice, PageHeader, Table, Td, Th, cx } from "@/components/ui";
import { FLAG_LABEL, METHOD_LABEL, PUNCH_LABEL, clockRuleText, punchBadges } from "@/domain/time-clock";
import { formatDate, formatTime, startOfLocalDay, todayLocal } from "@/lib/time";
import { workShopIds } from "@/server/auth/access";
import { can, guardPage, openShops } from "@/server/auth/staff";
import { breakReasons } from "@/server/block-reasons";
import { DEVICE_COOKIE, clockState, deviceFromToken, shopClocks } from "@/server/time-clock";
import { declarationRules } from "@/server/tips/declarations";
import { shopBarbers } from "@/server/catalog";
import { liveClock } from "@/server/clock-live";
import { ClockPanel, OpensEarlyForm, PinForm, TeamClock, type ClockShop, type TeamRow } from "./clock";

export const metadata: Metadata = { title: "Time clock" };

async function teamNow(list: { id: string; name: string }[]): Promise<TeamRow[]> {
  const today = todayLocal();
  const rows: TeamRow[] = [];
  for (const shop of list) {
    const [barbers, [clockRow]] = await Promise.all([
      shopBarbers(shop.id),
      db.select({ timeClock: shops.timeClock }).from(shops).where(eq(shops.id, shop.id)),
    ]);
    const ids = barbers.map((b) => b.id);
    const clock = ids.length ? await liveClock({ id: shop.id, timeClock: clockRow?.timeClock }, today, ids) : null;
    for (const b of barbers) {
      const day = clock?.days.get(b.id);
      rows.push({
        staffId: b.id,
        label: b.displayName,
        shopId: shop.id,
        shop: shop.name,
        status: day?.status ?? null,
        since: day?.since ? day.since.toISOString() : null,
        elsewhere: !!day?.elsewhereShopId,
      });
    }
  }
  return rows.sort((a, b) => a.shop.localeCompare(b.shop) || a.label.localeCompare(b.label));
}

export default async function ClockPage({ searchParams }: { searchParams: Promise<{ shop?: string; qr?: string; tag?: string }> }) {
  const ctx = await guardPage("/admin/clock");
  const sp = await searchParams;
  const proof = sp.shop && (sp.qr || sp.tag) ? { shopId: sp.shop, qr: sp.qr?.slice(0, 200), tag: sp.tag?.slice(0, 64) } : null;
  const me = ctx.staff.id;
  const seeTeam = ctx.staff.kind === "shop" || ctx.isOwner || can(ctx, "timeclock.edit_others") || can(ctx, "timesheet.edit") || can(ctx, "timesheet.approve");
  if (ctx.staff.kind !== "person") {
    const team = seeTeam ? await teamNow(openShops(ctx)) : [];
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <PageHeader title="Time clock" subtitle="A shop login doesn't punch. Each person clocks in with their own PIN." />
        <TeamClock rows={team} canPunch />
      </div>
    );
  }
  const now = new Date();
  const team = await workShopIds(me);
  const ids = [...new Set([...team, ...openShops(ctx).map((s) => s.id)])];
  const open = ids.length ? (await db.select({ id: shops.id }).from(shops).where(and(inArray(shops.id, ids), ne(shops.status, "archived")))).map((s) => s.id) : [];
  if (!open.length) return <Empty title="You aren't on a shop's team yet">Ask a manager to add you to a shop.</Empty>;
  const [state, clocks, today, [mine], reasons, tipRules] = await Promise.all([
    clockState(me, now),
    shopClocks(open),
    db
      .select({
        id: timePunches.id,
        type: timePunches.type,
        at: timePunches.at,
        shop: shops.name,
        method: timePunches.method,
        source: timePunches.source,
        flags: timePunches.flags,
        createdBy: timePunches.createdBy,
        editedAt: timePunches.editedAt,
        note: timePunches.note,
      })
      .from(timePunches)
      .innerJoin(shops, eq(shops.id, timePunches.shopId))
      .where(and(eq(timePunches.staffId, me), gte(timePunches.at, startOfLocalDay(todayLocal(now))), isNull(timePunches.voidedAt)))
      .orderBy(asc(timePunches.at)),
    db.select({ pin: staff.clockPinHash, opensEarly: staff.clockOpensEarly }).from(staff).where(eq(staff.id, me)),
    breakReasons(ctx.currentShopId),
    declarationRules(),
  ]);
  const earlyShops = clocks.filter((c) => c.settings.openEarly && team.includes(c.id)).map((c) => c.name);
  const primary = team.find((s) => open.includes(s)) ?? null;
  const list: ClockShop[] = clocks.map((c) => ({ id: c.id, name: c.name, gps: c.settings.methods.includes("gps"), photo: c.settings.photo, rule: clockRuleText() }));
  const device = await deviceFromToken((await cookies()).get(DEVICE_COOKIE)?.value ?? null);
  const teamRows = seeTeam ? await teamNow(clocks.map((c) => ({ id: c.id, name: c.name }))) : [];
  return (
    <div className={cx("mx-auto space-y-4", seeTeam ? "max-w-3xl" : "max-w-xl")}>
      <PageHeader
        title="Time clock"
        subtitle="Clock in when you start, take your breaks, clock out when you leave. Punch at the shop you're working at today."
        actions={
          can(ctx, "timesheet.own") ? (
            <Link href={`/admin/timesheets/${me}`} className="text-sm underline">
              My timesheet
            </Link>
          ) : undefined
        }
      />
      {state.stale && (
        <Notice>
          Your clock-in at {state.stale.shop} on {formatDate(state.stale.start)}{" "}
          at {formatTime(state.stale.start)} was never clocked out. A manager
          will fix it; you can clock in again now.
        </Notice>
      )}
      <ClockPanel
        shops={list}
        state={state.state}
        shiftShopId={state.shift?.shopId ?? null}
        since={state.shift?.start.toISOString() ?? null}
        breakSince={state.shift?.breakStart?.toISOString() ?? null}
        next={state.next}
        defaultShopId={primary}
        breakReasons={reasons}
        proof={proof}
        deviceShopId={device?.shopId ?? null}
        cashTips={tipRules.enabled && tipRules.atClockOut && can(ctx, "tips.own") ? { attestation: tipRules.attestation } : null}
      />
      {seeTeam && <TeamClock rows={teamRows} canPunch />}
      <Card>
        <CardHeader title="Today" subtitle={today.length ? undefined : "No punches yet today."} />
        {today.length > 0 && (
          <Table>
            <thead>
              <tr>
                <Th>Time</Th>
                <Th>Punch</Th>
                <Th>Shop</Th>
                <Th>How</Th>
              </tr>
            </thead>
            <tbody>
              {today.map((p) => {
                const shown = punchBadges({ type: p.type, source: p.source, staffId: me, createdBy: p.createdBy, editedAt: p.editedAt, note: p.note, flags: (p.flags as string[]) ?? [] }, ctx.staff.displayLabel);
                const ownMethod = shown.self && (p.method === "none" || p.method === "manager");
                return (
                <tr key={p.id}>
                  <Td>
                    {PUNCH_LABEL[p.type]}
                    {shown.self && (
                      <Badge tone="gray" className="ml-1">
                        {shown.self}
                      </Badge>
                    )}
                    {shown.flags.map((f) => (
                      <Badge key={f} tone="amber" className="ml-1">
                        {FLAG_LABEL[f]}
                      </Badge>
                    ))}
                  </Td>
                  <Td>{p.shop}</Td>
                  <Td>{ownMethod ? "Their PIN" : METHOD_LABEL[p.method]}</Td>
                </tr>
                );
              })}
            </tbody>
          </Table>
        )}
      </Card>
      {can(ctx, "timeclock.punch") && <PinForm hasPin={!!mine?.pin} />}
      {can(ctx, "timeclock.punch") && <OpensEarlyForm on={!!mine?.opensEarly} shops={earlyShops} />}
    </div>
  );
}
