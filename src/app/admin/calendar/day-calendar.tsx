"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import { ClientNotesBrief } from "@/components/client-notes-brief";
import { PinIcon } from "@/components/pin-icon";
import { ConfettiIcon } from "@/components/celebration";
import { ClientBadges } from "@/components/client-badges";
import { actionFirst } from "@/domain/badges";
import {
  Badge,
  Button,
  Field,
  Input,
  LinkButton,
  Notice,
  Select,
  StarBadge,
  StatusBadge,
  Textarea,
  cx,
} from "@/components/ui";
import { ConflictConfirm } from "@/components/conflict-confirm";
import { useHotkeys } from "@/components/hotkeys";
import { columnsThatFit } from "@/domain/calendar-layout";
import { clearVisitOffered, restoreOffered, shownBookingStatus } from "@/domain/booking-status";
import { deskPin } from "@/components/desk-pin";
import { canDragAppointment, endShorterThanService, resizeEndMin } from "@/domain/calendar-desk";
import { toast } from "@/components/toast";
import { useAction as useServerAction } from "@/components/use-action";
import { ClientHitRow, FamilyPickList } from "@/components/client-hit";
import { togglePartyMember } from "@/domain/family";
import {
  AddChildInline,
  FamilyParty,
  PartyMember,
} from "@/components/family-party";
import {
  addChildAction,
  householdMembersAction,
  setAppointmentMemberAction,
  staffFamilyBookingAction,
} from "@/app/admin/customers/family-actions";
import type { ClientHit } from "@/domain/client-search";
import {
  type PickReason,
  ReasonDot,
  ReasonPicker,
} from "@/components/reason-picker";
import { reasonText } from "@/domain/block-reasons";
import type { BookedConflict } from "@/server/staff-time";
import { INTERVAL_SOURCE_LABEL } from "@/domain/timing";
import type {
  CalAppt,
  CalBlock,
  CalClock,
  CalColumn,
  CalGroup,
  DayCalendarData,
} from "@/server/calendar";
import {
  CLOCK_HOLD_LABEL,
  LIVE_STATUS_LABEL,
  callInHref,
} from "@/domain/clock-live";
import {
  calendarPulseAction,
  createBlockAction,
  createStaffAppointmentAction,
  deleteBlockAction,
  overrideClockBlockAction,
  releaseClockBlockAction,
  resetClockBlockAction,
  moveAppointmentAction,
  resizeAppointmentAction,
  searchCustomersAction,
  setStatusAction,
  sendToCheckoutAction,
  staffOpeningsAction,
  startCheckoutAction,
  columnClockAction,
  columnPunchAction,
} from "./actions";
import {
  cancelGroupStaffAction,
  checkInGroupAction,
  groupDepositAction,
  groupNoShowAction,
  groupSendToCheckoutAction,
  groupSplitTicketsAction,
  groupTicketAction,
  staffBookGroupAction,
  staffGroupOptionsAction,
} from "./group-actions";
import {
  GroupLinkIcon,
  GroupOptionsPicker,
  type GroupOption,
  type GroupOptions,
  optionKey,
  seatsOf,
} from "@/components/group-options";
import { ContactClient } from "../customers/privacy";
import { ServiceTimesBox } from "./service-times-panel";
import { AppointmentMessages } from "./appointment-messages";
import { ClientEntryFields, entryPayload, type EntryField, type EntryValues } from "@/components/client-entry-fields";
import { formatTime, snapQuarterHour } from "@/lib/time";
import { ClockInput } from "@/components/time-input";
import { formatTimeOfDay } from "@/lib/time-parse";

const PX = 1.6; // pixels per minute
const SNAP = 15;
const PULSE_MS = 15_000;

/** Row lines: each barber on their own interval, or one granularity for the whole shop. Booking always follows the barber's grid. */
type Grid = "barber" | 15 | 30 | 60;
const GRIDS: { value: Grid; label: string }[] = [
  { value: "barber", label: "Each barber" },
  { value: 15, label: "15" },
  { value: 30, label: "30" },
  { value: 60, label: "60" },
];
const GRID_KEY = "rayz.calendar.grid";

/** Where each stretch this barber works starts and ends (inside shop hours), in minutes after midnight. */
function stretches(col: CalColumn, data: DayCalendarData) {
  const close = data.closeMin ?? 24 * 60;
  return col.gridStarts.map((g) => ({
    start: g,
    end: Math.min(
      close,
      ...col.spans
        .filter((sp) => sp.startMin <= g && sp.endMin > g)
        .map((sp) => sp.endMin),
    ),
  }));
}

/** Row lines for one column: their grid inside the stretches they work, or the shop-wide granularity. */
function gridLines(
  col: CalColumn,
  data: DayCalendarData,
  grid: Grid,
): number[] {
  const out: number[] = [];
  if (grid === "barber") {
    for (const st of stretches(col, data))
      for (let m = st.start; m < st.end; m += col.intervalMin) out.push(m);
  } else {
    for (let m = data.rangeStart; m < data.rangeEnd; m += grid) out.push(m);
  }
  return out.filter((m) => m % 60 !== 0);
}

/** A drag lands on a 15-minute mark from midnight. The barber's own interval still draws the row lines. */

type Svc = {
  id: string;
  name: string;
  kind: "service" | "addon";
  priceCents: number;
  durationMin: number;
};

const money = (c: number) => `$${(c / 100).toFixed(c % 100 ? 2 : 0)}`;
const label = (min: number) => formatTimeOfDay(min);
const hhmm = (min: number) =>
  `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;
const fromHHMM = (s: string) => {
  const [h, m] = s.split(":").map(Number);
  return h * 60 + (m || 0);
};
function shiftDate(d: string, n: number) {
  const dt = new Date(`${d}T12:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + n);
  return dt.toISOString().slice(0, 10);
}
function prettyDate(d: string) {
  return new Date(`${d}T12:00:00Z`).toLocaleDateString("en-US", {
    weekday: "long",
    month: "long",
    day: "numeric",
    timeZone: "UTC",
  });
}
/** The block's reason as written on it; time off says so unless the reason is already just "Time off". */
export function blockLabel(
  b: Pick<
    CalColumn["blocks"][number],
    "label" | "kind" | "category" | "hidden"
  >,
) {
  if ((b.kind === "day_off" || b.category === "time_off") && !b.hidden)
    return `Off · ${b.label}`;
  return b.label;
}

/** Hover text for a block: the reason with its note, and when. */
export function blockTitle(b: CalColumn["blocks"][number]) {
  return `${reasonText(b)} · ${label(b.startMin)}–${label(Math.min(b.endMin, 24 * 60 - 1))}${b.recurring ? " · repeats" : ""}${b.clock ? ` · from the time clock${b.clock.open ? ", still going" : ""}` : ""}`;
}

/** A link to the same date and barber in the other view. */
export function ViewToggle({
  view,
  date,
  staffId,
  shopId,
}: {
  view: "day" | "week" | "list";
  date: string;
  staffId?: string | null;
  shopId?: string | null;
}) {
  const href = (v: "day" | "week" | "list") =>
    `/admin/calendar?${new URLSearchParams({ ...(v !== "day" ? { view: v } : {}), date, ...(shopId ? { shop: shopId } : {}), ...(staffId && v !== "day" ? { staff: staffId } : {}) })}`;
  return (
    <div
      className="flex rounded-lg ring-1 ring-zinc-300"
      role="group"
      aria-label="Calendar view"
    >
      {(["day", "week", "list"] as const).map((v) => (
        <Link
          key={v}
          href={href(v)}
          aria-current={view === v ? "page" : undefined}
          className={cx(
            "h-9 px-3 text-sm font-medium leading-9 first:rounded-l-lg last:rounded-r-lg",
            view === v ? "bg-ink-900 text-white" : "hover:bg-zinc-100",
          )}
        >
          {v === "day" ? "Day" : v === "week" ? "Week" : "List"}
        </Link>
      ))}
    </div>
  );
}

const APPT_STYLE: Record<string, string> = {
  booked: "bg-sky-50 ring-sky-200 text-sky-950",
  confirmed: "bg-sky-100 ring-sky-300 text-sky-950",
  checked_in: "bg-amber-100 ring-amber-300 text-amber-950",
  in_service: "bg-violet-100 ring-violet-300 text-violet-950",
  finished: "bg-emerald-50 ring-emerald-200 text-emerald-900",
  completed: "bg-emerald-50 ring-emerald-200 text-emerald-950",
  cancelled: "bg-zinc-50 ring-zinc-200 text-zinc-400 line-through opacity-70",
  no_show: "bg-red-50 ring-red-200 text-red-800 opacity-80",
};

type Panel =
  | { kind: "appt"; col: CalColumn; appt: CalAppt }
  | { kind: "block"; col: CalColumn; block: CalColumn["blocks"][number] }
  | { kind: "new"; col: CalColumn; startMin: number; endMin: number };

function defaultSlotLen(services: Svc[]) {
  const d = services.find((s) => s.kind === "service")?.durationMin ?? 30;
  return Math.max(SNAP, Math.round(d / SNAP) * SNAP);
}

export function DayCalendar({
  data,
  today,
  nowMin,
  services,
  canManage,
  meId,
  othersReadOnly = false,
  initialApptId,
  reasons,
  celebrating,
}: {
  /** Today's milestones by barber, for the confetti on their column. */
  celebrating: Record<string, string[]>;
  data: DayCalendarData;
  today: string;
  nowMin: number | null;
  services: Svc[];
  canManage: {
    walkins: boolean;
    sales: boolean;
    schedules: boolean;
    clients: boolean;
    message: boolean;
    entry: EntryField[];
    correctTimes: boolean;
    callIns: boolean;
    clockBlocks: boolean;
    family: boolean;
    backEntry: boolean;
    clock: boolean;
    clockOthers: boolean;
  };
  meId: string;
  /** They see every column but act only on their own ("calendar.view_all" without "calendar.manage"). */
  othersReadOnly?: boolean;
  initialApptId: string | null;
  /** What the block picker offers. */
  reasons: PickReason[];
}) {
  const router = useRouter();
  const [panel, setPanel] = useState<Panel | null>(() => {
    if (!initialApptId) return null;
    for (const col of data.columns) {
      const appt = col.appts.find((a) => a.id === initialApptId);
      if (appt) return { kind: "appt", col, appt };
    }
    return null;
  });
  const [hideCancelled, setHideCancelled] = useState(true);
  const [grid, setGrid] = useState<Grid>("barber");
  useEffect(() => {
    const saved = window.localStorage.getItem(GRID_KEY);
    if (saved) setGrid(saved === "barber" ? "barber" : (Number(saved) as Grid));
  }, []);
  const pickGrid = (g: Grid) => {
    setGrid(g);
    window.localStorage.setItem(GRID_KEY, String(g));
  };
  const mixed = new Set(data.columns.map((c) => c.intervalMin)).size > 1;
  const move = useAction();
  const [dragging, setDragging] = useState<{
    appt: CalAppt;
    grabMin: number;
  } | null>(null);
  const [ghost, setGhost] = useState<{
    colId: string;
    startMin: number;
  } | null>(null);
  const [moved, setMoved] = useState<{
    id: string;
    colId: string;
    startMin: number;
    appt: CalAppt;
  } | null>(null);
  const dropOn = (appt: CalAppt, colId: string, startMin: number) => {
    const col = data.columns.find((c) => c.id === colId);
    setDragging(null);
    setGhost(null);
    if (!col) return;
    const fromId = data.columns.find((c) => c.appts.some((x) => x.id === appt.id))?.id;
    if (startMin === appt.startMin && fromId === col.id) return;
    setMoved({ id: appt.id, colId: col.id, startMin, appt });
    move.run(
      () => moveAppointmentAction(appt.id, col.id, data.date, startMin, { desk: deskPin() }),
      () => setMoved(null),
      `Moved to ${label(startMin)} with ${col.label}`,
    );
  };
  useEffect(() => {
    if (move.error) setMoved(null);
  }, [move.error]);
  const scroller = useRef<HTMLDivElement>(null);
  const [perView, setPerView] = useState(data.columns.length);
  const [page, setPage] = useState(() => {
    const i = panel?.kind === "appt" ? data.columns.findIndex((c) => c.id === panel.col.id) : -1;
    return i > 0 ? i : 0;
  });
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const fit = () => setPerView(columnsThatFit(el.clientWidth));
    fit();
    const ro = new ResizeObserver(fit);
    ro.observe(el);
    return () => ro.disconnect();
  }, [data.columns.length]);
  const pages = Math.max(1, Math.ceil(data.columns.length / Math.max(1, perView)));
  const pageAt = Math.min(Math.floor(page / Math.max(1, perView)), pages - 1);
  const first = pageAt * perView;
  const visible = pages > 1 ? data.columns.slice(first, first + perView) : data.columns;
  const turn = (d: number) => setPage(Math.max(0, Math.min(pages - 1, pageAt + d)) * perView);

  useEffect(() => {
    const t = setInterval(() => router.refresh(), 60_000);
    return () => clearInterval(t);
  }, [router]);

  // Punches and bookings show up within seconds: poll a fingerprint of the day, refresh when it moves.
  const pulse = useRef<string | null>(null);
  const isToday = data.date === today;
  useEffect(() => {
    if (!isToday) return;
    let live = true;
    pulse.current = null;
    const tick = async () => {
      if (document.hidden) return;
      const r = await calendarPulseAction({
        shopId: data.shop.id,
        date: data.date,
      });
      if (!live || !r.ok) return;
      if (pulse.current !== null && pulse.current !== r.data) router.refresh();
      pulse.current = r.data;
    };
    void tick();
    const t = setInterval(tick, PULSE_MS);
    return () => {
      live = false;
      clearInterval(t);
    };
  }, [isToday, data.shop.id, data.date, router]);

  // Keep the open panel in sync after refreshes.
  useEffect(() => {
    if (panel?.kind !== "appt") return;
    const col = data.columns.find((c) => c.id === panel.col.id);
    const appt = col?.appts.find((a) => a.id === panel.appt.id);
    if (col && appt && appt !== panel.appt)
      setPanel({ kind: "appt", col, appt });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  useEffect(() => {
    if (nowMin !== null && scroller.current)
      scroller.current.scrollTop = Math.max(
        0,
        (nowMin - data.rangeStart - 60) * PX,
      );
  }, [nowMin, data.rangeStart]);

  const height = (data.rangeEnd - data.rangeStart) * PX;
  const hours = useMemo(() => {
    const out: number[] = [];
    for (let m = data.rangeStart; m < data.rangeEnd; m += 60) out.push(m);
    return out;
  }, [data.rangeStart, data.rangeEnd]);

  const all = data.columns.flatMap((c) => c.appts);
  const active = all.filter(
    (a) => !["cancelled", "no_show"].includes(a.status),
  );
  const counts = {
    total: active.length,
    waiting: all.filter((a) => a.status === "checked_in").length,
    inChair: all.filter((a) => shownBookingStatus(a.status, !!a.times?.finished) === "in_service").length,
    done: all.filter((a) => a.status === "completed" && a.saleStatus !== "refunded").length,
    est: active.reduce((s, a) => s + a.estimateCents, 0),
  };
  const heldCount = all.filter((a) => a.clockHold).length;
  const clocked = data.columns.some(
    (c) => c.clock && (c.clock.worked.length > 0 || c.clock.status !== null),
  );
  const go = (d: string) => router.push(`/admin/calendar?${new URLSearchParams({ date: d, shop: data.shop.id })}`);
  useHotkeys(
    {
      t: () => go(today),
      arrowleft: () => go(shiftDate(data.date, -1)),
      arrowright: () => go(shiftDate(data.date, 1)),
      "[": () => (pages > 1 ? turn(-1) : false),
      "]": () => (pages > 1 ? turn(1) : false),
      w: () => router.push(`/admin/calendar?${new URLSearchParams({ view: "week", date: data.date, ...(data.columns.length === 1 ? { staff: data.columns[0].id } : {}) })}`),
      ...(canManage.walkins ? { n: () => router.push("/admin/walk-ins") } : {}),
    },
    { enabled: !panel },
  );
  const legend = [
    ...new Map(
      data.columns
        .flatMap((c) => c.blocks)
        .map((b) => [b.label, { label: b.label, color: b.color }]),
    ).values(),
  ];

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">
            {data.shop.name}
          </div>
          <h1 className="text-xl font-semibold tracking-tight sm:text-2xl">
            {prettyDate(data.date)}
          </h1>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex rounded-lg ring-1 ring-zinc-300">
            <button
              className="h-9 px-3 text-sm hover:bg-zinc-100"
              onClick={() => go(shiftDate(data.date, -1))}
              aria-label="Previous day"
            >
              ‹
            </button>
            <button
              className="h-9 border-x border-zinc-300 px-3 text-sm font-medium hover:bg-zinc-100"
              onClick={() => go(today)}
            >
              Today
            </button>
            <button
              className="h-9 px-3 text-sm hover:bg-zinc-100"
              onClick={() => go(shiftDate(data.date, 1))}
              aria-label="Next day"
            >
              ›
            </button>
          </div>
          <input
            type="date"
            aria-label="Go to date"
            value={data.date}
            onChange={(e) => e.target.value && go(e.target.value)}
            className="h-9 rounded-lg px-2 text-sm ring-1 ring-zinc-300"
          />
          <ViewToggle
            view="day"
            date={data.date}
            staffId={data.columns.length === 1 ? data.columns[0].id : null}
            shopId={data.shop.id}
          />
          {canManage.walkins && (
            <LinkButton href="/admin/walk-ins" size="sm" className="h-9">
              + Walk-in
            </LinkButton>
          )}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Badge tone="blue">{counts.total} booked</Badge>
        <Badge tone="amber">{counts.waiting} waiting</Badge>
        <Badge tone="violet">{counts.inChair} in chair</Badge>
        <Badge tone="green">{counts.done} done</Badge>
        {canManage.sales && <Badge>{money(counts.est)} est.</Badge>}
        {heldCount > 0 && (
          <Badge tone="red">{heldCount} held by the clock</Badge>
        )}
        {isToday && (
          <span
            className="flex items-center gap-1 text-zinc-500"
            title="The time clock and bookings update by themselves every few seconds"
          >
            <span className="relative flex size-2">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-emerald-400 opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-emerald-500" />
            </span>
            Live
          </span>
        )}
        <div className="ml-auto flex items-center gap-2 text-zinc-600">
          <span id="grid-label">Rows</span>
          <div
            role="radiogroup"
            aria-labelledby="grid-label"
            className="inline-flex divide-x divide-zinc-200 rounded-md ring-1 ring-zinc-300"
          >
            {GRIDS.map((g) => (
              <button
                key={g.value}
                type="button"
                role="radio"
                aria-checked={grid === g.value}
                title={
                  g.value === "barber"
                    ? "Each barber's own slot interval"
                    : `Every ${g.value} minutes for the whole shop`
                }
                onClick={() => pickGrid(g.value)}
                className={cx(
                  "h-7 px-2 font-medium first:rounded-l-md last:rounded-r-md",
                  grid === g.value
                    ? "bg-ink-900 text-white"
                    : "bg-white hover:bg-zinc-50",
                )}
              >
                {g.label}
              </button>
            ))}
          </div>
        </div>
        <label className="flex items-center gap-1.5 text-zinc-600">
          <input
            type="checkbox"
            checked={hideCancelled}
            onChange={(e) => setHideCancelled(e.target.checked)}
          />{" "}
          Hide cancelled
        </label>
      </div>

      {data.closed && (
        <Notice tone="amber">
          {data.closed}. Booking is off for this day.
        </Notice>
      )}
      {data.off.length > 0 && (
        <div
          className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg bg-violet-50 px-3 py-2 text-sm text-violet-950 ring-1 ring-violet-200"
          aria-label="Off today"
        >
          <span className="font-semibold">
            Off {data.date === today ? "today" : "this day"}:
          </span>
          {data.off.map((o) => (
            <span key={o.staffId}>
              <span className="font-medium">{o.label}</span>{" "}
              <span className="text-violet-800">
                {o.allDay
                  ? `(${o.spans[0]?.reason ?? "Time off"}, all day)`
                  : o.spans.length
                    ? `(${o.spans.map((s) => `${s.reason} ${label(s.startMin)}–${label(Math.min(s.endMin, 24 * 60 - 1))}`).join(", ")})`
                    : ""}
                {o.pending && " · time off requested, waiting for a manager"}
              </span>
            </span>
          ))}
        </div>
      )}
      {move.error && (
        <div role="alert">
          <Notice tone="red">Couldn&apos;t move it: {move.error}</Notice>
        </div>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-between gap-2 text-sm" data-testid="barber-pager">
          <span className="text-zinc-600">
            Barbers {first + 1}–{first + visible.length} of {data.columns.length}
            <span className="ml-2 hidden text-xs text-zinc-400 sm:inline">[ and ] to page</span>
          </span>
          <div className="flex items-center">
            {Array.from({ length: pages }, (_, i) => {
              const from = i * perView + 1;
              const to = Math.min(data.columns.length, (i + 1) * perView);
              return (
                <button
                  key={i}
                  type="button"
                  onClick={() => setPage(i * perView)}
                  aria-label={from === to ? `Barber ${from}` : `Barbers ${from} to ${to}`}
                  aria-current={i === pageAt ? "true" : undefined}
                  className="group grid size-6 place-items-center rounded-full"
                >
                  <span className={cx("size-2.5 rounded-full", i === pageAt ? "bg-ink-900" : "bg-zinc-300 group-hover:bg-zinc-400")} />
                </button>
              );
            })}
            <div className="ml-2 flex rounded-lg ring-1 ring-zinc-300">
              {([-1, 1] as const).map((d) => (
                <button
                  key={d}
                  type="button"
                  className="h-8 px-3 hover:bg-zinc-100 disabled:opacity-40"
                  disabled={d < 0 ? pageAt === 0 : pageAt === pages - 1}
                  onClick={() => turn(d)}
                  onDragEnter={() => dragging && turn(d)}
                  aria-label={d < 0 ? "Previous barbers" : "Next barbers"}
                >
                  {d < 0 ? "‹" : "›"}
                </button>
              ))}
            </div>
          </div>
        </div>
      )}
      {data.columns.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-300 bg-white px-6 py-12 text-center">
          <div className="text-sm font-medium">
            No barbers scheduled at {data.shop.name} on this day
          </div>
          <div className="mt-1 text-sm text-zinc-500">
            {canManage.schedules ? (
              <>
                Add weekly hours under{" "}
                <Link className="underline" href="/admin/staff">
                  Staff &amp; schedules
                </Link>
                . Customers see &ldquo;No barbers are taking bookings&rdquo;
                until then.
              </>
            ) : (
              "Nothing on the books."
            )}
          </div>
        </div>
      ) : (
        <div className="overflow-hidden rounded-xl bg-white ring-1 ring-zinc-200">
          <div
            ref={scroller}
            className="max-h-[calc(100dvh-14rem)] overflow-y-auto overflow-x-hidden"
          >
            <div className="flex min-w-full">
              {/* time gutter */}
              <div className="sticky left-0 z-20 w-14 shrink-0 border-r border-zinc-200 bg-white">
                <div
                  className={cx(
                    "sticky top-0 z-10 border-b border-zinc-200 bg-white",
                    clocked ? "h-16" : "h-11",
                  )}
                />
                <div className="relative" style={{ height }}>
                  {hours.map((m) => (
                    <div
                      key={m}
                      className="absolute right-1.5 -translate-y-1/2 text-[11px] text-zinc-500"
                      style={{ top: (m - data.rangeStart) * PX }}
                    >
                      {m === data.rangeStart ? "" : label(m)}
                    </div>
                  ))}
                </div>
              </div>
              {visible.map((col) => (
                <Column
                  key={col.id}
                  col={col}
                  celebrating={celebrating[col.id] ?? []}
                  data={data}
                  height={height}
                  hours={hours}
                  grid={grid}
                  nowMin={nowMin}
                  hideCancelled={hideCancelled}
                  clocked={clocked}
                  canClock={canManage.clock && (canManage.clockOthers || col.id === meId)}
                  selectedId={panel?.kind === "appt" ? panel.appt.id : null}
                  readOnly={othersReadOnly && col.id !== meId}
                  onAppt={(appt) => setPanel({ kind: "appt", col, appt })}
                  onBlock={(block) => setPanel({ kind: "block", col, block })}
                  onEmpty={(startMin, endMin) =>
                    setPanel({ kind: "new", col, startMin, endMin })
                  }
                  defaultLen={defaultSlotLen(services)}
                  drag={{
                    active: dragging,
                    ghost: ghost?.colId === col.id ? ghost.startMin : null,
                    moved,
                    begin: (appt, grabMin) => setDragging({ appt, grabMin }),
                    hover: (colId, startMin) => {
                      setGhost({ colId, startMin });
                    },
                    drop: dropOn,
                    end: () => {
                      setDragging(null);
                      setGhost(null);
                    },
                  }}
                />
              ))}
            </div>
          </div>
        </div>
      )}

      <div className="flex flex-wrap gap-3 text-xs text-zinc-500">
        <span className="flex items-center gap-1">
          <span className="inline-block h-3 w-3 rounded-sm shade-off ring-1 ring-zinc-200" />{" "}
          Not working
        </span>
        {legend.map((r) => (
          <span key={r.label} className="flex items-center gap-1">
            <span
              className="shade-reason inline-block h-3 w-3 rounded-sm"
              style={{ ["--reason" as string]: r.color }}
            />{" "}
            {r.label}
          </span>
        ))}
        <span className="flex items-center gap-1">
          <span className="inline-block h-3 w-3 rounded-sm bg-zinc-200" /> At
          another shop
        </span>
        <span className="flex items-center gap-1">
          <span className="inline-block h-3 w-3 rounded-sm shade-buffer ring-1 ring-zinc-200" />{" "}
          Prep or cleanup
        </span>
        {clocked && (
          <>
            <span className="flex items-center gap-1">
              <span className="inline-block h-3 w-1 rounded-sm bg-emerald-500" />{" "}
              Clocked in
            </span>
            <span className="flex items-center gap-1">
              <span className="inline-block h-3 w-1 rounded-sm bg-red-500" />{" "}
              Late or left early
            </span>
            <span className="flex items-center gap-1">
              <span aria-hidden>⏱</span> Blocked by the time clock
            </span>
          </>
        )}
        <span>
          Click an empty spot to book or block time.
          {mixed && grid === "barber"
            ? " Each column's rows follow that barber's slot interval."
            : ""}
        </span>
      </div>

      {panel && (
        <SidePanel onClose={() => setPanel(null)}>
          {panel.kind === "appt" && (
            <ApptPanel
              appt={panel.appt}
              col={panel.col}
              group={
                panel.appt.groupId
                  ? (data.groups[panel.appt.groupId] ?? null)
                  : null
              }
              canManage={canManage}
              onDone={() => setPanel(null)}
            />
          )}
          {panel.kind === "block" && (
            <BlockPanel
              block={panel.block}
              col={panel.col}
              date={data.date}
              canOverride={canManage.clockBlocks}
              canCallIn={canManage.callIns}
              onDone={() => setPanel(null)}
            />
          )}
          {panel.kind === "new" && (
            <NewPanel
              key={`${panel.col.id}:${panel.startMin}:${panel.endMin}`}
              col={panel.col}
              data={data}
              startMin={panel.startMin}
              endMin={panel.endMin}
              services={services}
              entry={canManage.entry}
              canFamily={canManage.family}
              backEntry={!!canManage.backEntry}
              nowMin={nowMin}
              reasons={reasons}
              onDone={() => setPanel(null)}
            />
          )}
        </SidePanel>
      )}
    </div>
  );
}

const COLUMN_PUNCH = { in: "Clock in", out: "Clock out", break_start: "Out to lunch", break_end: "In from lunch" } as const;

function ColumnClock({ staffId, shopId }: { staffId: string; shopId: string }) {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<{ state: string; next: (keyof typeof COLUMN_PUNCH)[]; since: string | null } | null>(null);
  const [staffPin, setStaffPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const load = () =>
    start(async () => {
      const r = await columnClockAction({ staffId, shopId });
      if (r.ok) {
        setStatus(r.data);
        setError(null);
      } else setError(r.error);
    });
  return (
    <div className="relative min-w-0">
      <button
        type="button"
        data-testid="staff-clock"
        className="shrink-0 rounded px-1.5 py-0.5 text-[11px] font-medium text-zinc-600 ring-1 ring-zinc-200 hover:bg-zinc-50"
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next) load();
        }}
      >
        Clock
      </button>
      {open && (
        <div className="absolute left-0 top-full z-40 mt-1 w-56 space-y-2 rounded-lg bg-white p-3 text-left shadow-lg ring-1 ring-zinc-200" data-testid="column-clock">
          <div className="text-xs text-zinc-600">
            {status?.state === "working" && status.since
              ? `Clocked in since ${formatTime(status.since)}`
              : status?.state === "on_break"
                ? "Out to lunch"
                : status
                  ? "Clocked out"
                  : "Checking the clock…"}
          </div>
          {error && <p className="text-xs text-red-700">{error}</p>}
          <Input type="password" inputMode="numeric" autoComplete="off" maxLength={6} placeholder="Their PIN" aria-label="Staff PIN" value={staffPin} onChange={(e) => setStaffPin(e.target.value.replace(/\D/g, ""))} />
          <div className="grid grid-cols-1 gap-1">
            {(status?.next ?? []).map((t) => (
              <Button
                key={t}
                size="sm"
                disabled={pending || staffPin.length < 4}
                onClick={() =>
                  start(async () => {
                    const r = await columnPunchAction({ staffId, shopId, type: t, staffPin, desk: deskPin() });
                    if (!r.ok) return setError(r.error);
                    setStaffPin("");
                    setStatus({ state: r.data.state, next: r.data.next, since: r.data.since });
                    setError(null);
                  })
                }
              >
                {COLUMN_PUNCH[t]}
              </Button>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}

function Column({
  col,
  celebrating,
  data,
  height,
  hours,
  grid,
  nowMin,
  hideCancelled,
  clocked,
  canClock = false,
  selectedId,
  readOnly = false,
  onAppt,
  onBlock,
  onEmpty,
  defaultLen,
  drag,
}: {
  col: CalColumn;
  celebrating: string[];
  data: DayCalendarData;
  height: number;
  hours: number[];
  grid: Grid;
  nowMin: number | null;
  hideCancelled: boolean;
  /** Some column has clock data, so headers make room for the status line. */
  clocked: boolean;
  /** Today's column, and they may punch this person from the heading. */
  canClock?: boolean;
  selectedId: string | null;
  /** Someone else's column they may only look at. */
  readOnly?: boolean;
  onAppt: (a: CalAppt) => void;
  onBlock: (b: CalColumn["blocks"][number]) => void;
  onEmpty: (startMin: number, endMin: number) => void;
  /** A click with no drag books this many minutes. */
  defaultLen: number;
  drag: {
    active: { appt: CalAppt; grabMin: number } | null;
    ghost: number | null;
    moved: {
      id: string;
      colId: string;
      startMin: number;
      appt: CalAppt;
    } | null;
    begin: (a: CalAppt, grabMin: number) => void;
    hover: (colId: string, startMin: number) => void;
    drop: (appt: CalAppt, colId: string, startMin: number) => void;
    end: () => void;
  };
}) {
  const resize = useServerAction();
  // The saved end arrives on the next refresh. Until then the tile uses the end the drag just picked.
  const [ends, setEnds] = useState<Record<string, number>>({});
  useEffect(() => {
    setEnds((m) => {
      let changed = false;
      const next = { ...m };
      for (const a of col.appts) {
        if (next[a.id] === a.endMin) {
          delete next[a.id];
          changed = true;
        }
      }
      return changed ? next : m;
    });
  }, [col.appts]);
  useEffect(() => {
    if (resize.error) setEnds({});
  }, [resize.error]);
  const top = (m: number) =>
    (Math.max(m, data.rangeStart) - data.rangeStart) * PX;
  const h = (s: number, e: number) =>
    Math.max(
      0,
      (Math.min(e, data.rangeEnd) - Math.max(s, data.rangeStart)) * PX,
    );
  // Off-hours = complement of working spans (and time an early clock-in opened) within the visible range.
  const spans = [
    ...col.spans,
    ...(col.clock?.early ? [col.clock.early] : []),
  ].sort((a, b) => a.startMin - b.startMin);
  const off: { s: number; e: number }[] = [];
  let cur = data.rangeStart;
  for (const sp of spans) {
    if (sp.startMin > cur) off.push({ s: cur, e: sp.startMin });
    cur = Math.max(cur, sp.endMin);
  }
  if (cur < data.rangeEnd) off.push({ s: cur, e: data.rangeEnd });
  const own = col.appts.filter(
    (a) => !hideCancelled || a.status !== "cancelled",
  );
  const incoming =
    drag.moved &&
    drag.moved.colId === col.id &&
    !own.some((a) => a.id === drag.moved!.id)
      ? [drag.moved.appt]
      : [];
  const appts = [...own, ...incoming];
  const booked = col.appts.filter(
    (a) => !["cancelled", "no_show"].includes(a.status),
  ).length;
  const lines = useMemo(() => gridLines(col, data, grid), [col, data, grid]);
  const holding = appts.filter(
    (a) => !["cancelled", "no_show", "completed"].includes(a.status),
  );
  const dragged = useRef(false);
  const startAt = (colId: string, clientY: number, grabMin: number) => {
    const host = document.querySelector(`[data-cal-col="${CSS.escape(colId)}"]`);
    const target = data.columns.find((c) => c.id === colId);
    if (!host || !target) return null;
    const top = host.getBoundingClientRect().top;
    const minute = data.rangeStart + (clientY - top) / PX;
    return snapQuarterHour(Math.round(minute - grabMin));
  };
  const dragLen = drag.active ? drag.active.appt.endMin - drag.active.appt.startMin : 0;
  const [slot, setSlot] = useState<{ start: number; end: number } | null>(null);

  return (
    <div className="min-w-0 flex-1 border-r border-zinc-100 last:border-r-0" data-cal-col={col.id}>
      <div
        className={cx(
          "sticky top-0 z-30 flex flex-col justify-center gap-0.5 border-b border-zinc-200 bg-white px-2",
          clocked ? "h-16" : "h-11",
        )}
      >
        <div className="flex items-center gap-2">
          <span
            className="h-2.5 w-2.5 shrink-0 rounded-full"
            style={{ background: col.color }}
          />
          <Link
            href={`/admin/calendar?shop=${data.shop.id}&staff=${col.id}&date=${data.date}`}
            className="min-w-0 truncate text-left text-sm font-semibold underline-offset-2 hover:underline"
          >
            {col.label}
          </Link>
          {canClock && <ColumnClock staffId={col.id} shopId={data.shop.id} />}
          {celebrating.length > 0 && (
            <span
              className="shrink-0 rounded-full bg-amber-100 p-0.5 ring-1 ring-amber-300"
              data-testid="column-celebration"
            >
              <ConfettiIcon className="size-4" title={celebrating.join(" ")} />
            </span>
          )}
          <span
            className="ml-auto rounded bg-zinc-100 px-1.5 py-0.5 text-[11px] font-medium tabular text-zinc-600"
            title={`${col.intervalMin}-minute slots (${INTERVAL_SOURCE_LABEL[col.intervalSource]})`}
          >
            {col.intervalMin}m
          </span>
          <span className="text-xs text-zinc-400" title={`${booked} booked`}>
            {booked}
          </span>
        </div>
        {col.clock && <ClockLine clock={col.clock} />}
      </div>
      <div
        className={cx("relative", readOnly ? "cursor-default" : "cursor-crosshair")}
        style={{ height }}
        data-readonly={readOnly || undefined}
        onPointerDown={(e) => {
          if (readOnly || e.button !== 0) return;
          const target = e.target as HTMLElement;
          if (target.closest("button, a, input, [role=separator]")) return;
          const box = e.currentTarget.getBoundingClientRect();
          const raw = data.rangeStart + (e.clientY - box.top) / PX;
          const start = Math.max(data.rangeStart, Math.min(data.rangeEnd - SNAP, Math.floor(raw / SNAP) * SNAP));
          const originY = e.clientY;
          let startMin = start;
          let endMin = Math.min(data.rangeEnd, start + defaultLen);
          let dragged = false;
          setSlot({ start: startMin, end: endMin });
          const move = (ev: PointerEvent) => {
            if (Math.abs(ev.clientY - originY) < 6) return;
            dragged = true;
            const cursor = Math.max(data.rangeStart, Math.min(data.rangeEnd, Math.round((data.rangeStart + (ev.clientY - box.top) / PX) / SNAP) * SNAP));
            if (cursor >= start) {
              startMin = start;
              endMin = Math.min(data.rangeEnd, Math.max(start + SNAP, cursor));
            } else {
              startMin = cursor;
              endMin = start;
              if (endMin - startMin < SNAP) endMin = Math.min(data.rangeEnd, startMin + SNAP);
            }
            setSlot({ start: startMin, end: endMin });
          };
          const up = () => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            if (!dragged) {
              startMin = start;
              endMin = Math.min(data.rangeEnd, start + defaultLen);
            }
            setSlot(null);
            if (endMin <= startMin) return;
            onEmpty(startMin, endMin);
          };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      >
        {hours.map((m) => (
          <div
            key={m}
            className="pointer-events-none absolute inset-x-0 border-t border-zinc-200"
            style={{ top: (m - data.rangeStart) * PX }}
          />
        ))}
        {lines.map((m) => (
          <div
            key={`g${m}`}
            className="pointer-events-none absolute inset-x-0 border-t border-dashed border-zinc-100"
            style={{ top: (m - data.rangeStart) * PX }}
          />
        ))}
        {holding.flatMap((a) => [
          a.bufferBeforeMin > 0 && (
            <div
              key={`p${a.id}`}
              className="shade-buffer pointer-events-none absolute inset-x-1 rounded-t-md"
              style={{
                top: top(a.startMin - a.bufferBeforeMin),
                height: h(a.startMin - a.bufferBeforeMin, a.startMin),
              }}
            />
          ),
          a.bufferAfterMin > 0 && (
            <div
              key={`c${a.id}`}
              className="shade-buffer pointer-events-none absolute inset-x-1 rounded-b-md"
              style={{
                top: top(a.endMin),
                height: h(a.endMin, a.endMin + a.bufferAfterMin),
              }}
            />
          ),
        ])}
        {off.map((o, i) => (
          <div
            key={i}
            className="shade-off pointer-events-none absolute inset-x-0"
            style={{ top: top(o.s), height: h(o.s, o.e) }}
          />
        ))}
        {col.elsewhere.map((o, i) => (
          <div
            key={`e${i}`}
            className="pointer-events-none absolute inset-x-0 flex items-start bg-zinc-200/90 px-1.5 py-0.5 text-[11px] font-medium text-zinc-600"
            style={{ top: top(o.startMin), height: h(o.startMin, o.endMin) }}
          >
            {o.shop ? `At ${o.shop}` : "At another shop"}
          </div>
        ))}
        {col.clock?.early && (
          <div
            className="pointer-events-none absolute inset-x-0 bg-emerald-50/80"
            style={{
              top: top(col.clock.early.startMin),
              height: h(col.clock.early.startMin, col.clock.early.endMin),
            }}
          />
        )}
        {col.blocks.map((b) => (
          <button
            key={b.id}
            onClick={(e) => {
              e.stopPropagation();
              if (!readOnly) onBlock(b);
            }}
            title={blockTitle(b)}
            className={cx(
              b.clock?.kind === "not_in"
                ? "shade-reason-soft text-zinc-600"
                : "shade-reason text-zinc-900",
              "absolute inset-x-1 overflow-hidden rounded-md py-0.5 pl-2.5 pr-1.5 text-left text-[11px] font-semibold leading-tight",
            )}
            style={{
              top: top(b.startMin),
              height: Math.max(h(b.startMin, b.endMin), 4),
              ["--reason" as string]: b.color,
            }}
          >
            {b.clock && (
              <span className="mr-1" aria-hidden>
                ⏱
              </span>
            )}
            {b.clock?.kind === "not_in" ? "Not clocked in" : blockLabel(b)}
            {b.clock?.open && (
              <span className="ml-1 font-normal opacity-70">
                {b.clock.kind === "not_in"
                  ? "· until they clock in"
                  : "· until the break ends"}
              </span>
            )}
            {b.recurring && <span className="ml-1 opacity-60">↻</span>}
            {b.note && b.endMin - b.startMin >= 45 && (
              <span className="block truncate font-normal text-zinc-700">
                {b.note}
              </span>
            )}
          </button>
        ))}
        {slot && (
          <div
            className="pointer-events-none absolute inset-x-1 z-[5] rounded-md bg-sky-200/80 px-1.5 py-0.5 text-xs font-semibold text-sky-950 ring-1 ring-sky-500"
            style={{ top: top(slot.start), height: Math.max(h(slot.start, slot.end), 16) }}
          >
            {label(slot.start)}–{label(slot.end)}
          </div>
        )}
        {appts.map((a) => {
          if (drag.moved?.id === a.id && drag.moved.colId !== col.id)
            return null;
          const shownStart =
            drag.moved?.id === a.id ? drag.moved.startMin : a.startMin;
          const movable = !readOnly && canDragAppointment(a.status);
          const shown = shownBookingStatus(a.status, !!a.times?.finished, a.saleStatus);
          const shownEnd = ends[a.id] ?? a.endMin;
          const hh = h(a.startMin, shownEnd);
          return (
            <button
              key={a.id}
              onPointerDown={(e) => {
                if (!movable || e.button !== 0) return;
                if ((e.target as HTMLElement).closest("[role=separator]")) return;
                const originX = e.clientX;
                const originY = e.clientY;
                const tile = e.currentTarget;
                const grabMin = (e.clientY - tile.getBoundingClientRect().top) / PX;
                let moving = false;
                const place = (ev: PointerEvent) => {
                  const under = document.elementFromPoint(ev.clientX, ev.clientY)?.closest("[data-cal-col]");
                  const colId = under?.getAttribute("data-cal-col");
                  if (!colId) return null;
                  return { colId, startMin: startAt(colId, ev.clientY, grabMin) };
                };
                const move = (ev: PointerEvent) => {
                  if (!moving && Math.hypot(ev.clientX - originX, ev.clientY - originY) < 6) return;
                  if (!moving) {
                    tile.style.pointerEvents = "none";
                    drag.begin(a, grabMin);
                  }
                  moving = true;
                  const at = place(ev);
                  if (at?.startMin != null) drag.hover(at.colId, at.startMin);
                };
                const up = (ev: PointerEvent) => {
                  window.removeEventListener("pointermove", move);
                  window.removeEventListener("pointerup", up);
                  const at = moving ? place(ev) : null;
                  tile.style.pointerEvents = "";
                  if (!moving) return;
                  dragged.current = true;
                  if (at?.startMin != null) drag.drop(a, at.colId, at.startMin);
                  else drag.end();
                };
                window.addEventListener("pointermove", move);
                window.addEventListener("pointerup", up);
              }}
              onClick={(e) => {
                e.stopPropagation();
                if (dragged.current) {
                  dragged.current = false;
                  return;
                }
                if (!readOnly) onAppt(a);
              }}
              className={cx(
                "absolute inset-x-1 overflow-hidden rounded-md border-l-4 px-1.5 py-0.5 text-left text-xs shadow-xs ring-1 transition hover:z-10 hover:shadow-md",
                APPT_STYLE[shown] ?? APPT_STYLE[a.status],
                a.clockHold && "ring-2 ring-red-500",
                selectedId === a.id && "z-10 ring-2 ring-zinc-900",
              )}
              style={{
                top: top(shownStart),
                height: Math.max(hh, 18),
                borderLeftColor: col.color,
              }}
            >
              <div className="flex items-center gap-1 font-semibold">
                {a.groupId && data.groups[a.groupId] && (
                  <GroupLinkIcon
                    title={`Family booking ${data.groups[a.groupId].code}: ${data.groups[
                      a.groupId
                    ].members
                      .filter((m) => m.status !== "cancelled")
                      .map((m) => m.firstName ?? "Guest")
                      .join(", ")}`}
                  />
                )}
                <span className="truncate">{a.customerName}</span>
                {shown === "finished" && <span className="shrink-0 font-normal">Finished</span>}
                {a.clientNotes?.pinned.length ? (
                  <PinIcon
                    className="h-3 w-3 shrink-0 text-amber-600"
                    title={`Pinned note: ${a.clientNotes.pinned[0].body.slice(0, 120)}`}
                  />
                ) : null}
                <StarBadge rating={a.rating} showCount={false} />
                <ClientBadges
                  badges={actionFirst(a.badges)}
                  iconOnly
                  max={4}
                  className="shrink-0 flex-nowrap"
                />
                {a.source === "walk_in" && (
                  <span className="shrink-0 font-normal opacity-70">
                    (walk-in)
                  </span>
                )}
                {movable && (
                  <span
                    role="separator"
                    aria-label="Change how long this appointment is"
                    className="absolute inset-x-0 bottom-0 z-10 h-2 cursor-ns-resize"
                    onPointerDown={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      const origin = e.clientY;
                      const saved = a.endMin;
                      const startEnd = ends[a.id] ?? saved;
                      const minLen = Math.max(15, a.durationMin);
                      const move = (ev: PointerEvent) => {
                        const endMin = resizeEndMin(a.startMin, startEnd, ev.clientY - origin, PX, minLen);
                        setEnds((m) => ({ ...m, [a.id]: endMin }));
                      };
                      const up = (ev: PointerEvent) => {
                        window.removeEventListener("pointermove", move);
                        window.removeEventListener("pointerup", up);
                        const rawEnd = resizeEndMin(a.startMin, startEnd, ev.clientY - origin, PX, 15);
                        const endMin = resizeEndMin(a.startMin, startEnd, ev.clientY - origin, PX, minLen);
                        if (rawEnd < a.startMin + minLen) toast(`This visit is ${a.durationMin} minutes. The end can't be earlier than that.`);
                        if (endMin === saved) {
                          setEnds((m) => {
                            if (!(a.id in m)) return m;
                            const next = { ...m };
                            delete next[a.id];
                            return next;
                          });
                        } else setEnds((m) => ({ ...m, [a.id]: endMin }));
                        if (endMin === startEnd) return;
                        resize.run(() => resizeAppointmentAction(a.id, data.date, endMin), undefined, `Now ends at ${label(endMin)}`);
                      };
                      window.addEventListener("pointermove", move);
                      window.addEventListener("pointerup", up);
                    }}
                  />
                )}
                {a.squeezed && (
                  <span
                    className="shrink-0 rounded bg-white/70 px-1 text-[10px] font-semibold uppercase tracking-wide opacity-80"
                    title="Squeezed in off the grid or into buffer time"
                  >
                    squeeze
                  </span>
                )}
                {a.clockHold && (
                  <span
                    className="ml-auto shrink-0 rounded bg-red-600 px-1 text-[10px] font-semibold uppercase tracking-wide text-white"
                    title={`${col.label} is ${CLOCK_HOLD_LABEL[a.clockHold.kind]}: move or rebook this client`}
                  >
                    {CLOCK_HOLD_LABEL[a.clockHold.kind]}
                  </span>
                )}
              </div>
              {hh > 30 && (
                <div className="truncate opacity-80">
                  {a.services.join(" + ")}
                </div>
              )}
              {hh > 48 && (
                <div className="truncate text-[11px] opacity-70">
                  {label(a.startMin)}–{label(shownEnd)}
                </div>
              )}
              {hh > 40 && a.clientNotes?.pinned[0] && (
                <div className="truncate text-[11px] font-medium text-amber-900">
                  {a.clientNotes.pinned[0].body}
                </div>
              )}
              <span className="sr-only">
                {hh > 48 ? "" : `, ${label(a.startMin)} to ${label(a.endMin)}`}
                {movable ? ". Drag to move" : ""}
              </span>
            </button>
          );
        })}
        {drag.ghost !== null && drag.active && (
          <div
            className="pointer-events-none absolute inset-x-1 z-20 rounded-md border-2 border-dashed border-ink-900 bg-white/60 px-1.5 py-0.5 text-[11px] font-semibold text-ink-900"
            style={{
              top: top(drag.ghost),
              height: Math.max(h(drag.ghost, drag.ghost + dragLen), 18),
            }}
          >
            {label(drag.ghost)}
          </div>
        )}
        {col.clock && (
          <ClockMarks
            clock={col.clock}
            col={col}
            nowMin={nowMin}
            top={top}
            h={h}
          />
        )}
        {nowMin !== null &&
          nowMin >= data.rangeStart &&
          nowMin <= data.rangeEnd && (
            <div
              className="pointer-events-none absolute inset-x-0 z-[5] border-t-2 border-brand-600"
              style={{ top: (nowMin - data.rangeStart) * PX }}
            />
          )}
      </div>
    </div>
  );
}

const HOLD_NOTICE: Record<NonNullable<CalAppt["clockHold"]>["kind"], string> = {
  break: "is on a break over this appointment",
  clocked_out: "clocked out before this appointment",
  not_in: "hasn't clocked in for this appointment",
};

const dur = (min: number) =>
  min < 60
    ? `${min}m`
    : min % 60
      ? `${Math.floor(min / 60)}h ${min % 60}m`
      : `${min / 60}h`;

/** The status line under a barber's name: where they stand on the time clock, and anything off about today's punches. */
function ClockLine({ clock }: { clock: CalClock }) {
  const s = clock.status;
  const worked =
    clock.worked.reduce((a, w) => a + w.endMin - w.startMin, 0) -
    clock.breaks.reduce((a, b) => a + b.endMin - b.startMin, 0);
  const text =
    s === null
      ? clock.worked.length
        ? `Worked ${dur(Math.max(0, worked))}`
        : "No punches"
      : s === "in" && clock.elsewhere
        ? `Clocked in at ${clock.elsewhere.shop ?? "another shop"}`
        : `${s === "not_in" ? "Not clocked in" : LIVE_STATUS_LABEL[s]}${clock.sinceMin !== null && s !== "not_in" ? ` ${s === "break" ? "since " : ""}${label(clock.sinceMin)}` : ""}`;
  const tone =
    s === "in"
      ? "bg-emerald-100 text-emerald-800 ring-emerald-300"
      : s === "break"
        ? "bg-amber-100 text-amber-900 ring-amber-300"
        : s === "not_in" && clock.overdueMin !== null
          ? "bg-red-100 text-red-800 ring-red-300"
          : "bg-zinc-100 text-zinc-600 ring-zinc-300";
  const flags = [
    clock.overdueMin !== null && `${dur(clock.overdueMin)} past start`,
    clock.lateMin !== null && `Late ${dur(clock.lateMin)}`,
    clock.earlyOutMin !== null && `Left ${dur(clock.earlyOutMin)} early`,
    clock.missed.length > 0 &&
      (clock.missed.length === 1
        ? `Missed punch: ${clock.missed[0].label.toLowerCase()}`
        : `${clock.missed.length} missed punches`),
  ].filter((f): f is string => !!f);
  return (
    <div
      className="flex min-w-0 items-center gap-1 text-[11px]"
      aria-label={`Time clock: ${[text, ...flags].join(", ")}`}
    >
      <span
        className={cx(
          "inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px font-semibold ring-1",
          tone,
        )}
      >
        {(s === "in" || s === "break") && (
          <span
            className={cx(
              "size-1.5 rounded-full",
              s === "in" ? "bg-emerald-500" : "bg-amber-500",
            )}
          />
        )}
        {text}
      </span>
      {flags.length > 0 && (
        <span className="truncate font-medium text-red-700">
          {flags.join(" · ")}
        </span>
      )}
    </div>
  );
}

/** Worked time as a strip down the column's left edge, next to the scheduled shift; late, early and missed punches marked in red. */
function ClockMarks({
  clock,
  col,
  nowMin,
  top,
  h,
}: {
  clock: CalClock;
  col: CalColumn;
  nowMin: number | null;
  top: (m: number) => number;
  h: (s: number, e: number) => number;
}) {
  const schedStart = col.spans.length
    ? Math.min(...col.spans.map((s) => s.startMin))
    : null;
  const strip = "pointer-events-none absolute left-0 z-[6] w-1 rounded-r";
  const late =
    clock.lateMin !== null && schedStart !== null && clock.firstInMin !== null;
  const overdue =
    clock.overdueMin !== null && schedStart !== null && nowMin !== null;
  const leftEarly = clock.earlyOutMin !== null && clock.lastOutMin !== null;
  const tags: { min: number; tone: string; text: string }[] = [
    ...(clock.early
      ? [
          {
            min: clock.early.startMin,
            tone: "bg-emerald-600 text-white",
            text: "Opened early",
          },
        ]
      : []),
    ...(late
      ? [
          {
            min: clock.firstInMin!,
            tone: "bg-red-600 text-white",
            text: `Late ${dur(clock.lateMin!)}`,
          },
        ]
      : []),
    ...(overdue
      ? [
          {
            min: schedStart!,
            tone: "bg-red-600 text-white",
            text: "Not clocked in",
          },
        ]
      : []),
    ...(leftEarly
      ? [
          {
            min: clock.lastOutMin!,
            tone: "bg-red-600 text-white",
            text: `Left early ${dur(clock.earlyOutMin!)}`,
          },
        ]
      : []),
    ...clock.missed.map((m) => ({
      min: m.atMin,
      tone: "bg-red-100 text-red-800 ring-1 ring-red-300",
      text: `Missed punch: ${m.label.toLowerCase()}`,
    })),
  ].sort((a, b) => a.min - b.min);
  // Punches minutes apart would print their tags over each other: each one goes at least a line below the last.
  let floor = -Infinity;
  const placed = tags.map((x) => {
    const y = Math.max(top(x.min) + 2, floor);
    floor = y + 18;
    return { ...x, y };
  });
  return (
    <>
      {clock.worked.map((w, i) => (
        <div
          key={`w${i}`}
          className={cx(strip, "bg-emerald-500", w.open && "animate-pulse")}
          style={{
            top: top(w.startMin),
            height: Math.max(h(w.startMin, w.endMin), 2),
          }}
        />
      ))}
      {late && (
        <div
          className={cx(strip, "bg-red-500")}
          style={{
            top: top(schedStart!),
            height: h(schedStart!, clock.firstInMin!),
          }}
        />
      )}
      {overdue && (
        <div
          className={cx(strip, "bg-red-500/70")}
          style={{ top: top(schedStart!), height: h(schedStart!, nowMin!) }}
        />
      )}
      {leftEarly && (
        <div
          className={cx(strip, "bg-red-500")}
          style={{
            top: top(clock.lastOutMin!),
            height: h(
              clock.lastOutMin!,
              clock.lastOutMin! + clock.earlyOutMin!,
            ),
          }}
        />
      )}
      {placed.map((x, i) => (
        <div
          key={i}
          className={cx(
            "pointer-events-none absolute right-1 z-[6] rounded px-1 text-[10px] font-semibold leading-4 shadow-xs",
            x.tone,
          )}
          style={{ top: x.y }}
        >
          {x.text}
        </div>
      ))}
    </>
  );
}

const DEPOSIT_LABEL: Record<string, string> = {
  due: "due, not taken yet",
  held: "held, comes off the bill",
  applied: "applied to the bill",
  forfeited: "kept (no-show or late cancel)",
  refund_due: "to refund",
  refunded: "refunded",
  waived: "waived",
};

/** Everyone booked together: check them in, check them out together or apart, or close the group. */
function GroupBox({
  groupId,
  group,
  currentId,
  onDone,
}: {
  groupId: string;
  group: CalGroup;
  currentId: string;
  onDone: () => void;
}) {
  const { pending, error, run, router } = useAction();
  const [tickets, setTickets] = useState<
    { appointmentId: string; firstName: string | null; saleId: string }[] | null
  >(null);
  const live = group.members.filter((m) =>
    ["booked", "confirmed", "checked_in", "in_service"].includes(m.status),
  );
  const due = group.members.filter((m) =>
    ["booked", "confirmed"].includes(m.status),
  );
  const toSale = (d: unknown) =>
    router.push(`/admin/checkout/${(d as { saleId: string }).saleId}`);
  return (
    <div
      className="space-y-2 rounded-lg bg-sky-50 p-3 text-sm ring-1 ring-sky-200"
      data-testid="group-box"
    >
      <div className="flex items-center justify-between gap-2">
        <span className="flex items-center gap-1.5 font-semibold text-sky-900">
          <GroupLinkIcon title="Family booking" />
          Family booking · {group.members.length} people
        </span>
        <a
          className="font-mono text-xs text-sky-800 underline"
          href={`/g/${group.code}`}
          target="_blank"
          rel="noreferrer"
        >
          {group.code}
        </a>
      </div>
      <ul className="space-y-0.5 text-xs text-zinc-700">
        {group.members.map((m) => (
          <li
            key={m.appointmentId}
            className={cx(
              "flex justify-between gap-2",
              m.appointmentId === currentId && "font-semibold",
            )}
          >
            <span>
              {m.firstName ?? "Guest"} · {fmtClock(m.startsAt)} with {m.barber}
            </span>
            <span className="capitalize text-zinc-500">
              {m.status.replace("_", " ")}
            </span>
          </li>
        ))}
      </ul>
      {group.deposit.cents > 0 && (
        <div className="text-xs text-zinc-700">
          Deposit {money(group.deposit.cents)}:{" "}
          {DEPOSIT_LABEL[group.deposit.status] ?? group.deposit.status}
        </div>
      )}
      {error && <Notice tone="red">{error}</Notice>}
      {live.length > 0 && (
        <div className="grid grid-cols-2 gap-1.5">
          {due.length > 0 && (
            <Button
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={() => run(() => checkInGroupAction(groupId, deskPin()))}
            >
              Check in all {due.length}
            </Button>
          )}
          <Button
            size="sm"
            disabled={pending}
            onClick={() => run(() => groupTicketAction(groupId, deskPin()), toSale)}
          >
            One ticket
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="col-span-2"
            disabled={pending}
            data-testid="group-send-to-checkout"
            onClick={() =>
              run(() => groupSendToCheckoutAction(groupId, deskPin()), onDone)
            }
          >
            Send group to checkout
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={pending}
            onClick={() =>
              run(
                () => groupSplitTicketsAction(groupId),
                (d) => setTickets((d as { tickets: typeof tickets }).tickets),
              )
            }
          >
            A ticket each
          </Button>
          {group.deposit.status === "due" && (
            <Button
              size="sm"
              variant="secondary"
              disabled={pending}
              onClick={() => run(() => groupDepositAction(groupId), toSale)}
            >
              Take {money(group.deposit.cents)} deposit
            </Button>
          )}
          {due.length > 0 && (
            <Button
              size="sm"
              variant="danger"
              disabled={pending}
              onClick={() => {
                if (
                  confirm(
                    `Mark ${due.map((m) => m.firstName ?? "Guest").join(", ")} as no-shows?`,
                  )
                )
                  run(() => groupNoShowAction(groupId, deskPin()));
              }}
            >
              No-show ({due.length})
            </Button>
          )}
          <Button
            size="sm"
            variant="danger"
            disabled={pending}
            onClick={() => {
              if (confirm(`Cancel everyone in family booking ${group.code}?`))
                run(() => cancelGroupStaffAction(groupId, undefined, deskPin()), onDone);
            }}
          >
            Cancel all
          </Button>
        </div>
      )}
      {tickets && (
        <ul className="space-y-0.5 text-xs" data-testid="group-tickets">
          {tickets.map((t) => (
            <li key={t.appointmentId}>
              <Link className="underline" href={`/admin/checkout/${t.saleId}`}>
                {t.firstName ?? "Guest"}&apos;s ticket
              </Link>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function fmtClock(iso: string) {
  return formatTime(iso);
}

function SidePanel({
  children,
  onClose,
}: {
  children: React.ReactNode;
  onClose: () => void;
}) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    <div className="fixed inset-0 z-40 flex justify-end" role="dialog">
      <button
        className="absolute inset-0 bg-black/20"
        onClick={onClose}
        aria-label="Close"
      />
      <div className="relative mt-auto max-h-[85dvh] w-full overflow-y-auto rounded-t-2xl bg-white p-5 shadow-2xl sm:mt-0 sm:h-full sm:max-h-none sm:w-[400px] sm:rounded-none">
        <button
          onClick={onClose}
          className="absolute right-3 top-3 rounded-md px-2 py-1 text-zinc-500 hover:bg-zinc-100"
          aria-label="Close panel"
        >
          ✕
        </button>
        {children}
      </div>
    </div>
  );
}

function useAction() {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [error, setError] = useState<string | null>(null);
  const run = (
    fn: () => Promise<
      { ok: true; data: unknown } | { ok: false; error: string }
    >,
    after?: (data: unknown) => void,
    done?: string,
    o?: { refresh?: boolean },
  ) =>
    start(async () => {
      setError(null);
      const r = await fn();
      if (!r.ok) return setError(r.error);
      after?.(r.data);
      if (done) toast(done);
      if (o?.refresh !== false) router.refresh();
    });
  return { pending, error, run, router };
}

function ApptPanel({
  appt,
  col,
  group,
  canManage,
  onDone,
}: {
  appt: CalAppt;
  col: CalColumn;
  group: CalGroup | null;
  canManage: {
    sales: boolean;
    clients: boolean;
    message: boolean;
    correctTimes: boolean;
    callIns: boolean;
    family?: boolean;
  };
  onDone: () => void;
}) {
  const { pending, error, run, router } = useAction();
  const [sent, setSent] = useState<{ ready: number; total: number } | null>(
    null,
  );
  const [canceling, setCanceling] = useState(false);
  const [cancelReason, setCancelReason] = useState("");
  const s = appt.status;
  const shown = shownBookingStatus(s, !!appt.times?.finished, appt.saleStatus);
  const open = ["booked", "confirmed", "checked_in", "in_service"].includes(s);
  const checkout = () =>
    run(
      () => startCheckoutAction(appt.id, deskPin()),
      (d) => {
        const r = d as { saleId: string; status: string };
        router.push(
          r.status === "open"
            ? `/admin/checkout/${r.saleId}`
            : `/admin/sales/${r.saleId}`,
        );
      },
      undefined,
      { refresh: false },
    );
  return (
    <div className="space-y-4">
      <div>
        <StatusBadge status={shown} />
        <h2 className="mt-2 flex items-center gap-2 text-lg font-semibold">
          {appt.customerId ? (
            <Link
              className="hover:underline"
              href={`/admin/customers/${appt.customerId}`}
            >
              {appt.customerName}
            </Link>
          ) : (
            appt.customerName
          )}
          <StarBadge rating={appt.rating} />
        </h2>
        <div className="text-sm text-zinc-500">
          {label(appt.startMin)}–{label(appt.endMin)} with {col.label}
          {appt.anyBarber && " (any barber)"}
        </div>
        {appt.guardian && (
          <div className="text-sm text-zinc-600" data-testid="appt-guardian">
            Child of{" "}
            {canManage.clients ? (
              <Link
                className="font-medium underline"
                href={`/admin/customers/${appt.guardian.id}`}
              >
                {appt.guardian.name}
              </Link>
            ) : (
              <span className="font-medium">{appt.guardian.name}</span>
            )}
            . Reminders go to the parent.
          </div>
        )}
        {canManage.family && appt.customerId && open && s !== "in_service" && (
          <FamilySwitch appointmentId={appt.id} onDone={onDone} />
        )}
        <ClientBadges
          badges={appt.badges}
          strongActions
          className="mt-1.5 flex"
        />
      </div>
      {group && appt.groupId && (
        <GroupBox
          groupId={appt.groupId}
          group={group}
          currentId={appt.id}
          onDone={onDone}
        />
      )}
      <dl className="grid grid-cols-3 gap-x-3 gap-y-2 text-sm">
        <dt className="text-zinc-500">Services</dt>
        <dd className="col-span-2">{appt.services.join(", ")}</dd>
        <dt className="text-zinc-500">Estimate</dt>
        <dd className="col-span-2 tabular">{money(appt.estimateCents)}</dd>
        {appt.phone && (
          <>
            <dt className="text-zinc-500">Phone</dt>
            <dd className="col-span-2 font-mono text-zinc-600">{appt.phone}</dd>
          </>
        )}
        <dt className="text-zinc-500">Source</dt>
        <dd className="col-span-2 capitalize">
          {appt.source.replace("_", "-")}
        </dd>
        <dt className="text-zinc-500">Code</dt>
        <dd className="col-span-2 font-mono text-xs">{appt.code}</dd>
        {appt.notes && (
          <>
            <dt className="text-zinc-500">Booking notes</dt>
            <dd className="col-span-2">{appt.notes}</dd>
          </>
        )}
      </dl>
      <ClientNotesBrief brief={appt.clientNotes} customerId={appt.customerId} />
      {appt.customerId && <AppointmentMessages key={appt.id} appointmentId={appt.id} />}

      <ContactClient
        customerId={appt.customerId ?? ""}
        canText={!!appt.smsOptIn}
        hasPhone={!!appt.hasPhone}
        canMessage={canManage.message}
        compact
      />

      {appt.clockHold && (
        <Notice tone="red">
          {col.label} {HOLD_NOTICE[appt.clockHold.kind]}. Move this client to
          another barber or ask them to pick a new time.
          {canManage.callIns && (
            <>
              {" "}
              <Link
                className="font-medium underline"
                href={callInHref(appt.clockHold.blockId)}
              >
                Reassign or rebook
              </Link>
            </>
          )}
        </Notice>
      )}

      {error && <Notice tone="red">{error}</Notice>}

      {s !== "cancelled" && s !== "no_show" && (
        <ServiceTimesBox
          appointmentId={appt.id}
          status={s}
          times={appt.times}
          canCorrect={canManage.correctTimes}
        />
      )}

      {open && (
        <div className="space-y-2">
          <Button
            size="lg"
            className="w-full"
            disabled={pending}
            onClick={checkout}
          >
            Check out
          </Button>
          {(s === "checked_in" || s === "in_service") &&
            (appt.readyAt || sent ? (
              <Notice tone="green">
                <span data-testid="sent-to-checkout">
                  Sent to checkout
                  {sent && sent.total > 1
                    ? ` · ${sent.ready} of ${sent.total} on the ticket ready`
                    : ""}
                </span>
              </Notice>
            ) : (
              <Button
                variant="secondary"
                className="w-full"
                disabled={pending}
                data-testid="send-to-checkout"
                onClick={() =>
                  run(
                    () => sendToCheckoutAction(appt.id, deskPin()),
                    (d) => {
                      const r = d as { saleId: string; ready: number; total: number };
                      setSent(r);
                      router.push(`/admin/checkout/${r.saleId}`);
                    },
                    undefined,
                    { refresh: false },
                  )
                }
              >
                Send to checkout
              </Button>
            ))}
          <div className="grid grid-cols-2 gap-2">
            {s === "booked" && (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() => run(() => setStatusAction(appt.id, "confirmed", deskPin()))}
              >
                Confirm
              </Button>
            )}
            {(s === "booked" || s === "confirmed") && (
              <Button
                variant="secondary"
                disabled={pending}
                onClick={() =>
                  run(() => setStatusAction(appt.id, "checked_in", deskPin()))
                }
              >
                Check in
              </Button>
            )}
            {s === "checked_in" && (
              <Button
                variant="ghost"
                disabled={pending}
                onClick={() => run(() => setStatusAction(appt.id, "booked", deskPin()))}
              >
                Undo check-in
              </Button>
            )}
            {s !== "in_service" && (
              <Button
                variant="danger"
                disabled={pending}
                onClick={() => run(() => setStatusAction(appt.id, "no_show", deskPin()))}
              >
                No-show
              </Button>
            )}
            {s !== "in_service" && !canceling && (
              <Button variant="danger" disabled={pending} onClick={() => setCanceling(true)}>
                Cancel
              </Button>
            )}
            {canceling && (
              <div className="col-span-2 space-y-2">
                <label className="block text-sm text-zinc-700">
                  Reason
                  <input
                    value={cancelReason}
                    onChange={(e) => setCancelReason(e.target.value)}
                    placeholder="Why is this cancelled?"
                    maxLength={200}
                    className="mt-1 h-9 w-full rounded-lg px-2 text-sm ring-1 ring-zinc-300"
                    data-testid="cancel-reason"
                  />
                </label>
                <div className="flex gap-2">
                  <Button
                    variant="danger"
                    disabled={pending || !cancelReason.trim()}
                    onClick={() => run(() => setStatusAction(appt.id, "cancelled", deskPin(), cancelReason.trim()), onDone)}
                  >
                    Cancel appointment
                  </Button>
                  <Button variant="ghost" disabled={pending} onClick={() => setCanceling(false)}>
                    Keep it
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
      {restoreOffered(s, appt.ticketVoided) && (
        <Button
          variant="secondary"
          className="w-full"
          disabled={pending}
          onClick={() => run(() => setStatusAction(appt.id, "booked", deskPin()))}
        >
          Restore appointment
        </Button>
      )}
      {s === "cancelled" && appt.ticketVoided && (
        <Notice>This visit was cleared when its ticket was voided.</Notice>
      )}
      {s === "completed" && appt.saleId && canManage.sales && (
        <LinkButton
          href={`/admin/sales/${appt.saleId}`}
          variant="secondary"
          className="w-full"
        >
          {appt.saleStatus === "refunded" ? "View refunded receipt" : "Refund or view receipt"}
        </LinkButton>
      )}
      {clearVisitOffered(s, !!appt.times?.finished, appt.ticketVoided) && (
        <div className="space-y-2">
          <Notice>The ticket on this visit was voided. Clear the visit to take it off the day.</Notice>
          <Button
            variant="danger"
            className="w-full"
            disabled={pending}
            onClick={() => {
              if (confirm(`Clear ${appt.customerName}'s visit? It leaves the book.`)) run(() => setStatusAction(appt.id, "cancelled", deskPin(), "Ticket voided"), onDone);
            }}
          >
            Clear visit
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-3 border-t border-zinc-100 pt-3 text-sm">
        {appt.customerId && canManage.clients && (
          <Link
            className="text-zinc-700 underline"
            href={`/admin/customers/${appt.customerId}`}
          >
            Client profile
          </Link>
        )}
        <Link
          className="text-zinc-700 underline"
          href={`/a/${appt.code}`}
          target="_blank"
        >
          Customer&apos;s manage page
        </Link>
      </div>
    </div>
  );
}

const PUNCH_START: Record<NonNullable<CalBlock["clock"]>["kind"], string> = {
  break: "Break started",
  clocked_out: "Clocked out",
  not_in: "Scheduled start",
};
const PUNCH_END: Record<NonNullable<CalBlock["clock"]>["kind"], string> = {
  break: "Break ended",
  clocked_out: "Clocked back in",
  not_in: "Clocked in",
};

function ClockBlockPanel({
  block,
  col,
  date,
  canOverride,
  canCallIn,
  onDone,
}: {
  block: CalBlock & { clock: NonNullable<CalBlock["clock"]> };
  col: CalColumn;
  date: string;
  canOverride: boolean;
  canCallIn: boolean;
  onDone: () => void;
}) {
  const { pending, error, run } = useAction();
  const c = block.clock;
  const [start, setStart] = useState(hhmm(block.startMin));
  const [end, setEnd] = useState(hhmm(Math.min(block.endMin, 24 * 60 - 1)));
  const [note, setNote] = useState("");
  const booked = col.appts.some((a) => a.clockHold?.blockId === block.id);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap gap-1.5">
        <Badge tone="blue">⏱ Auto from the time clock</Badge>
        {c.open && (
          <Badge tone="amber">
            {c.kind === "not_in"
              ? "Until they clock in"
              : "Until the break ends"}
          </Badge>
        )}
        {c.overridden && <Badge tone="violet">Times set by a manager</Badge>}
      </div>
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        <ReasonDot color={block.color} className="size-3" />
        {block.label}
      </h2>
      {block.hidden && (
        <p className="text-xs text-zinc-500">The reason is private.</p>
      )}
      <div className="text-sm text-zinc-500">
        {col.label} · {label(block.startMin)}–
        {label(Math.min(block.endMin, 24 * 60 - 1))}
      </div>
      <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-sm">
        <dt className="text-zinc-500">{PUNCH_START[c.kind]}</dt>
        <dd className="tabular">
          {c.punchMin !== null
            ? label(c.punchMin)
            : c.kind === "not_in"
              ? label(block.startMin)
              : "—"}
        </dd>
        <dt className="text-zinc-500">{PUNCH_END[c.kind]}</dt>
        <dd className="tabular">
          {c.endPunchMin !== null
            ? label(c.endPunchMin)
            : c.open
              ? "Not yet"
              : "—"}
        </dd>
      </dl>
      <p className="text-sm text-zinc-600">
        {c.overridden
          ? "A manager set these times, so punch edits no longer move it. Put it back to follow the punches again."
          : "It follows the punches: correct a punch on the timesheet and this block moves with it."}{" "}
        Online booking is closed while it lasts.
      </p>
      <div className="flex flex-wrap gap-3 text-sm">
        {canOverride && (
          <Link className="text-zinc-700 underline" href={c.timesheetHref}>
            Punches on the timesheet
          </Link>
        )}
        {booked && canCallIn && (
          <Link
            className="font-medium text-red-700 underline"
            href={callInHref(block.id)}
          >
            Reassign or rebook the clients in it
          </Link>
        )}
      </div>
      {error && <Notice tone="red">{error}</Notice>}
      {canOverride ? (
        <div className="space-y-3 border-t border-zinc-100 pt-3">
          <div className="text-sm font-medium">Manager override</div>
          <div className="grid grid-cols-2 gap-2">
            <Field label="From">
              <ClockInput className="w-full" value={start} onChange={setStart} />
            </Field>
            <Field label="To">
              <ClockInput className="w-full" value={end} onChange={setEnd} />
            </Field>
          </div>
          <Field label="Why (kept in the audit log)">
            <Input
              value={note}
              onChange={(e) => setNote(e.target.value)}
              placeholder="e.g. Covered the front desk"
              maxLength={300}
            />
          </Field>
          <div className="flex flex-wrap gap-2">
            <Button
              disabled={pending}
              onClick={() =>
                run(() =>
                  overrideClockBlockAction(block.id, {
                    date,
                    startMin: fromHHMM(start),
                    endMin: fromHHMM(end),
                    note: note || null,
                  }),
                )
              }
            >
              Set these times
            </Button>
            <Button
              variant="danger"
              disabled={pending}
              onClick={() => {
                if (
                  confirm(
                    "Remove this block and reopen the time? The time clock won't put it back.",
                  )
                )
                  run(
                    () => releaseClockBlockAction(block.id, note || null),
                    onDone,
                  );
              }}
            >
              Remove block
            </Button>
            {c.overridden && (
              <Button
                variant="ghost"
                disabled={pending}
                onClick={() =>
                  run(() => resetClockBlockAction(block.id), onDone)
                }
              >
                Back to the clock times
              </Button>
            )}
          </div>
        </div>
      ) : (
        <p className="text-sm text-zinc-500">
          Only a manager can change or remove a block from the time clock.
        </p>
      )}
    </div>
  );
}

function BlockPanel({
  block,
  col,
  date,
  canOverride,
  canCallIn,
  onDone,
}: {
  block: CalBlock;
  col: CalColumn;
  date: string;
  canOverride: boolean;
  canCallIn: boolean;
  onDone: () => void;
}) {
  const { pending, error, run } = useAction();
  if (block.clock)
    return (
      <ClockBlockPanel
        block={{ ...block, clock: block.clock }}
        col={col}
        date={date}
        canOverride={canOverride}
        canCallIn={canCallIn}
        onDone={onDone}
      />
    );
  return (
    <div className="space-y-4">
      <Badge tone="amber">
        {block.kind === "day_off"
          ? "Day off"
          : block.category === "time_off"
            ? "Time off"
            : "Blocked time"}
      </Badge>
      <h2 className="flex items-center gap-2 text-lg font-semibold">
        <ReasonDot color={block.color} className="size-3" />
        {block.label}
      </h2>
      {block.note && (
        <p className="whitespace-pre-wrap rounded-lg bg-zinc-50 px-3 py-2 text-sm text-zinc-700">
          {block.note}
        </p>
      )}
      {block.hidden && (
        <p className="text-xs text-zinc-500">The reason is private.</p>
      )}
      <div className="text-sm text-zinc-500">
        {col.label} · {label(block.startMin)}–
        {label(Math.min(block.endMin, 24 * 60 - 1))}
        {block.recurring && " · repeats"}
      </div>
      {error && <Notice tone="red">{error}</Notice>}
      {block.fromRequest ? (
        <p className="text-sm text-zinc-600">
          Approved time off. To change it, cancel the request on{" "}
          <a className="underline" href="/admin/time-off">
            Time off
          </a>{" "}
          so the barber is told.
        </p>
      ) : (
        <Button
          variant="danger"
          disabled={pending}
          onClick={() => run(() => deleteBlockAction(block.id), onDone)}
        >
          {block.recurring ? "Remove this one" : "Remove block"}
        </Button>
      )}
    </div>
  );
}

type Found = ClientHit;

function NewPanel({
  col,
  data,
  startMin,
  endMin,
  services,
  entry,
  canFamily,
  backEntry,
  nowMin,
  reasons,
  onDone,
}: {
  col: CalColumn;
  data: DayCalendarData;
  startMin: number;
  endMin: number;
  services: Svc[];
  entry: EntryField[];
  canFamily: boolean;
  backEntry: boolean;
  nowMin: number | null;
  reasons: PickReason[];
  onDone: () => void;
}) {
  const [tab, setTab] = useState<"appt" | "block">("appt");
  const { pending, error, run } = useAction();
  const mains = services.filter((s) => s.kind === "service");
  const addons = services.filter((s) => s.kind === "addon");
  const [time, setTime] = useState(hhmm(startMin));
  const [serviceId, setServiceId] = useState(mains[0]?.id ?? "");
  const [addonIds, setAddonIds] = useState<string[]>([]);
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Found[]>([]);
  const [picked, setPicked] = useState<Found | null>(null);
  const [forWho, setForWho] = useState<string | null>(null);
  const [party, setParty] = useState<PartyMember[]>([]);
  const kids = picked?.family?.kids ?? [];
  const pick = (f: Found | null, memberId?: string) => {
    setPicked(f);
    setForWho(memberId ?? f?.id ?? null);
    setParty([]);
  };
  const [finder, setFinder] = useState<GroupOptions | null>(null);
  const [finderPick, setFinderPick] = useState<GroupOption | null>(null);
  const [finderBusy, setFinderBusy] = useState(false);
  const [finderError, setFinderError] = useState<string | null>(null);
  const [first, setFirst] = useState("");
  const [last, setLast] = useState("");
  const [details, setDetails] = useState<EntryValues>({});
  const [notes, setNotes] = useState("");
  const [endTime, setEndTime] = useState(hhmm(endMin));
  const visitMin = () => {
    const main = services.find((s) => s.id === serviceId)?.durationMin ?? 0;
    const extra = addonIds.reduce((n, id) => n + (services.find((s) => s.id === id)?.durationMin ?? 0), 0);
    return main + extra;
  };
  const [reasonId, setReasonId] = useState<string | null>(
    reasons[0]?.id ?? null,
  );
  const [note, setNote] = useState("");
  const [conflicts, setConflicts] = useState<BookedConflict[] | null>(null);
  // A barber can't be in two places at once: a block closes their book at every shop unless narrowed.
  const [allShops, setAllShops] = useState(true);
  const block = (confirm: boolean) =>
    run(
      () =>
        createBlockAction({
          shopId: data.shop.id,
          staffId: col.id,
          date: data.date,
          startMin: fromHHMM(time),
          endMin: fromHHMM(endTime),
          reasonId: reasonId ?? "",
          note: note || null,
          allShops,
          confirm,
        }),
      (d) => {
        const r = d as { saved: boolean; conflicts: BookedConflict[] };
        if (r.saved) onDone();
        else setConflicts(r.conflicts);
      },
    );

  useEffect(() => {
    if (q.trim().length < 2) return setFound([]);
    const t = setTimeout(async () => {
      const r = await searchCustomersAction(q);
      if (r.ok) setFound(r.data);
    }, 200);
    return () => clearTimeout(t);
  }, [q]);

  const [openings, setOpenings] = useState<{
    key: string;
    durationMin: number;
    starts: number[];
    reason: string | null;
    canSqueeze: boolean;
  } | null>(null);
  const [squeeze, setSqueeze] = useState(false);
  const openingsKey = `${serviceId}|${addonIds.join(",")}`;
  useEffect(() => {
    const main = services.find((s) => s.id === serviceId)?.durationMin ?? 0;
    const extra = addonIds.reduce((n, id) => n + (services.find((s) => s.id === id)?.durationMin ?? 0), 0);
    const len = main + extra;
    if (len > 0) setEndTime(hhmm(Math.min(24 * 60, fromHHMM(time) + len)));
  }, [serviceId, addonIds, time, services]);
  useEffect(() => {
    if (!serviceId) return;
    let live = true;
    staffOpeningsAction({
      shopId: data.shop.id,
      staffId: col.id,
      date: data.date,
      serviceId,
      addonIds: openingsKey.split("|")[1].split(",").filter(Boolean),
    }).then((r) => {
      if (live && r.ok) setOpenings({ key: openingsKey, ...r.data });
    });
    return () => {
      live = false;
    };
  }, [data.shop.id, data.date, col.id, serviceId, openingsKey]);
  const loaded = openings?.key === openingsKey ? openings : null;
  const startMinPicked = fromHHMM(time);
  const isOpen = loaded?.starts.includes(startMinPicked) ?? true;

  const groupPeople =
    picked && party.length
      ? [
          {
            customerId: forWho ?? picked.id,
            serviceId,
            addonIds,
            staffId: col.id as string | null,
          },
          ...party.map((m) => ({
            customerId: m.customerId,
            serviceId: m.serviceId,
            addonIds: [] as string[],
            staffId: m.staffId,
          })),
        ]
      : null;
  const groupKey = groupPeople ? JSON.stringify(groupPeople) : null;
  useEffect(() => {
    setFinder(null);
    setFinderPick(null);
  }, [groupKey]);
  const findTimes = async () => {
    if (!picked || !groupPeople) return;
    setFinderBusy(true);
    setFinderError(null);
    const r = await staffGroupOptionsAction(picked.id, {
      shopId: data.shop.id,
      date: data.date,
      people: groupPeople,
      afterMin: startMinPicked,
    });
    setFinderBusy(false);
    if (!r.ok) return setFinderError(r.error);
    setFinder(r.data);
    setFinderPick(null);
  };
  const bookPick = () =>
    run(
      () =>
        staffBookGroupAction(picked!.id, {
          shopId: data.shop.id,
          people: groupPeople!.map((p, i) => ({
            ...p,
            notes: i === 0 && notes ? notes : undefined,
          })),
          plan: finderPick!.plan,
          seats: seatsOf(finderPick!),
        }, deskPin()),
      (d) => {
        const r = d as {
          code: string | null;
          message: string | null;
          alternatives: GroupOptions | null;
        };
        if (r.code) return onDone();
        setFinderError(r.message);
        setFinderPick(null);
        if (r.alternatives) setFinder(r.alternatives);
      },
    );

  return (
    <div className="space-y-4">
      <div>
        <h2 className="text-lg font-semibold">{col.label}</h2>
        <div className="text-sm text-zinc-500">{prettyDate(data.date)}</div>
      </div>
      <div className="flex rounded-lg bg-zinc-100 p-1 text-sm">
        {(["appt", "block"] as const).map((t) => (
          <button
            key={t}
            onClick={() => setTab(t)}
            className={cx(
              "flex-1 rounded-md py-1.5 font-medium",
              tab === t ? "bg-white shadow-sm" : "text-zinc-600",
            )}
          >
            {t === "appt" ? "Book appointment" : "Block time"}
          </button>
        ))}
      </div>
      {tab === "appt" ? (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="Start">
              <ClockInput className="w-full" step={15} value={time} onChange={setTime} />
            </Field>
            <Field label="End">
              <ClockInput className="w-full" step={15} value={endTime} onChange={setEndTime} />
            </Field>
          </div>
          <div>
            <div className="mb-1 flex items-baseline justify-between text-xs font-medium text-zinc-700">
              <span>Open times</span>
              <span className="font-normal text-zinc-500">
                {col.intervalMin}-minute grid
              </span>
            </div>
            {!loaded ? (
              <div
                className="flex flex-wrap gap-1.5"
                aria-busy="true"
                aria-label="Loading open times"
              >
                {Array.from({ length: 8 }, (_, i) => (
                  <span
                    key={i}
                    className="h-7 w-16 animate-pulse rounded-full bg-zinc-100"
                  />
                ))}
              </div>
            ) : loaded.starts.length === 0 ? (
              <div className="rounded-lg bg-zinc-50 px-3 py-2 text-xs text-zinc-600">
                {loaded.reason ?? "No openings"} for this service with{" "}
                {col.label}.
              </div>
            ) : (
              <div className="flex max-h-32 flex-wrap gap-1.5 overflow-y-auto">
                {loaded.starts.map((m) => (
                  <button
                    key={m}
                    type="button"
                    aria-pressed={m === startMinPicked}
                    onClick={() => {
                      const len = Math.max(SNAP, fromHHMM(endTime) - fromHHMM(time));
                      setTime(hhmm(m));
                      setEndTime(hhmm(Math.min(24 * 60, m + len)));
                      setSqueeze(false);
                    }}
                    className={cx(
                      "rounded-full px-2.5 py-1 text-xs tabular ring-1 transition",
                      m === startMinPicked
                        ? "bg-ink-900 text-white ring-ink-900"
                        : "bg-white ring-zinc-300 hover:bg-zinc-50",
                    )}
                  >
                    {label(m)}
                  </button>
                ))}
              </div>
            )}
            {loaded && !isOpen && (
              <div className="mt-2 space-y-1.5 rounded-lg bg-amber-50 px-3 py-2 text-xs text-amber-900 ring-1 ring-amber-200">
                <div>
                  {label(startMinPicked)} isn&apos;t an open time on {col.label}
                  &apos;s grid for this service.
                </div>
                {loaded.canSqueeze && (
                  <label className="flex items-center gap-2 font-medium">
                    <input
                      type="checkbox"
                      checked={squeeze}
                      onChange={(e) => setSqueeze(e.target.checked)}
                    />{" "}
                    Squeeze in anyway (logged)
                  </label>
                )}
              </div>
            )}
          </div>
          <Field label="Service">
            <Select
              value={serviceId}
              onChange={(e) => {
                setServiceId(e.target.value);
                setAddonIds([]);
              }}
            >
              {mains.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.durationMin}m, {money(s.priceCents)})
                </option>
              ))}
            </Select>
          </Field>
          {addons.length > 0 && (
            <div>
              <div className="mb-1 text-xs font-medium text-zinc-700">
                Add-ons
              </div>
              <div className="flex flex-wrap gap-1.5">
                {addons.map((a) => {
                  const on = addonIds.includes(a.id);
                  return (
                    <button
                      key={a.id}
                      type="button"
                      onClick={() =>
                        setAddonIds(
                          on
                            ? addonIds.filter((x) => x !== a.id)
                            : [...addonIds, a.id],
                        )
                      }
                      className={cx(
                        "rounded-full px-2.5 py-1 text-xs ring-1",
                        on
                          ? "bg-ink-900 text-white ring-ink-900"
                          : "bg-white ring-zinc-300 hover:bg-zinc-50",
                      )}
                    >
                      {a.name} +{money(a.priceCents)}
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          <div>
            <div className="mb-1 text-xs font-medium text-zinc-700">Client</div>
            {picked ? (
              <>
                <div className="flex items-center justify-between rounded-lg bg-zinc-50 px-3 py-2 text-sm ring-1 ring-zinc-200">
                  <div className="min-w-0">
                    <ClientHitRow hit={picked} hideKids />
                    {picked.notes && (
                      <div className="mt-1 text-xs text-amber-700">
                        {picked.notes}
                      </div>
                    )}
                  </div>
                  <button
                    className="text-xs underline"
                    onClick={() => pick(null)}
                  >
                    Change
                  </button>
                </div>
                {!picked.family?.guardian && (kids.length > 0 || canFamily) && (
                  <div className="mt-2">
                    <FamilyParty
                      me={{ id: picked.id, firstName: picked.firstName }}
                      meLabel={picked.short}
                      kids={kids}
                      services={mains}
                      barbers={data.columns.map((c) => ({
                        id: c.id,
                        displayName: c.label,
                      }))}
                      firstServiceId={serviceId}
                      firstWho={forWho ?? picked.id}
                      onFirstWho={setForWho}
                      party={party}
                      onParty={setParty}
                      note="Everyone is booked together or not at all. Reminders go to the parent."
                    >
                      {canFamily && (
                        <AddChildInline
                          onAdd={async (input) => {
                            const r = await addChildAction(picked.id, input);
                            if (!r.ok) return r.error;
                            setPicked({
                              ...picked,
                              family: {
                                guardian: null,
                                kids: [...kids, r.data],
                              },
                            });
                            setParty(
                              togglePartyMember(
                                { firstWho: forWho ?? picked.id, party },
                                r.data.id,
                                { serviceId },
                              ).party,
                            );
                            return null;
                          }}
                        />
                      )}
                    </FamilyParty>
                    {groupPeople && (
                      <div
                        className="space-y-2"
                        data-testid="staff-group-finder"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="text-xs text-zinc-600">
                            {finder
                              ? `Times for everyone from ${label(startMinPicked)}`
                              : `Or let the slot finder seat all ${groupPeople.length}`}
                          </span>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={finderBusy}
                            onClick={findTimes}
                          >
                            {finderBusy
                              ? "Finding…"
                              : finder
                                ? "Refresh"
                                : "Find times"}
                          </Button>
                        </div>
                        {finderError && (
                          <Notice tone="amber">{finderError}</Notice>
                        )}
                        {finder && (
                          <GroupOptionsPicker
                            options={finder}
                            compact
                            selected={finderPick ? optionKey(finderPick) : null}
                            onPick={(o) =>
                              setFinderPick(
                                finderPick &&
                                  optionKey(finderPick) === optionKey(o)
                                  ? null
                                  : o,
                              )
                            }
                          />
                        )}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <>
                <Input
                  placeholder="Name, phone, email, ticket #, card…"
                  value={q}
                  onChange={(e) => setQ(e.target.value)}
                />
                {found.length > 0 && (
                  <div className="mt-1 divide-y divide-zinc-100 rounded-lg ring-1 ring-zinc-200">
                    <FamilyPickList hits={found} onPick={pick} />
                  </div>
                )}
                <div className="mt-2 text-xs text-zinc-500">Or new client:</div>
                <div className="mt-1 grid grid-cols-2 gap-2">
                  <Input
                    placeholder="First name"
                    value={first}
                    onChange={(e) => setFirst(e.target.value)}
                  />
                  <Input
                    placeholder="Last name"
                    value={last}
                    onChange={(e) => setLast(e.target.value)}
                  />
                  <ClientEntryFields fields={entry} values={details} onChange={setDetails} />
                </div>
              </>
            )}
          </div>
          <Field label="Notes">
            <Textarea
              rows={2}
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
            />
          </Field>
          {error && <Notice tone="red">{error}</Notice>}
          {visitMin() > 0 && endShorterThanService(fromHHMM(time), fromHHMM(endTime), visitMin()) && (
            <Notice tone="red">This visit is {visitMin()} minutes. The end can&apos;t be earlier than that.</Notice>
          )}
          <Button
            className="w-full"
            size="lg"
            disabled={
              pending ||
              !serviceId ||
              fromHHMM(endTime) <= fromHHMM(time) ||
              endShorterThanService(fromHHMM(time), fromHHMM(endTime), visitMin()) ||
              (!finderPick && !!loaded && !isOpen && !squeeze)
            }
            onClick={() =>
              finderPick
                ? bookPick()
                : run(
                    () =>
                      picked && party.length
                        ? staffFamilyBookingAction({
                            shopId: data.shop.id,
                            guardianId: picked.id,
                            date: data.date,
                            startMin: fromHHMM(time),
                            squeezeIn: squeeze && !isOpen,
                            people: [
                              {
                                customerId: forWho ?? picked.id,
                                serviceId,
                                addonIds: addonIds.filter((id) => addons.some((a) => a.id === id)),
                                staffId: col.id,
                                timing: "same_time" as const,
                              },
                              ...party.map((m) => ({
                                customerId: m.customerId,
                                serviceId: m.serviceId,
                                addonIds: [],
                                staffId: m.staffId,
                                timing: m.timing,
                              })),
                            ],
                          }, deskPin())
                        : createStaffAppointmentAction({
                            shopId: data.shop.id,
                            staffId: col.id,
                            date: data.date,
                            startMin: fromHHMM(time),
                            endMin: fromHHMM(endTime),
                            serviceId,
                            addonIds: addonIds.filter((id) => addons.some((a) => a.id === id)),
                            customerId: picked ? (forWho ?? picked.id) : null,
                            customer: picked
                              ? null
                              : {
                                  firstName: first || q.split(" ")[0] || "",
                                  lastName: last,
                                },
                            details: picked ? null : entryPayload(entry, details),
                            notes,
                            squeezeIn: squeeze && !isOpen,
                          }, deskPin()),
                    onDone,
                  )
            }
          >
            {finderPick
              ? `Book all ${finderPick.seats.length}, ${fmtClock(finderPick.startsAt)} – ${fmtClock(finderPick.endsAt)}`
              : `${squeeze && !isOpen ? "Squeeze in" : "Book"} ${label(fromHHMM(time))}–${label(fromHHMM(endTime))}${addonIds.length ? ` · ${addonIds.length} add-on${addonIds.length === 1 ? "" : "s"}` : ""}`}
          </Button>
          {backEntry && nowMin !== null && fromHHMM(time) < nowMin && (
            <p className="text-xs text-zinc-500">Earlier today. This back-entry is logged.</p>
          )}
        </div>
      ) : (
        <div className="space-y-3">
          <div className="grid grid-cols-2 gap-3">
            <Field label="From">
              <ClockInput className="w-full" value={time} onChange={setTime} />
            </Field>
            <Field label="To">
              <ClockInput className="w-full" value={endTime} onChange={setEndTime} />
            </Field>
          </div>
          <ReasonPicker
            reasons={reasons}
            value={reasonId}
            onChange={setReasonId}
            note={note}
            onNote={setNote}
          />
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              checked={allShops}
              onChange={(e) => setAllShops(e.target.checked)}
              data-testid="block-all-shops"
            />{" "}
            Block at all shops
            <span className="text-xs text-zinc-500">
              (untick to block this shop only)
            </span>
          </label>
          {error && <Notice tone="red">{error}</Notice>}
          {conflicts ? (
            <ConflictConfirm
              conflicts={conflicts}
              pending={pending}
              onConfirm={() => block(true)}
              onCancel={() => setConflicts(null)}
            />
          ) : (
            <Button
              className="w-full"
              disabled={pending || !reasonId}
              onClick={() => block(false)}
            >
              Block time
            </Button>
          )}
        </div>
      )}
    </div>
  );
}

/** At check-in: the appointment is for someone else on the same family account (booked under the parent, the child came). */
function FamilySwitch({
  appointmentId,
  onDone,
}: {
  appointmentId: string;
  onDone: () => void;
}) {
  const [members, setMembers] = useState<
    | {
        id: string;
        name: string;
        child: boolean;
        age: number | null;
        current: boolean;
      }[]
    | null
  >(null);
  const { pending, error, run } = useAction();
  useEffect(() => {
    let live = true;
    householdMembersAction(appointmentId).then((r) => {
      if (live && r.ok) setMembers(r.data);
    });
    return () => {
      live = false;
    };
  }, [appointmentId]);
  if (!members || members.length < 2) return null;
  return (
    <div className="mt-2 text-sm" data-testid="family-switch">
      <span className="text-zinc-500">Who&apos;s in the chair: </span>
      <span className="inline-flex flex-wrap gap-1">
        {members.map((m) => (
          <button
            key={m.id}
            type="button"
            disabled={pending || m.current}
            onClick={() =>
              run(() => setAppointmentMemberAction(appointmentId, m.id), onDone)
            }
            className={cx(
              "rounded-full px-2 py-0.5 text-xs ring-1",
              m.current
                ? "bg-ink-900 text-white ring-ink-900"
                : "bg-white ring-zinc-300 hover:bg-zinc-50",
            )}
          >
            {m.name.split(" ")[0]}
            {m.age != null ? ` (${m.age})` : ""}
          </button>
        ))}
      </span>
      {error && <p className="mt-1 text-xs text-red-700">{error}</p>}
    </div>
  );
}
