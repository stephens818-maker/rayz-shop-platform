import { and, asc, eq, gt, gte, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { db, type DBorTx } from "@/db";
import { appointments, customers, shops, staff, staffSchedules, timeBlocks, timePunches } from "@/db/schema";
import { type ClockBlockKind, clockKindOf, effectiveEnd } from "@/domain/clock-blocks";
import { type LiveDay, affectedBy, lateClockIn, liveDay } from "@/domain/clock-live";
import { scheduledOn, shopClockSettings, type ClockRules, type ScheduleRow, type ShopClockSettings } from "@/domain/time-clock";
import { settingFor } from "./brand-sync/settings";
import { endOfLocalDay, startOfLocalDay, todayLocal, weekdayOf, type LocalDate } from "@/lib/time";

/**
 * Loads what src/domain/clock-live.ts needs for barbers at one shop on one day: their punches, their
 * schedule there, the brand's and the shop's clock rules and whether each lets an early clock-in
 * open slots. Used by availability (online booking and the staff picker), the calendar and Today.
 */

const HOUR = 3_600_000;

export interface LiveClock {
  settings: ShopClockSettings;
  days: Map<string, LiveDay>;
}

export interface LiveClockShop {
  id: string;
  timeClock: unknown;
  staffIds: readonly string[];
}

/** One shop. Booking and the calendar call this; the home page uses liveClocks so every shop shares one read. */
export async function liveClock(shop: { id: string; timeClock: unknown }, date: LocalDate, staffIds: readonly string[], now = new Date(), tx: DBorTx = db): Promise<LiveClock> {
  const all = await liveClocks([{ id: shop.id, timeClock: shop.timeClock, staffIds }], date, now, tx);
  return all.get(shop.id)!;
}

/**
 * The same clock day as liveClock, for several shops in one pass: punches, schedules, clock rules
 * and early-clock-in flags are each one query. A shop with nobody to check returns empty days.
 */
export async function liveClocks(rows: readonly LiveClockShop[], date: LocalDate, now = new Date(), tx: DBorTx = db): Promise<Map<string, LiveClock>> {
  const out = new Map<string, LiveClock>();
  const work = rows.filter((r) => r.staffIds.length);
  for (const r of rows) if (!r.staffIds.length) out.set(r.id, { settings: shopClockSettings(r.timeClock), days: new Map() });
  if (!work.length) return out;
  const staffIds = [...new Set(work.flatMap((r) => [...r.staffIds]))];
  const shopIds = [...new Set(work.map((r) => r.id))];
  const dayStart = startOfLocalDay(date);
  const dayEnd = endOfLocalDay(date);
  const weekday = weekdayOf(date);
  const [punches, scheds, rulesFor, permits] = await Promise.all([
    tx
      .select({ id: timePunches.id, staffId: timePunches.staffId, shopId: timePunches.shopId, type: timePunches.type, at: timePunches.at })
      .from(timePunches)
      .where(and(inArray(timePunches.staffId, staffIds), gte(timePunches.at, new Date(dayStart.getTime() - 36 * HOUR)), lt(timePunches.at, new Date(dayEnd.getTime() + 36 * HOUR)), isNull(timePunches.voidedAt))),
    tx
      .select({ staffId: staffSchedules.staffId, shopId: staffSchedules.shopId, weekday: staffSchedules.weekday, startMin: staffSchedules.startMin, endMin: staffSchedules.endMin })
      .from(staffSchedules)
      .where(and(inArray(staffSchedules.staffId, staffIds), inArray(staffSchedules.shopId, shopIds), eq(staffSchedules.weekday, weekday))),
    settingFor<ClockRules>("time_clock", shopIds, tx),
    tx.select({ id: staff.id, early: staff.clockOpensEarly }).from(staff).where(inArray(staff.id, staffIds)),
  ]);
  const allows = new Map(permits.map((p) => [p.id, p.early]));
  for (const shop of work) {
    const settings = shopClockSettings(shop.timeClock);
    const rules = rulesFor(shop.id);
    const ids = [...new Set(shop.staffIds)];
    const days = new Map<string, LiveDay>();
    for (const staffId of ids) {
      const rows: ScheduleRow[] = scheds.filter((s) => s.staffId === staffId && s.shopId === shop.id);
      days.set(
        staffId,
        liveDay({
          staffId,
          shopId: shop.id,
          punches: punches.filter((p) => p.staffId === staffId),
          dayStart,
          dayEnd,
          scheduled: scheduledOn(date, weekday, rows),
          now,
          shop: settings,
          rules,
          permitsEarly: allows.get(staffId) ?? false,
        }),
      );
    }
    out.set(shop.id, { settings, days });
  }
  return out;
}

export interface FalloutAppt {
  id: string;
  code: string;
  startsAt: Date;
  status: string;
  first: string | null;
}

export interface ShopFallout {
  shopId: string;
  shop: string;
  /** Not clocked in with their first appointment close (or begun). Only people who use the clock (a punch in the last 30 days). */
  late: { staffId: string; label: string; appt: FalloutAppt; minutesToGo: number }[];
  /** Clients booked inside a clock block: a break, an early clock-out or "Not in yet". */
  affected: { blockId: string; key: string; staffId: string; label: string; why: ClockBlockKind; start: Date; end: Date; open: boolean; appts: FalloutAppt[] }[];
}

const NONE = ["00000000-0000-0000-0000-000000000000"];

/** For Today and the cron's emails: at each of these shops today, who isn't clocked in for their first client, and which clock blocks have clients booked in them. */
export async function clockFallout(shopIds: readonly string[], now = new Date()): Promise<ShopFallout[]> {
  if (!shopIds.length) return [];
  const today = todayLocal(now);
  const ds = startOfLocalDay(today);
  const de = endOfLocalDay(today);
  const [shopRows, appts] = await Promise.all([
    db.select({ id: shops.id, name: shops.name, timeClock: shops.timeClock }).from(shops).where(inArray(shops.id, [...shopIds])),
    db
      .select({ id: appointments.id, code: appointments.code, shopId: appointments.shopId, staffId: appointments.staffId, startsAt: appointments.startsAt, endsAt: appointments.endsAt, status: appointments.status, first: customers.firstName })
      .from(appointments)
      .leftJoin(customers, eq(customers.id, appointments.customerId))
      .where(and(inArray(appointments.shopId, [...shopIds]), notInArray(appointments.status, ["cancelled", "no_show"]), gte(appointments.startsAt, ds), lt(appointments.startsAt, de)))
      .orderBy(asc(appointments.startsAt)),
  ]);
  const staffIds = [...new Set(appts.map((a) => a.staffId))];
  if (!staffIds.length) return [];
  const [labels, users] = await Promise.all([
    db.select({ id: staff.id, label: staff.displayLabel, kind: staff.kind }).from(staff).where(inArray(staff.id, staffIds)),
    db
      .selectDistinct({ id: timePunches.staffId })
      .from(timePunches)
      .where(and(inArray(timePunches.staffId, staffIds.length ? staffIds : NONE), gte(timePunches.at, new Date(now.getTime() - 30 * 24 * HOUR)))),
  ]);
  const label = new Map(labels.filter((l) => l.kind === "person").map((l) => [l.id, l.label]));
  const usesClock = new Set(users.map((u) => u.id));
  const blocks = await db
    .select({ id: timeBlocks.id, key: timeBlocks.clockKey, staffId: timeBlocks.staffId, shopId: timeBlocks.shopId, startsAt: timeBlocks.startsAt, endsAt: timeBlocks.endsAt, clockOpen: timeBlocks.clockOpen, overriddenAt: timeBlocks.overriddenAt })
    .from(timeBlocks)
    .where(and(eq(timeBlocks.source, "clock"), inArray(timeBlocks.shopId, [...shopIds]), inArray(timeBlocks.staffId, staffIds), lt(timeBlocks.startsAt, de), or(gt(timeBlocks.endsAt, now), eq(timeBlocks.clockOpen, true))))
    .orderBy(asc(timeBlocks.startsAt));
  const clockBlocks = blocks.map((b) => ({ ...b, endsAt: effectiveEnd(b, now), open: b.clockOpen && !b.overriddenAt, kind: clockKindOf(b.key) ?? ("break" as const) }));
  const clocks = await liveClocks(
    shopRows.map((s) => ({ id: s.id, timeClock: s.timeClock, staffIds: [...new Set(appts.filter((a) => a.shopId === s.id && label.has(a.staffId)).map((a) => a.staffId))] })),
    today,
    now,
  );
  const out: ShopFallout[] = [];
  for (const s of shopRows.sort((a, b) => a.name.localeCompare(b.name))) {
    const here = appts.filter((a) => a.shopId === s.id && label.has(a.staffId));
    if (!here.length) continue;
    const { settings, days } = clocks.get(s.id)!;
    const f: ShopFallout = { shopId: s.id, shop: s.name, late: [], affected: [] };
    const hit = affectedBy(
      clockBlocks.filter((b) => b.shopId === s.id),
      here,
    );
    for (const b of clockBlocks) {
      const inIt = hit.filter((a) => a.blockId === b.id);
      if (inIt.length) f.affected.push({ blockId: b.id, key: b.key!, staffId: b.staffId, label: label.get(b.staffId)!, why: b.kind, start: b.startsAt, end: b.endsAt, open: b.open, appts: inIt });
    }
    const notInYet = new Set(f.affected.filter((a) => a.why === "not_in").map((a) => a.staffId));
    for (const d of days.values()) {
      if (notInYet.has(d.staffId)) continue;
      const mine = here.filter((a) => a.staffId === d.staffId);
      const lateIn = usesClock.has(d.staffId) ? lateClockIn(d, mine[0] ?? null, now, settings.lateAlertMinutes) : null;
      if (lateIn) f.late.push({ staffId: d.staffId, label: label.get(d.staffId)!, appt: mine[0], minutesToGo: lateIn.minutesToGo });
    }
    f.late.sort((a, b) => a.appt.startsAt.getTime() - b.appt.startsAt.getTime());
    if (f.late.length || f.affected.length) out.push(f);
  }
  return out;
}

/** Changes whenever a punch or an appointment at this shop that day does: the calendar polls it and refreshes when it moves. */
export async function clockPulse(shopId: string, date: LocalDate): Promise<string> {
  const from = startOfLocalDay(date);
  const to = endOfLocalDay(date);
  const [p] = await db
    .select({ h: sql<string>`coalesce(md5(string_agg(${timePunches.id}::text || ${timePunches.at}::text || coalesce(${timePunches.voidedAt}::text, ''), ',' order by ${timePunches.id})), '')` })
    .from(timePunches)
    .where(and(eq(timePunches.shopId, shopId), gte(timePunches.at, new Date(from.getTime() - 36 * HOUR)), lt(timePunches.at, to)));
  const [a] = await db
    .select({ h: sql<string>`coalesce(md5(string_agg(${appointments.id}::text || ${appointments.status} || ${appointments.staffId}::text || ${appointments.startsAt}::text, ',' order by ${appointments.id})), '')` })
    .from(appointments)
    .where(and(eq(appointments.shopId, shopId), lt(appointments.startsAt, to), gt(appointments.endsAt, from)));
  const [b] = await db
    .select({ h: sql<string>`coalesce(md5(string_agg(${timeBlocks.id}::text || ${timeBlocks.startsAt}::text || ${timeBlocks.endsAt}::text, ',' order by ${timeBlocks.id})), '')` })
    .from(timeBlocks)
    .where(and(or(isNull(timeBlocks.shopId), eq(timeBlocks.shopId, shopId)), lt(timeBlocks.startsAt, to), gt(timeBlocks.endsAt, from)));
  return `${p?.h ?? ""}.${a?.h ?? ""}.${b?.h ?? ""}`;
}
