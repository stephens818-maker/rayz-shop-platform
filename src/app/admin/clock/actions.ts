"use server";

import { revalidatePath } from "next/cache";
import { cookies, headers } from "next/headers";
import { z } from "zod";
import QRCode from "qrcode";
import { and, eq, isNull } from "drizzle-orm";
import { db } from "@/db";
import { clockDevices, shops, staff, staffShops } from "@/db/schema";
import { clientIp } from "@/lib/client-ip";
import { safe } from "@/server/action";
import { authorize, can, getStaffContext } from "@/server/auth/staff";
import { HANDOFF_COOKIE, SESSION_COOKIE } from "@/server/auth/cookies";
import { lockedHandoff } from "@/server/auth/handoff-lock";
import { sha256, verifyToken } from "@/server/auth/tokens";
import { clockProofUrl } from "@/server/clock-codes";
import { issueKioskQr, type ClockNonce } from "@/server/clock-security";
import { startPairing } from "@/server/clock-pairing";
import { type Actor } from "@/server/audit";
import { forbidden, notFound } from "@/server/errors";
import { type Welcome, clockInWelcome } from "@/server/milestones/day";
import { declareAtClockOut } from "@/server/tips/declarations";
import {
  DEVICE_COOKIE,
  acceptKioskPin,
  clearPin,
  deviceFromToken,
  kioskOperator,
  onShopTeam,
  checkPin,
  punch,
  registerDevice,
  revokeDevice,
  setOpensEarly,
  setPin,
  shopClocks,
  unlockPin,
  type ClockState,
  type PunchResult,
} from "@/server/time-clock";

export type PunchReply = PunchResult & {
  welcome?: Welcome | null;
  cashTips?: Awaited<ReturnType<typeof declareAtClockOut>>;
};

/** Clocking in is when they get their congratulations. */
async function withWelcome(
  r: PunchResult,
  staffId: string,
  actor: Actor,
  via: "clock" | "kiosk",
): Promise<PunchReply> {
  if (r.kind !== "done" || r.type !== "in") return r;
  return { ...r, welcome: await clockInWelcome(staffId, actor, via) };
}

const PunchType = z.enum(["in", "out", "break_start", "break_end"]);
const Gps = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    accuracyM: z.number().min(0).max(100_000).nullable(),
  })
  .nullable();
const Photo = z.string().max(400_000).nullable();
/** Each send's single-use nonce and the time it was sent; the clock page makes a new one every time. */
const Nonce = z.object({ id: z.string().max(128), at: z.union([z.number(), z.string().max(40)]) }).optional();
const noNonce: ClockNonce = { id: null, at: null };
/** Break start only: what the break is for and how long it's planned to take (empty: open). */
const BreakPlan = {
  breakReasonId: z.uuid().nullable().optional(),
  plannedMin: z.number().int().nullable().optional(),
};
type BreakPlanInput = {
  breakReasonId?: string | null;
  plannedMin?: number | null;
};

async function requestIp(): Promise<string | null> {
  return clientIp(await headers());
}

async function thisDevice() {
  return deviceFromToken((await cookies()).get(DEVICE_COOKIE)?.value);
}

function refresh() {
  // The clock page already shows the punch it just got back. Rebuilding that page inside the click was the slow part.
  revalidatePath("/admin/timesheets");
}

/** A punch from the signed-in person's own phone or browser. */
export async function punchAction(
  input: {
    shopId: string;
    type: string;
    gps: { lat: number; lng: number; accuracyM: number | null } | null;
    photo: string | null;
    /** Their own time clock PIN. With it, the punch counts without the front-desk clock. */
    pin?: string;
    confirmTimeOff?: boolean;
    /** The front-desk QR code or NFC tag from the address this page was opened with. */
    proof?: { qr?: string; tag?: string };
    /** Clocking out: today's cash tips, declared with the attestation. */
    cashTips?: { cents: number; attest: boolean } | null;
    nonce?: { id: string; at: number | string };
  } & BreakPlanInput,
) {
  return safe<PunchReply>(async () => {
    const ctx = await authorize("timeclock.punch");
    const v = z
      .object({
        shopId: z.uuid(),
        type: PunchType,
        gps: Gps,
        photo: Photo,
        pin: z.string().regex(/^\d{4,6}$/, "Enter your PIN.").optional(),
        confirmTimeOff: z.boolean().optional(),
        proof: z.object({ qr: z.string().max(200).optional(), tag: z.string().max(64).optional() }).optional(),
        cashTips: z.object({ cents: z.number().int().min(0).max(1_000_000), attest: z.boolean() }).nullish(),
        nonce: Nonce,
        ...BreakPlan,
      })
      .parse(input);
    if (v.pin) await checkPin(ctx.staff.id, v.pin);
    const device = await thisDevice();
    const r = await punch({
      staffId: ctx.staff.id,
      shopId: v.shopId,
      type: v.type,
      source: "self",
      evidence: {
        deviceShopId: device?.shopId ?? null,
        ip: await requestIp(),
        gps: v.gps,
      },
      proof: v.proof,
      nonce: v.nonce ?? noNonce,
      deviceId: device?.shopId === v.shopId ? device.id : null,
      photo: v.photo,
      confirmTimeOff: v.confirmTimeOff,
      breakReasonId: v.breakReasonId ?? null,
      plannedMin: v.plannedMin ?? null,
      actor: ctx.actor,
      pinChecked: !!v.pin,
    });
    refresh();
    const reply = await withWelcome(r, ctx.staff.id, ctx.actor, "clock");
    if (r.kind !== "done" || r.type !== "out" || !v.cashTips || !can(ctx, "tips.own")) return reply;
    revalidatePath("/admin/my-tips");
    return { ...reply, cashTips: await declareAtClockOut({ staffId: ctx.staff.id, shopId: v.shopId, cents: v.cashTips.cents, attested: v.cashTips.attest, actor: ctx.actor }) };
  });
}

const NOT_A_CLOCK = "This device isn't a front-desk clock. Ask a manager to pair it.";
const NOT_YOUR_CLOCK = "This browser isn't registered as one of your shops' time clock devices.";

/**
 * The front-desk clock this browser is. A paired one runs on its token alone. A registered one needs
 * the signed-in person to hold the kiosk permission at that shop, looked up for this shop only.
 */
async function kioskDevice() {
  await getStaffContext();
  const jar = await cookies();
  const token = jar.get(DEVICE_COOKIE)?.value ?? null;
  if (!token) throw forbidden(NOT_A_CLOCK);
  const [d] = await db
    .select({ id: clockDevices.id, shopId: clockDevices.shopId, label: clockDevices.label, shop: shops.name, pairedAt: clockDevices.pairedAt, installHash: clockDevices.installHash })
    .from(clockDevices)
    .innerJoin(shops, eq(shops.id, clockDevices.shopId))
    .where(and(eq(clockDevices.tokenHash, sha256(token)), isNull(clockDevices.revokedAt)));
  if (!d || d.installHash) throw forbidden(NOT_A_CLOCK);
  const device = { id: d.id, shopId: d.shopId, label: d.label, shop: d.shop };
  if (d.pairedAt) return { device, by: `kiosk:${d.label}` };
  const handoff = jar.get(HANDOFF_COOKIE)?.value;
  if (handoff && (await lockedHandoff(handoff))) throw forbidden(NOT_A_CLOCK);
  const raw = jar.get(SESSION_COOKIE)?.value;
  const payload = raw ? await verifyToken<{ sub?: string; sid?: string; iat?: number }>(raw, "staff_session") : null;
  if (!payload?.sid || !payload.sub) throw forbidden(NOT_A_CLOCK);
  const op = await kioskOperator({ sid: payload.sid, staffId: payload.sub, iat: payload.iat }, d.shopId);
  if (!op.ok) throw forbidden(op.signedIn ? NOT_YOUR_CLOCK : NOT_A_CLOCK);
  return { device, by: `kiosk:${d.label} (${op.label})` };
}

const pinWhere = (device: { id: string; shopId: string }, by: string) => ({ deviceId: device.id, shopId: device.shopId, via: "kiosk_web" as const, by });

const statusOf = (s: ClockState) => ({
  kind: "status" as const,
  state: s.state,
  next: s.next,
  shop: s.shift?.shop ?? null,
  since: s.shift?.start.toISOString() ?? null,
});

/** The QR code the front-desk clock shows, for phones to scan: signed, single-use, good for a minute, redrawn every 15 seconds. */
export async function kioskQrAction() {
  return safe(async () => {
    const { device } = await kioskDevice();
    const { code, expiresAt, refreshAt } = issueKioskQr(device);
    const svg = await QRCode.toString(clockProofUrl(device.shopId, { qr: code }), { type: "svg", margin: 1, errorCorrectionLevel: "M" });
    return { svg, expiresAt: refreshAt.toISOString(), validUntil: expiresAt.toISOString() };
  });
}

/** On the front-desk clock: checks someone's PIN and says what they can punch next. */
export async function kioskStatusAction(input: {
  staffId: string;
  pin: string;
}) {
  return safe(async () => {
    const { device, by } = await kioskDevice();
    const v = z
      .object({ staffId: z.uuid(), pin: z.string().max(12) })
      .parse(input);
    const s = await acceptKioskPin(v.staffId, v.pin, pinWhere(device, by));
    return statusOf(s);
  });
}

/**
 * PIN plus, when the only next step is clocking in and a photo isn't required, the clock-in itself.
 * One round trip instead of PIN, then a button, then another round trip.
 */
export async function kioskEnterAction(
  input: {
    staffId: string;
    pin: string;
    photo: string | null;
    confirmTimeOff?: boolean;
    nonce?: { id: string; at: number | string };
  },
) {
  return safe(async () => {
    const { device, by } = await kioskDevice();
    const v = z
      .object({
        staffId: z.uuid(),
        pin: z.string().max(12),
        photo: Photo,
        confirmTimeOff: z.boolean().optional(),
        nonce: Nonce,
      })
      .parse(input);
    const s = await acceptKioskPin(v.staffId, v.pin, pinWhere(device, by));
    const clockIn = s.next.length === 1 && s.next[0] === "in";
    if (!clockIn) return statusOf(s);
    const [clock] = await shopClocks([device.shopId]);
    if (clock?.settings.photo === "required" && !v.photo) return statusOf(s);
    const actor = { staffId: v.staffId, label: by };
    const r = await punch({
      staffId: v.staffId,
      shopId: device.shopId,
      type: "in",
      source: "kiosk",
      evidence: { deviceShopId: device.shopId, ip: await requestIp(), gps: null },
      deviceId: device.id,
      nonce: v.nonce ?? noNonce,
      photo: v.photo,
      confirmTimeOff: v.confirmTimeOff,
      actor,
    });
    refresh();
    const reply = await withWelcome(r, v.staffId, actor, "kiosk");
    return reply.kind === "confirm" ? reply : { ...reply, kind: "done" as const };
  });
}

/** A punch on the front-desk clock, as the person whose PIN was typed. */
export async function kioskPunchAction(
  input: {
    staffId: string;
    pin: string;
    type: string;
    photo: string | null;
    confirmTimeOff?: boolean;
    nonce?: { id: string; at: number | string };
  } & BreakPlanInput,
) {
  return safe<PunchReply>(async () => {
    const { device, by } = await kioskDevice();
    const v = z
      .object({
        staffId: z.uuid(),
        pin: z.string().max(12),
        type: PunchType,
        photo: Photo,
        confirmTimeOff: z.boolean().optional(),
        nonce: Nonce,
        ...BreakPlan,
      })
      .parse(input);
    await acceptKioskPin(v.staffId, v.pin, pinWhere(device, by));
    const actor = { staffId: v.staffId, label: by };
    const r = await punch({
      staffId: v.staffId,
      shopId: device.shopId,
      type: v.type,
      source: "kiosk",
      evidence: {
        deviceShopId: device.shopId,
        ip: await requestIp(),
        gps: null,
      },
      deviceId: device.id,
      nonce: v.nonce ?? noNonce,
      photo: v.photo,
      confirmTimeOff: v.confirmTimeOff,
      breakReasonId: v.breakReasonId ?? null,
      plannedMin: v.plannedMin ?? null,
      actor,
    });
    refresh();
    return withWelcome(r, v.staffId, actor, "kiosk");
  });
}

export async function setPinAction(pin: string) {
  return safe(async () => {
    const ctx = await authorize("timeclock.punch");
    await setPin(ctx.staff.id, z.string().max(12).parse(pin), ctx.actor);
    refresh();
    return null;
  });
}

export async function setOpensEarlyAction(on: boolean) {
  return safe(async () => {
    const ctx = await authorize("timeclock.punch");
    await setOpensEarly(ctx.staff.id, z.boolean().parse(on), ctx.actor);
    refresh();
    return null;
  });
}

export async function clearPinAction(staffId: string, shopId: string) {
  return safe(async () => {
    const ctx = await authorize("timesheet.edit");
    if (!ctx.shopIds.includes(shopId)) throw forbidden();
    if (staffId === ctx.staff.id)
      throw forbidden("Reset your own PIN on your Time clock page.");
    await clearPin(z.uuid().parse(staffId), ctx.actor, shopId);
    refresh();
    return null;
  });
}

/** A manager lifts a PIN locked after five wrong tries; the PIN stays as it is. Not their own. */
export async function unlockPinAction(staffId: string, shopId: string) {
  return safe(async () => {
    const ctx = await authorize("timesheet.edit");
    if (!ctx.shopIds.includes(shopId)) throw forbidden();
    if (staffId === ctx.staff.id) throw forbidden("Ask another manager to unlock your own PIN.");
    const id = z.uuid().parse(staffId);
    await onShopTeam(shopId, id);
    await unlockPin(id, ctx.actor, shopId);
    refresh();
    return null;
  });
}

/** Makes this browser one of a shop's front-desk clocks: a long-lived cookie holds its token. */
export async function registerDeviceAction(input: {
  shopId: string;
  label: string;
}) {
  return safe(async () => {
    const ctx = await authorize("settings.shop");
    const v = z
      .object({ shopId: z.uuid(), label: z.string().max(60) })
      .parse(input);
    if (!ctx.shopIds.includes(v.shopId)) throw forbidden();
    const d = await registerDevice(v.shopId, v.label, ctx.actor);
    (await cookies()).set(DEVICE_COOKIE, d.token, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 400 * 86_400,
    });
    refresh();
    revalidatePath("/admin/time-clock");
    return d.id;
  });
}

/** A one-time code (and its QR code) that pairs a tablet as this shop's front-desk clock, with no shop login on it. */
export async function startPairingAction(input: { shopId: string; label: string }) {
  return safe(async () => {
    const ctx = await authorize("settings.shop");
    const v = z.object({ shopId: z.uuid(), label: z.string().max(60) }).parse(input);
    return startPairing({ actor: ctx.actor, shopIds: ctx.shopIds }, v.shopId, v.label);
  });
}

export async function revokeDeviceAction(id: string) {
  return safe(async () => {
    const ctx = await authorize("settings.shop");
    await revokeDevice(z.uuid().parse(id), ctx.shopIds, ctx.actor);
    revalidatePath("/admin/time-clock");
    return null;
  });
}

/** A manager sets or resets the PIN someone uses on the front-desk clock. */
export async function setStaffPinAction(staffId: string, pin: string) {
  return safe(async () => {
    const ctx = await authorize("timesheet.edit");
    const id = z.uuid().parse(staffId);
    const [row] = await db.select({ id: staff.id, kind: staff.kind }).from(staff).where(eq(staff.id, id));
    if (!row || row.kind !== "person") throw notFound("Staff member");
    if (!ctx.brandWide) {
      const shopsFor = await db.select({ shopId: staffShops.shopId }).from(staffShops).where(eq(staffShops.staffId, id));
      if (!shopsFor.some((s) => ctx.shopIds.includes(s.shopId))) throw forbidden("That person isn't at one of your shops.");
    }
    await setPin(id, pin, ctx.actor);
    revalidatePath(`/admin/staff/${id}`);
    return null;
  });
}
