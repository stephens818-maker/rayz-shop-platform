import { flags } from "@/lib/flags";
import { formatCents } from "@/lib/money";
import { checkoutCoverage } from "@/server/memberships";
import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { CelebrationBanner } from "@/components/celebration";
import { feeDisclosure } from "@/domain/checkout";
import { taxDisplayOf } from "@/domain/receipt-tax";
import { taxRatesConfirmed } from "@/domain/tax-confirmed";
import { can, guardPage, limitsAt } from "@/server/auth/staff";
import { approvers, discountApprovers, needsManager } from "@/server/manager-approval";
import { shownBadges } from "@/server/badges";
import { noteBriefs, noteViewer } from "@/server/client-notes";
import { entryFields } from "@/server/client-entry";
import { clientPolicy } from "@/server/client-privacy";
import { writableKinds } from "@/domain/client-notes";
import { inTenant } from "@/server/tenant";
import { shopBarbers, shopCatalog } from "@/server/catalog";
import { loadCheckoutContext } from "@/server/checkout";
import { shopDay } from "@/server/milestones/day";
import { ticketCoupons } from "@/server/coupons";
import { lookups } from "@/server/lookups";
import { getLoyaltyConfig, loyaltyBalance } from "@/server/loyalty";
import { ratingSummaries } from "@/server/ratings";
import { timesFor } from "@/server/service-times";
import {
  TEST_CARDS,
  paymentsMode,
  terminal,
} from "@/server/payments/processor";
import { connectMode, settlementAccount } from "@/server/payments/connect";
import { cardsReady } from "@/domain/connect";
import { and, asc, eq, isNotNull } from "drizzle-orm";
import { db } from "@/db";
import { terminalReaders } from "@/db/schema";
import {
  activeHandoffFor,
  resumeDraft,
  shopHandoffConfig,
} from "@/server/handoff";
import { ticketPeople } from "@/server/family-ticket";
import { promptsForTicket } from "@/server/checkout-prompts";
import { Pos } from "./pos";

export const metadata: Metadata = { title: "Checkout" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function CheckoutPage({
  params,
  searchParams,
}: {
  params: Promise<{ saleId: string }>;
  searchParams: Promise<{ resume?: string }>;
}) {
  const { saleId } = await params;
  const { resume: resumeId } = await searchParams;
  const ctx = await guardPage("/admin/checkout/[saleId]");
  const [allowed, loaded, policy] = await Promise.all([
    inTenant(ctx, "sale", saleId),
    loadCheckoutContext(saleId).then((c) => c, () => null),
    clientPolicy(ctx),
  ]);
  if (!allowed || !loaded) notFound();
  const c = loaded;
  if (c.sale.staffId !== ctx.staff.id && !can(ctx, "checkout.any"))
    redirect("/admin/calendar");
  if (c.sale.status !== "open") redirect(`/admin/sales/${saleId}`);
  const [
    catalog,
    barbers,
    loyalty,
    loyaltyCfg,
    ratings,
    times,
    lists,
    account,
    readers,
    handoff,
    withClient,
    resume,
    badges,
    day,
  ] = await Promise.all([
    shopCatalog(c.shop.id),
    shopBarbers(c.shop.id),
    c.customer ? loyaltyBalance(c.customer.id) : null,
    getLoyaltyConfig(),
    ratingSummaries([c.customer?.id]),
    timesFor(c.appointment ? [c.appointment.id] : []),
    lookups(c.shop.id),
    settlementAccount(c.shop),
    db
      .select({ id: terminalReaders.id, label: terminalReaders.label })
      .from(terminalReaders)
      .where(
        and(
          eq(terminalReaders.shopId, c.shop.id),
          eq(terminalReaders.active, true),
          isNotNull(terminalReaders.stripeReaderId),
        ),
      )
      .orderBy(asc(terminalReaders.createdAt)),
    shopHandoffConfig(c.shop.id),
    activeHandoffFor(saleId),
    resumeId && UUID.test(resumeId) ? resumeDraft(saleId, resumeId) : null,
    shownBadges(policy, [c.customer?.id]),
    shopDay([c.shop.id]),
  ]);
  const voidPin = needsManager(ctx, "sales.void");
  const notesViewer = noteViewer(ctx, policy);
  const [voidList, discountList, people, prompts, briefs, coupons] = await Promise.all([
    voidPin ? approvers(c.shop.id, "sales.void", ctx.staff.id) : [],
    discountApprovers(c.shop.id),
    ticketPeople(c.sale).then((rows) => rows.map((p) => (p.first ? { ...p, name: policy.name(p.first, p.last) } : p))),
    promptsForTicket(saleId, { roleId: ctx.staff.roleId, actor: ctx.actor }),
    noteBriefs(notesViewer, [c.customer?.id ?? null]),
    ticketCoupons(c.sale),
  ]);
  const others = [
    ...new Set(
      people
        .map((p) => p.customerId)
        .filter((x): x is string => !!x && x !== c.customer?.id),
    ),
  ];
  const [memberCoverage, otherBalances] = await Promise.all([
    checkoutCoverage(
      [c.sale.customerId, ...people.map((p) => p.customerId)].filter((x): x is string => !!x),
      c.shop.id,
    ),
    loyalty?.enabled && c.config.loyalty.on ? Promise.all(others.map(async (id) => ({ id, b: await loyaltyBalance(id) }))) : [],
  ]);
  // Rewards of anyone else on a combined ticket can pay for it too (a household shares one balance).
  const owners = new Set([loyalty?.ownerId].filter(Boolean));
  const otherRewards = otherBalances.flatMap(({ id, b }) => {
    if (!b.enabled || owners.has(b.ownerId)) return [];
    owners.add(b.ownerId);
    const who =
      people.find((p) => p.customerId === id)?.name.split(" ")[0] ?? "Guest";
    return b.rewards.map((r) => ({ ...r, owner: who }));
  });
  const payers = [
    ...(c.customer
      ? [
          {
            customerId: c.customer.id,
            name: policy.name(c.customer.firstName, c.customer.lastName),
          },
        ]
      : []),
    ...people.flatMap((p) =>
      p.customerId && p.customerId !== c.customer?.id
        ? [{ customerId: p.customerId, name: p.name }]
        : [],
    ),
  ].filter(
    (p, i, a) => a.findIndex((x) => x.customerId === p.customerId) === i,
  );
  const ownerAccount = c.shop.paymentsMode === "entity";
  const cards = cardsReady(c.shop.paymentsMode, account, connectMode() === "stripe");
  const noCards = cards
    ? null
    : c.shop.paymentsMode === "cash_only"
      ? `${c.shop.name} takes cash and gift cards only for now.`
      : `${c.shop.name} can't take cards until its ${ownerAccount ? "owner's " : ""}Stripe account is set up and approved. Take cash or a gift card for now, and finish Payments in Location setup.`;
  return (
    <>
      <CelebrationBanner items={day.pos} className="mx-auto mb-4 max-w-6xl" />
      <Pos
        reasons={{
          discount: lists.discountReasons,
          priceChange: lists.priceChangeReasons,
        }}
        sale={{
          id: c.sale.id,
          number: c.sale.number,
          staffId: c.sale.staffId,
          hasAppointment: !!c.appointment,
        }}
        timer={
          c.appointment
            ? {
                appointmentId: c.appointment.id,
                status: c.appointment.status,
                times: times.get(c.appointment.id) ?? null,
              }
            : null
        }
        shop={{
          id: c.shop.id,
          name: c.shop.name,
          taxVerified: taxRatesConfirmed(c.shop),
          state: c.shop.state,
          city: c.shop.city,
          taxDisplay: taxDisplayOf(c.shop.receipt),
        }}
        config={{
          ...c.config,
          cardFeeTaxable: c.feePolicy.policy.cardFeeTaxable,
          walletFee: flags.walletFee(),
          tipPresets:
            handoff.tips.type === "percent"
              ? handoff.tips.values
              : c.config.tipPresets,
        }}
        feeNotice={feeDisclosure(c.config.cardFee)}
        bookingTipCents={c.appointment?.bookingTipCents ?? 0}
        initialLines={c.items.map((i) => {
          const menu =
            i.kind === "product"
              ? c.retail.find((p) => p.productId === i.refId)?.priceCents
              : catalog.find((s) => s.id === i.refId)?.priceCents;
          const family =
            !!i.appointmentId && i.appointmentId !== c.sale.appointmentId;
          const custom = i.kind === "service" && !i.refId;
          const override =
            !custom && menu != null && i.unitPriceCents !== menu
              ? { unitPriceCents: i.unitPriceCents, reason: i.overrideReason ?? "" }
              : null;
          return {
            kind: i.kind,
            refId: i.refId,
            name: i.name,
            unitPriceCents: custom ? i.unitPriceCents : (menu ?? i.unitPriceCents),
            qty: i.qty,
            staffId:
              i.staffId && (family || i.staffId !== c.sale.staffId)
                ? i.staffId
                : null,
            appointmentId: i.appointmentId,
            ...(custom ? { custom: true } : {}),
            ...(override ? { override } : {}),
          };
        })}
        handoff={{
          signature: handoff.shop.signature,
          unlock: handoff.shop.unlock,
        }}
        withClient={
          withClient
            ? {
                by: withClient.by,
                startedAt: withClient.startedAt.toISOString(),
                via: withClient.via,
              }
            : null
        }
        coupons={coupons}
        groupDeposit={c.groupDeposit}
        prompts={prompts}
        people={people.map((p) => ({
          appointmentId: p.appointmentId,
          customerId: p.customerId,
          name: p.name,
          isChild: p.isChild,
          staffId: p.staffId,
          staffName: p.staffName,
          readyAt: p.readyAt?.toISOString() ?? null,
        }))}
        payers={payers}
        canCombine={can(ctx, "checkout.any")}
        family={{
          members: c.family.members.map((m) => ({
            ...m,
            startsAt: m.startsAt.toISOString(),
            readyAt: m.readyAt?.toISOString() ?? null,
          })),
          candidates: c.family.candidates.map((m) => ({
            ...m,
            startsAt: m.startsAt.toISOString(),
            readyAt: m.readyAt?.toISOString() ?? null,
          })),
        }}
        resume={
          resume && !withClient
            ? {
                ...resume,
                lines: resume.lines.map((l) => ({
                  kind: l.kind,
                  refId: l.refId ?? null,
                  name: l.name ?? "",
                  unitPriceCents: l.unitPriceCents ?? 0,
                  qty: l.qty,
                  override: l.priceOverride ?? null,
                  staffId: l.staffId ?? null,
                  appointmentId: l.appointmentId ?? null,
                  custom: l.custom ?? false,
                })),
              }
            : null
        }
        customer={
          c.customer
            ? {
                id: c.customer.id,
                name: policy.name(c.customer.firstName, c.customer.lastName),
                phone: policy.show("phone", c.customer.phone),
                rating: policy.stars(ratings.get(c.customer.id)),
                badges: badges.get(c.customer.id) ?? [],
                clientNotes: briefs.get(c.customer.id) ?? null,
                cutNote: writableKinds(notesViewer).includes("visit")
                  ? {
                      appointmentId:
                        c.appointment?.customerId === c.customer.id
                          ? c.appointment.id
                          : null,
                    }
                  : null,
              }
            : null
        }
        barber={
          c.barber ? { id: c.barber.id, label: c.barber.displayLabel } : null
        }
        barbers={barbers.map((b) => ({ id: b.id, label: b.displayName }))}
        services={catalog.map((s) => ({
          id: s.id,
          name: s.name,
          kind: s.kind,
          priceCents: s.priceCents,
        }))}
        retail={c.retail}
        negativeStock={c.negativeStock}
        memberships={memberCoverage}
        loyalty={
          loyalty && loyalty.enabled && c.config.loyalty.on
            ? {
                rewards: [...loyalty.rewards, ...otherRewards],
                type: loyaltyCfg.type,
                progressCents: loyalty.progressCents,
                thresholdCents: loyalty.thresholdCents,
                visitsGoal: loyaltyCfg.visitsGoal,
                minVisitCents: loyaltyCfg.minVisitCents,
                redeemableOn: loyaltyCfg.redeemableOn,
              }
            : null
        }
        payments={{
          mode: paymentsMode(),
          publishableKey:
            process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY || null,
          terminalLabel: terminal.readerLabel,
          testCards: Object.entries(TEST_CARDS).map(([id, c]) => ({
            id,
            label: c.label,
            funding: c.funding,
          })),
          cards,
          noCards,
          readers,
        }}
        taxCategories={Object.fromEntries([
          ...catalog.map((s) => [s.id, s.taxCategory] as const),
          ...c.retail.map((p) => [p.productId, p.taxCategory] as const),
        ])}
        perms={{
          discount: can(ctx, "pos.discount") && ctx.maxDiscountPct > 0 && limitsAt(ctx, c.shop.id).discountCents !== 0,
          maxDiscountPct: ctx.maxDiscountPct,
          maxDiscountCents: limitsAt(ctx, c.shop.id).discountCents,
          maxWaiverCents: limitsAt(ctx, c.shop.id).waiverCents,
          priceOverride: can(ctx, "pos.price_override"),
          customCharge: can(ctx, "pos.custom_charge"),
          waiveCardFee: can(ctx, "pos.waive_card_fee"),
          reassign: can(ctx, "checkout.any"),
        }}
        voidTicket={{ needsPin: voidPin, approvers: voidList.map((a) => ({ id: a.id, label: a.limitCents === null ? a.label : `${a.label} (up to ${formatCents(a.limitCents)})` })) }}
        discountApprovers={discountList}
        entry={entryFields(policy)}
      />
    </>
  );
}
