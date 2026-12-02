"use client";

import { useEffect, useRef, useState, useTransition } from "react";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  Input,
  Notice,
  Select,
  cx,
} from "@/components/ui";
import { deskPin } from "@/components/desk-pin";
import { columnPunchAction } from "../calendar/actions";
import { CelebrationModal } from "@/components/celebration";
import { useAction } from "@/components/use-action";
import {
  FLAG_LABEL,
  PUNCH_LABEL,
  type PunchFlag,
  type PunchType,
} from "@/domain/time-clock";
import type { Welcome } from "@/server/milestones/day";
import {
  kioskEnterAction,
  kioskPunchAction,
  kioskQrAction,
  punchAction,
  registerDeviceAction,
  setOpensEarlyAction,
  setPinAction,
} from "./actions";
import { formatTime } from "@/lib/time";

/** The shared clock closes their congratulations by itself, for the next person in line. */
const KIOSK_WELCOME_MS = 15_000;

type Gps = { lat: number; lng: number; accuracyM: number | null };
type Done = {
  kind: "done";
  type: PunchType;
  at: Date | string;
  shop: string;
  flags: PunchFlag[];
  notes: string[];
};

const time = (d: Date | string) =>
  formatTime(d);

/** A new single-use nonce for every send, retries included: the server refuses one it has seen. */
const freshNonce = () => ({ id: crypto.randomUUID(), at: Date.now() });

const BUTTON_TONE: Record<
  PunchType,
  "primary" | "secondary" | "danger" | "dark"
> = {
  in: "primary",
  break_start: "secondary",
  break_end: "primary",
  out: "dark",
};

function location(): Promise<Gps | null> {
  return new Promise((resolve) => {
    if (typeof navigator === "undefined" || !navigator.geolocation)
      return resolve(null);
    navigator.geolocation.getCurrentPosition(
      (p) =>
        resolve({
          lat: p.coords.latitude,
          lng: p.coords.longitude,
          accuracyM: Number.isFinite(p.coords.accuracy)
            ? Math.round(p.coords.accuracy)
            : null,
        }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 },
    );
  });
}

/** A small JPEG (about 480 px wide) from the camera, so a punch photo stays a few dozen KB. */
async function shrink(file: File): Promise<string> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const i = new Image();
      i.onload = () => resolve(i);
      i.onerror = reject;
      i.src = url;
    });
    const scale = Math.min(1, 480 / Math.max(img.width, img.height));
    const c = document.createElement("canvas");
    c.width = Math.round(img.width * scale);
    c.height = Math.round(img.height * scale);
    c.getContext("2d")!.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL("image/jpeg", 0.7);
  } finally {
    URL.revokeObjectURL(url);
  }
}

function PhotoInput({
  mode,
  value,
  onChange,
}: {
  mode: "off" | "optional" | "required";
  value: string | null;
  onChange: (v: string | null) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  if (mode === "off") return null;
  return (
    <div className="flex items-center gap-3 text-sm">
      <input
        ref={ref}
        type="file"
        accept="image/*"
        capture="user"
        className="hidden"
        onChange={async (e) => {
          const f = e.target.files?.[0];
          onChange(f ? await shrink(f) : null);
        }}
      />
      {value ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={value}
          alt="Your punch photo"
          className="h-14 w-14 rounded-md object-cover"
        />
      ) : null}
      <Button
        type="button"
        variant="secondary"
        size="sm"
        onClick={() => ref.current?.click()}
      >
        {value
          ? "Retake photo"
          : mode === "required"
            ? "Take photo (required)"
            : "Add a photo (optional)"}
      </Button>
      {value && (
        <button
          type="button"
          className="text-xs text-zinc-500 underline"
          onClick={() => onChange(null)}
        >
          Remove
        </button>
      )}
    </div>
  );
}

function Result({ r }: { r: Done }) {
  return (
    <Notice tone={r.flags.length ? "amber" : "green"}>
      <strong>
        {PUNCH_LABEL[r.type]} at {time(r.at)}
      </strong>{" "}
      at {r.shop}.
      {r.flags.length
        ? ` Flagged: ${r.flags.map((f) => FLAG_LABEL[f]).join(", ")}.`
        : ""}
      {r.notes.map((n) => (
        <span key={n} className="block">
          {n}
        </span>
      ))}
    </Notice>
  );
}

export interface ClockShop {
  id: string;
  name: string;
  gps: boolean;
  photo: "off" | "optional" | "required";
  rule: string;
}

export interface BreakReason {
  id: string;
  label: string;
}

const PLANNED = [10, 15, 20, 30, 45, 60] as const;

/** At break start: what it's for and how long, for the block-out it puts on the calendar. */
function BreakPlan({
  reasons,
  reasonId,
  minutes,
  onChange,
}: {
  reasons: BreakReason[];
  reasonId: string;
  minutes: string;
  onChange: (v: { reasonId?: string; minutes?: string }) => void;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 text-sm">
      <label className="block">
        <span className="mb-1 block text-xs text-zinc-500">Break for</span>
        <Select
          value={reasonId}
          onChange={(e) => onChange({ reasonId: e.target.value })}
          aria-label="Break reason"
        >
          {reasons.map((r) => (
            <option key={r.id} value={r.id}>
              {r.label}
            </option>
          ))}
        </Select>
      </label>
      <label className="block">
        <span className="mb-1 block text-xs text-zinc-500">How long</span>
        <Select
          value={minutes}
          onChange={(e) => onChange({ minutes: e.target.value })}
          aria-label="Planned break length"
        >
          <option value="">Until I end it</option>
          {PLANNED.map((m) => (
            <option key={m} value={m}>
              {m} minutes
            </option>
          ))}
        </Select>
      </label>
    </div>
  );
}

const planOf = (type: PunchType, reasonId: string, minutes: string) =>
  type === "break_start"
    ? {
        breakReasonId: reasonId || null,
        plannedMin: minutes ? Number(minutes) : null,
      }
    : {};

/** The phone clock: pick the shop you're working at, then clock in, take a break, clock out. */
export function ClockPanel({
  shops,
  state,
  shiftShopId,
  since,
  breakSince,
  next,
  defaultShopId,
  breakReasons,
  proof,
  deviceShopId,
  cashTips,
}: {
  /** Opened from the front-desk QR code or the shop's NFC tag. */
  proof?: { shopId: string; qr?: string; tag?: string } | null;
  /** This browser is the registered front-desk clock for this shop. */
  deviceShopId?: string | null;
  /** Ask for today's cash tips at clock-out, with this attestation. */
  cashTips?: { attestation: string } | null;
  shops: ClockShop[];
  state: "off" | "working" | "on_break";
  shiftShopId: string | null;
  since: string | null;
  breakSince: string | null;
  next: PunchType[];
  defaultShopId: string | null;
  breakReasons: BreakReason[];
}) {
  const [shopId, setShopId] = useState(
    shiftShopId ?? (proof && shops.some((s) => s.id === proof.shopId) ? proof.shopId : null) ?? defaultShopId ?? shops[0]?.id ?? "",
  );
  // The punch comes back in the action. The page does not rebuild, so the buttons follow this instead of waiting on a refresh.
  const [live, setLive] = useState<{ state: "off" | "working" | "on_break"; next: PunchType[]; since: string | null; breakSince: string | null; shiftShopId: string | null } | null>(null);
  const view = live ?? { state, next, since, breakSince, shiftShopId };
  const [photo, setPhoto] = useState<string | null>(null);
  const [breakReasonId, setBreakReasonId] = useState(breakReasons[0]?.id ?? "");
  const [planned, setPlanned] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [welcome, setWelcome] = useState<Welcome | null>(null);
  const [step, setStep] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [tips, setTips] = useState("");
  const [attest, setAttest] = useState(false);
  const [tipNote, setTipNote] = useState<{ tone: "green" | "amber"; text: string } | null>(null);
  const [pending, start] = useTransition();
  const shop = shops.find((s) => s.id === shopId);
  const scanned = !!proof && proof.shopId === shopId && !!(proof.qr || proof.tag);
  const canPunchHere = (!!deviceShopId && deviceShopId === shopId) || scanned;
  const tipCents = tips.trim() === "" ? null : Math.round(Number(tips) * 100);
  const tipProblem =
    tipCents === null ? null : !Number.isFinite(tipCents) || tipCents < 0 || tipCents > 1_000_000 ? "Enter cash tips from $0 to $10,000." : !attest ? "Check the box to declare your cash tips." : null;

  const go = (type: PunchType, confirmTimeOff = false) =>
    start(async () => {
      setError(null);
      setDone(null);
      setTipNote(null);
      const declaring = type === "out" && cashTips && tipCents !== null;
      if (declaring && tipProblem) return setError(tipProblem);
      let gps: Gps | null = null;
      if (shop?.gps) {
        setStep("Getting your location…");
        gps = await location();
      }
      setStep(null);
      const r = await punchAction({
        shopId,
        type,
        gps,
        photo,
        confirmTimeOff,
        ...(proof?.shopId === shopId ? { proof: { qr: proof.qr, tag: proof.tag } } : {}),
        ...planOf(type, breakReasonId, planned),
        cashTips: declaring ? { cents: tipCents, attest } : null,
        pin,
        nonce: freshNonce(),
      });
      if (!r.ok) return setError(r.error);
      if (r.data.kind === "confirm") {
        if (window.confirm(r.data.message)) go(type, true);
        return;
      }
      if (r.data.cashTips?.declared) setTipNote({ tone: "green", text: `Declared $${(r.data.cashTips.declared.amountCents / 100).toFixed(2)} of cash tips for today.` });
      else if (r.data.cashTips?.error) setTipNote({ tone: "amber", text: `Your cash tips weren't declared: ${r.data.cashTips.error} You can declare them on My tips.` });
      setTips("");
      setAttest(false);
      setPin("");
      setDone(r.data);
      setWelcome(r.data.welcome ?? null);
      const at = typeof r.data.at === "string" ? r.data.at : r.data.at.toISOString();
      setLive((cur) => {
        const was = cur ?? { state, next, since, breakSince, shiftShopId };
        if (r.data.kind !== "done") return cur;
        if (r.data.type === "out") return { state: "off", next: ["in"], since: null, breakSince: null, shiftShopId: null };
        if (r.data.type === "break_start") return { state: "on_break", next: ["break_end", "out"], since: was.since ?? at, breakSince: at, shiftShopId: shopId };
        if (r.data.type === "in") return { state: "working", next: ["break_start", "out"], since: at, breakSince: null, shiftShopId: shopId };
        return { state: "working", next: ["break_start", "out"], since: was.since ?? at, breakSince: null, shiftShopId: shopId };
      });
      setPhoto(null);
      setPlanned("");
    });

  return (
    <Card className="space-y-4 p-5">
      {welcome && (
        <CelebrationModal
          title={`Congratulations, ${welcome.firstName}!`}
          lines={welcome.items.map((i) => i.text)}
          onClose={() => setWelcome(null)}
        />
      )}
      <div>
        <div className="text-xs uppercase tracking-wide text-zinc-500">
          Right now
        </div>
        <div className="text-2xl font-semibold">
          {view.state === "working" && view.since
            ? `You're already clocked in since ${time(view.since)}.`
            : view.state === "off"
              ? "Clocked out"
              : view.state === "on_break"
                ? "On a break"
                : "Working"}
          {view.since && view.state === "on_break" ? (
            <span className="ml-2 text-base font-normal text-zinc-500">
              since {time(view.breakSince ?? view.since)}
            </span>
          ) : null}
        </div>
      </div>
      {shops.length > 1 && (
        <label className="block text-sm">
          <span className="mb-1 block text-xs text-zinc-500">
            Shop you&apos;re working at
          </span>
          <Select
            value={shopId}
            onChange={(e) => setShopId(e.target.value)}
            disabled={view.state !== "off"}
            aria-label="Shop"
          >
            {shops.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </label>
      )}
      {shop && <p className="text-xs text-zinc-500">{shop.rule}</p>}
      {shop && (
        <PhotoInput mode={shop.photo} value={photo} onChange={setPhoto} />
      )}
      {view.next.includes("break_start") && breakReasons.length > 0 && (
        <BreakPlan
          reasons={breakReasons}
          reasonId={breakReasonId}
          minutes={planned}
          onChange={(v) => {
            if (v.reasonId !== undefined) setBreakReasonId(v.reasonId);
            if (v.minutes !== undefined) setPlanned(v.minutes);
          }}
        />
      )}
      {cashTips && view.next.includes("out") && (
        <fieldset className="space-y-2 rounded-lg border border-zinc-200 p-3 text-sm">
          <legend className="px-1 text-xs font-medium text-zinc-600">Cash tips today (when you clock out)</legend>
          <label className="block">
            <span className="mb-1 block text-xs text-zinc-500">Cash handed to you that wasn&apos;t rung up on a ticket. Leave it empty to declare later on My tips.</span>
            <Input inputMode="decimal" placeholder="0.00" value={tips} onChange={(e) => setTips(e.target.value)} aria-label="Cash tips today" className="w-32" />
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={attest} onChange={(e) => setAttest(e.target.checked)} className="mt-0.5" />
            <span>{cashTips.attestation}</span>
          </label>
        </fieldset>
      )}
      <label className="block text-sm">
        <span className="mb-1 block text-xs text-zinc-500">Your PIN</span>
        <Input type="password" inputMode="numeric" autoComplete="off" maxLength={6} value={pin} onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))} aria-label="Your PIN" className="w-32" data-testid="clock-pin" />
      </label>
      {!canPunchHere && pin.length < 4 && (
        <Notice>
          {shopId
            ? "Enter your PIN to clock in. It says who punched, here or on the front-desk clock."
            : "Pick the shop you're working at."}
        </Notice>
      )}
      <div className="grid grid-cols-2 gap-3">
        {view.next.map((t) => (
          <Button
            key={t}
            variant={BUTTON_TONE[t]}
            className={cx("h-14 text-base", view.next.length === 1 && "col-span-2")}
            disabled={pending || !shopId || pin.length < 4}
            onClick={() => go(t)}
          >
            {PUNCH_LABEL[t]}
          </Button>
        ))}
      </div>
      {step && <p className="text-sm text-zinc-500">{step}</p>}
      {error && <Notice tone="red">{error}</Notice>}
      {done && <Result r={done} />}
      {tipNote && <Notice tone={tipNote.tone}>{tipNote.text}</Notice>}
    </Card>
  );
}

export function PinForm({ hasPin }: { hasPin: boolean }) {
  const { pending, error, run } = useAction();
  const [pin, setPin] = useState("");
  const [again, setAgain] = useState("");
  const [saved, setSaved] = useState(false);
  return (
    <Card>
      <CardHeader
        title="Front-desk PIN"
        subtitle={
          hasPin
            ? "Set. Change it any time."
            : "Set a 4 to 6 digit PIN to punch on the shop's front-desk clock."
        }
      />
      <form
        method="get"
        className="flex flex-wrap items-end gap-3 p-4 pt-0"
        onSubmit={(e) => {
          // A real POST of this page is a 400 from Next (it isn't a server action). Stay on the page.
          e.preventDefault();
          setSaved(false);
          if (pin !== again) return;
          run(
            () => setPinAction(pin),
            () => {
              setPin("");
              setAgain("");
              setSaved(true);
            },
          );
        }}
      >
        <Input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          placeholder="New PIN"
          value={pin}
          onChange={(e) => setPin(e.target.value.replace(/\D/g, ""))}
          className="w-32"
          maxLength={6}
          aria-label="New PIN"
        />
        <Input
          type="password"
          inputMode="numeric"
          autoComplete="new-password"
          placeholder="Again"
          value={again}
          onChange={(e) => setAgain(e.target.value.replace(/\D/g, ""))}
          className="w-32"
          maxLength={6}
          aria-label="PIN again"
        />
        <Button size="sm" disabled={pending || pin.length < 4 || pin !== again}>
          {hasPin ? "Change PIN" : "Set PIN"}
        </Button>
        {pin && again && pin !== again && (
          <span className="text-xs text-red-700">
            The PINs don&apos;t match.
          </span>
        )}
        {saved && <span className="text-xs text-emerald-700">Saved.</span>}
        {error && <span className="text-xs text-red-700">{error}</span>}
      </form>
    </Card>
  );
}

/** The barber's own say on whether an early clock-in opens their book early. */
export function OpensEarlyForm({
  on,
  shops,
}: {
  on: boolean;
  shops: string[];
}) {
  const { pending, error, run } = useAction();
  const [value, setValue] = useState(on);
  return (
    <Card>
      <CardHeader
        title="Clocking in early"
        subtitle={
          shops.length
            ? `At ${shops.join(" and ")}, clocking in before your scheduled start can open that time for online booking. Only if you say so here.`
            : "None of your shops opens time for an early clock-in right now; this applies if one turns it on."
        }
      />
      <label className="flex items-center gap-2 p-4 pt-0 text-sm">
        <input
          type="checkbox"
          checked={value}
          disabled={pending}
          onChange={(e) => {
            const next = e.target.checked;
            setValue(next);
            run(() => setOpensEarlyAction(next));
          }}
        />
        Open my book from when I clock in, if that&apos;s before my scheduled
        start
        {error && <span className="text-xs text-red-700">{error}</span>}
      </label>
    </Card>
  );
}

/** Makes this browser a shop's front-desk clock. */
export function RegisterDevice({
  shops,
}: {
  shops: { id: string; name: string }[];
}) {
  const { pending, error, run } = useAction();
  const [shopId, setShopId] = useState(shops[0]?.id ?? "");
  const [label, setLabel] = useState("Front desk");
  return (
    <Card>
      <CardHeader
        title="Use this device as a front-desk clock"
        subtitle="Staff then punch here with their own PIN. Register it once, on the device itself; it stays registered in this browser until revoked in Time clock setup."
      />
      <form
        method="get"
        className="flex flex-wrap items-end gap-3 p-4 pt-0"
        onSubmit={(e) => {
          e.preventDefault();
          run(() => registerDeviceAction({ shopId, label }));
        }}
      >
        {shops.length > 1 && (
          <Select
            value={shopId}
            onChange={(e) => setShopId(e.target.value)}
            aria-label="Shop"
            className="w-48"
          >
            {shops.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        )}
        <Input
          value={label}
          onChange={(e) => setLabel(e.target.value)}
          maxLength={60}
          aria-label="Device name"
          className="w-48"
        />
        <Button size="sm" disabled={pending || !shopId || !label.trim()}>
          Register this device
        </Button>
        {error && <span className="text-xs text-red-700">{error}</span>}
      </form>
    </Card>
  );
}

/** The shared front-desk clock: tap your name, type your PIN, punch. It forgets you after each punch. */
export function Kiosk({
  shop,
  people,
  photo,
  breakReasons,
}: {
  shop: string;
  people: { id: string; label: string; hasPin: boolean }[];
  photo: "off" | "optional" | "required";
  breakReasons: BreakReason[];
}) {
  const [who, setWho] = useState<{ id: string; label: string } | null>(null);
  const [pin, setPin] = useState("");
  const [breakReasonId, setBreakReasonId] = useState(breakReasons[0]?.id ?? "");
  const [planned, setPlanned] = useState("");
  const [status, setStatus] = useState<{
    state: string;
    next: PunchType[];
    shop: string | null;
    since: string | null;
  } | null>(null);
  const [shot, setShot] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<Done | null>(null);
  const [welcome, setWelcome] = useState<Welcome | null>(null);
  const [pending, start] = useTransition();
  const sent = useRef("");

  const reset = () => {
    setWho(null);
    setPin("");
    setStatus(null);
    setShot(null);
    setBreakReasonId(breakReasons[0]?.id ?? "");
    setPlanned("");
    sent.current = "";
  };
  const enter = (confirmTimeOff = false) =>
    start(async () => {
      setError(null);
      const r = await kioskEnterAction({ staffId: who!.id, pin, photo: shot, confirmTimeOff, nonce: freshNonce() });
      if (!r.ok) {
        sent.current = "";
        setPin("");
        return setError(r.error);
      }
      if (r.data.kind === "status") return setStatus(r.data);
      if (r.data.kind === "confirm") {
        if (window.confirm(r.data.message)) enter(true);
        else {
          sent.current = "";
          setPin("");
        }
        return;
      }
      setDone({ ...r.data, notes: [`${who!.label}`, ...r.data.notes] });
      setWelcome(r.data.welcome ?? null);
      reset();
    });
  useEffect(() => {
    if (!who || status || pin.length < 4 || sent.current === pin) return;
    const wait = pin.length >= 6 ? 0 : 400;
    const t = setTimeout(() => {
      sent.current = pin;
      enter(false);
    }, wait);
    return () => clearTimeout(t);
  }, [pin, who, status]);
  const go = (type: PunchType, confirmTimeOff = false) =>
    start(async () => {
      setError(null);
      const r = await kioskPunchAction({
        staffId: who!.id,
        pin,
        type,
        photo: shot,
        confirmTimeOff,
        ...planOf(type, breakReasonId, planned),
        nonce: freshNonce(),
      });
      if (!r.ok) return setError(r.error);
      if (r.data.kind === "confirm") {
        if (window.confirm(r.data.message)) go(type, true);
        return;
      }
      setDone({ ...r.data, notes: [`${who!.label}`, ...r.data.notes] });
      setWelcome(r.data.welcome ?? null);
      reset();
    });

  return (
    <div className="space-y-4">
      {welcome && (
        <CelebrationModal
          title={`Congratulations, ${welcome.firstName}!`}
          lines={welcome.items.map((i) => i.text)}
          autoCloseMs={KIOSK_WELCOME_MS}
          onClose={() => setWelcome(null)}
        />
      )}
      {done && <Result r={done} />}
      {error && <Notice tone="red">{error}</Notice>}
      {!who ? (
        <Card className="p-4">
          <div className="mb-3 text-sm text-zinc-500">
            Tap your name at {shop}.
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {people.map((p) => (
              <Button
                key={p.id}
                variant="secondary"
                className="h-14"
                onClick={() => {
                  setDone(null);
                  setError(null);
                  setWho(p);
                }}
                disabled={!p.hasPin}
                title={
                  p.hasPin
                    ? undefined
                    : "No PIN yet: set one on your Time clock page"
                }
              >
                {p.label}
                {!p.hasPin && (
                  <span className="ml-1 text-xs text-zinc-400">(no PIN)</span>
                )}
              </Button>
            ))}
          </div>
        </Card>
      ) : !status ? (
        <Card className="space-y-3 p-4">
          <div className="text-lg font-semibold">
            {who.label}, type your PIN
          </div>
          <div className="text-3xl tracking-[0.5em]" aria-label="PIN entered">
            {"•".repeat(pin.length) || "\u00a0"}
          </div>
          <div className="grid max-w-xs grid-cols-3 gap-2">
            {["1", "2", "3", "4", "5", "6", "7", "8", "9", "⌫", "0"].map(
              (k) => (
                <Button
                  key={k}
                  variant="secondary"
                  className="h-14 text-lg"
                  disabled={pending}
                  onClick={() => {
                    const next = k === "⌫" ? pin.slice(0, -1) : pin.length < 6 ? pin + k : pin;
                    if (next !== pin) {
                      sent.current = "";
                      setPin(next);
                    }
                  }}
                >
                  {k}
                </Button>
              ),
            )}
          </div>
          <p className="text-sm text-zinc-500">The PIN is checked when you finish it. No extra OK.</p>
          <button
            type="button"
            className="text-sm text-zinc-500 underline"
            onClick={reset}
          >
            Not you?
          </button>
        </Card>
      ) : (
        <Card className="space-y-3 p-4">
          <div className="text-lg font-semibold">
            {who.label}:{" "}
            {status.state === "off"
              ? "clocked out"
              : status.state === "working"
                ? `You're already clocked in since ${time(status.since!)}.`
                : "You're on a break."}
          </div>
          <PhotoInput mode={photo} value={shot} onChange={setShot} />
          {status.next.includes("break_start") && breakReasons.length > 0 && (
            <BreakPlan
              reasons={breakReasons}
              reasonId={breakReasonId}
              minutes={planned}
              onChange={(v) => {
                if (v.reasonId !== undefined) setBreakReasonId(v.reasonId);
                if (v.minutes !== undefined) setPlanned(v.minutes);
              }}
            />
          )}
          <div className="grid grid-cols-2 gap-3">
            {status.next.map((t) => (
              <Button
                key={t}
                variant={BUTTON_TONE[t]}
                className="h-16 text-lg"
                disabled={pending}
                onClick={() => go(t)}
              >
                {PUNCH_LABEL[t]}
              </Button>
            ))}
          </div>
          <button
            type="button"
            className="text-sm text-zinc-500 underline"
            onClick={reset}
          >
            Cancel
          </button>
        </Card>
      )}
    </div>
  );
}

/** The front-desk clock's QR code. Staff scan it with their phone's camera to punch on their own phone; each code works once. */
export function ClockQr() {
  const [qr, setQr] = useState<{ svg: string; expiresAt: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    let live = true;
    const load = async () => {
      const r = await kioskQrAction();
      if (!live) return;
      if (r.ok) {
        setQr(r.data);
        setError(null);
      } else setError(r.error);
      const wait = r.ok ? Math.max(1_000, new Date(r.data.expiresAt).getTime() - Date.now() + 250) : 15_000;
      timer = setTimeout(load, wait);
    };
    load();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, []);
  return (
    <Card>
      <CardHeader title="Punch on your phone" subtitle="Scan with your phone's camera. Each code works once and changes every 15 seconds." />
      <div className="flex justify-center p-4">
        {qr ? <div className="h-48 w-48" data-testid="clock-qr" dangerouslySetInnerHTML={{ __html: qr.svg }} /> : <div className="h-48 w-48 animate-pulse rounded bg-zinc-100" />}
      </div>
      {error && <p className="px-4 pb-4 text-xs text-red-600">{error}</p>}
    </Card>
  );
}

export type TeamRow = {
  staffId: string;
  label: string;
  shopId: string;
  shop: string;
  status: "in" | "break" | "out" | "not_in" | null;
  since: string | null;
  elsewhere: boolean;
};

const TEAM_STATUS: Record<NonNullable<TeamRow["status"]>, string> = { in: "Clocked in", break: "On break", out: "Clocked out", not_in: "Not clocked in" };
const teamNext = (status: TeamRow["status"]): PunchType[] => (status === "in" ? ["break_start", "out"] : status === "break" ? ["break_end", "out"] : ["in"]);

/** Who is clocked in at the shops this person can see, and a punch that takes that person's PIN. */
export function TeamClock({ rows, canPunch }: { rows: TeamRow[]; canPunch: boolean }) {
  const [pin, setPin] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [live, setLive] = useState<Record<string, TeamRow["status"]>>({});
  const [pending, start] = useTransition();
  const punch = (row: TeamRow, type: PunchType) =>
    start(async () => {
      setError(null);
      const staffPin = pin[row.staffId] ?? "";
      const r = await columnPunchAction({ staffId: row.staffId, shopId: row.shopId, type, staffPin, desk: deskPin() });
      if (!r.ok) return setError(`${row.label}: ${r.error}`);
      setPin((p) => ({ ...p, [row.staffId]: "" }));
      setLive((s) => ({ ...s, [row.staffId]: r.data.state === "working" ? "in" : r.data.state === "on_break" ? "break" : "out" }));
    });
  return (
    <Card data-testid="team-clock">
      <CardHeader title="Team" subtitle="Who is clocked in. Clocking someone in takes their PIN, so the punch is theirs." />
      {rows.length === 0 ? (
        <p className="px-4 py-6 text-sm text-zinc-500">No one is on the team at these shops yet.</p>
      ) : (
        <ul className="divide-y divide-zinc-100">
          {rows.map((row) => {
            const status = live[row.staffId] ?? row.status;
            const entered = pin[row.staffId] ?? "";
            return (
              <li key={`${row.shopId}:${row.staffId}`} className="flex flex-wrap items-center gap-3 px-4 py-3 text-sm">
                <div className="min-w-36 flex-1">
                  <div className="font-medium">{row.label}</div>
                  <div className="text-xs text-zinc-500">{row.shop}</div>
                </div>
                <Badge tone={status === "in" ? "green" : status === "break" ? "amber" : "gray"}>{row.elsewhere ? "Clocked in at another shop" : status ? TEAM_STATUS[status] : "Not clocked in"}</Badge>
                {canPunch && !row.elsewhere && (
                  <div className="flex flex-wrap items-center gap-2">
                    <Input type="password" inputMode="numeric" autoComplete="off" maxLength={6} placeholder="Their PIN" aria-label={`${row.label}'s PIN`} value={entered} onChange={(e) => setPin((p) => ({ ...p, [row.staffId]: e.target.value.replace(/\D/g, "") }))} className="w-24" />
                    {teamNext(status).map((t) => (
                      <Button key={t} size="sm" variant={BUTTON_TONE[t] === "primary" ? "primary" : "secondary"} disabled={pending || entered.length < 4} onClick={() => punch(row, t)}>
                        {PUNCH_LABEL[t]}
                      </Button>
                    ))}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && <p className="px-4 pb-3 text-xs text-red-600">{error}</p>}
    </Card>
  );
}
