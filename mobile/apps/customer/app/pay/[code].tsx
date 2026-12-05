import { formatCents } from "@rayz/api";
import { useQuery } from "@tanstack/react-query";
import { useLocalSearchParams, useRouter } from "expo-router";
import { useMemo, useRef, useState } from "react";
import { View } from "react-native";
import { Banner, Body, Button, Card, Chip, Display, Loading, Money, ScrollScreen, useI18n } from "@rayz/ui";
import { cardQuoteLabel, confirmAllowed, settleRecordedPayment } from "../../src/flow-controller";
import { ApiError, api } from "../../src/net";
import { rowsFromServerQuote } from "../../src/pay-model";
import { PayConfirm, type PayDevice } from "../../src/pay-flow";
import { AddCard } from "../../src/secure-card";
import { useSession } from "../../src/session";

interface Method { id: string; brand: string; last4: string; funding: string; wallet: boolean }
interface Ticket { id: string; status: "open" | "paid" | "withdrawn"; servicesCents: number; productCents: number; salesTaxCents: number }
interface Quote {
  feeCents: number;
  feeLabel: string | null;
  salesTaxCents: number;
  tipCents: number;
  totalCents: number;
  funding: string;
  wallet: boolean;
  disclosures: string[];
}
interface Paid { totalCents: number; tender: string; feeCents: number }

const TIPS = [0, 300, 500, 800];

export default function Pay() {
  const { code } = useLocalSearchParams<{ code: string }>();
  const { t } = useI18n();
  const router = useRouter();
  const { session } = useSession();
  const [method, setMethod] = useState<Method | null>(null);
  const [tip, setTip] = useState(500);
  const [shownTotal, setShownTotal] = useState<number | null>(null);
  const [paid, setPaid] = useState<Paid | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const payBind = useRef<PayDevice>({ handleNextAction: async () => false });

  const ticket = useQuery({
    queryKey: ["ticket", code, session?.token],
    enabled: Boolean(session && code),
    queryFn: () => api<{ ticket: Ticket }>(`/api/v1/me/tickets/${code}`, session?.token),
  });
  const cards = useQuery({
    queryKey: ["cards", session?.token],
    enabled: Boolean(session),
    queryFn: () => api<{ paymentMethods: Method[] }>("/api/v1/me/payment-methods", session?.token),
  });
  const cardIds = cards.data?.paymentMethods.map((card) => card.id).join(",") ?? "";
  const quotes = useQuery({
    queryKey: ["ticket-quotes", code, tip, cardIds, session?.token],
    enabled: Boolean(session && code && cardIds && ticket.data?.ticket.status === "open"),
    queryFn: async () => {
      const methods = cards.data?.paymentMethods ?? [];
      return Promise.all(methods.map(async (card) => {
        const body = await api<{ quote: Quote & { card: { funding: string; wallet: string | null } } }>(`/api/v1/me/tickets/${code}/quote`, session?.token, {
          method: "POST",
          body: JSON.stringify({ tipChoice: "custom", tipCents: tip, paymentMethodId: card.id }),
        });
        const quote: Quote = {
          feeCents: body.quote.feeCents,
          feeLabel: body.quote.feeLabel,
          salesTaxCents: body.quote.salesTaxCents,
          tipCents: body.quote.tipCents,
          totalCents: body.quote.totalCents,
          funding: body.quote.card.funding,
          wallet: Boolean(body.quote.card.wallet),
          disclosures: body.quote.disclosures,
        };
        return { id: card.id, quote };
      }));
    },
  });
  const chosen = method;
  const quotesReady = Boolean(quotes.data) && !quotes.isFetching && !quotes.isLoading;
  const selected = quotesReady ? quotes.data?.find((row) => row.id === chosen?.id)?.quote ?? null : null;
  const visit = ticket.data?.ticket;
  const lines = visit && selected ? rowsFromServerQuote({
    serviceCents: visit.servicesCents,
    productCents: visit.productCents,
    salesTaxCents: selected.salesTaxCents,
    tipCents: selected.tipCents,
    feeCents: selected.feeCents,
    feeLabel: selected.feeLabel,
    totalCents: shownTotal ?? selected.totalCents,
  }) : [];
  const displayedTotalCents = selected ? (shownTotal ?? selected.totalCents) : null;
  const gate = confirmAllowed({
    selectedPaymentMethodId: chosen?.id ?? null,
    previewPaymentMethodId: selected ? chosen?.id ?? null : null,
    previewTotalCents: selected?.totalCents ?? null,
    displayedTotalCents: selected ? selected.totalCents : null,
  });
  const buttonQuote = gate.confirm && selected ? {
    feeCents: selected.feeCents,
    totalCents: displayedTotalCents ?? selected.totalCents,
    funding: selected.funding,
    wallet: selected.wallet,
    feeLabel: selected.feeLabel,
  } : null;
  const idem = useMemo(() => `ticket-${code}-${tip}`, [code, tip]);

  const pay = () => {
    if (!session || !selected || !chosen || !code) return;
    setBusy(true);
    setError("");
    const post = async (body: Record<string, unknown>) => {
      try {
        const result = await api<{ status: "paid" | "requires_action"; receipt?: Paid; paymentIntentId?: string; clientSecret?: string }>(
          `/api/v1/me/tickets/${code}/pay`,
          session.token,
          { method: "POST", headers: { "Idempotency-Key": idem }, body: JSON.stringify(body) },
        );
        if (result.status === "requires_action" && result.paymentIntentId && result.clientSecret) {
          return { ok: true as const, status: "requires_action" as const, paymentIntentId: result.paymentIntentId, clientSecret: result.clientSecret };
        }
        return { ok: true as const, status: "paid" as const, receipt: result.receipt ?? { totalCents: selected.totalCents, tender: "", feeCents: selected.feeCents } };
      } catch (err) {
        if (err instanceof ApiError) return { ok: false as const, httpStatus: err.status, message: err.message, details: err.details };
        throw err;
      }
    };
    void settleRecordedPayment({
      shownTotalCents: displayedTotalCents ?? selected.totalCents,
      onAmount: (total) => setShownTotal(total),
      pay: (expectedTotalCents) => post({ tipChoice: "custom", tipCents: tip, paymentMethodId: chosen.id, expectedTotalCents }),
      finish: (paymentIntentId) => post({ tipChoice: "custom", paymentIntentId }),
      handleNextAction: (secret) => payBind.current.handleNextAction(secret),
    })
      .then((result) => {
        if (result.kind === "paid") {
          setPaid(result.receipt);
          return;
        }
        if (result.kind === "pending") {
          setError(t("paymentPending"));
          return;
        }
        if (result.kind === "auth") {
          setError(t("cardNeedsAuth"));
          return;
        }
        if (result.kind === "nothing") {
          setError(t("nothingCharged"));
          return;
        }
        setError(result.message);
      })
      .catch((err: unknown) => setError(err instanceof Error ? err.message : t("retry")))
      .finally(() => setBusy(false));
  };

  if (!session) {
    return (
      <ScrollScreen>
        <Display>{t("pay")}</Display>
        <Button label={t("signIn")} onPress={() => router.push("/sign-in")} />
      </ScrollScreen>
    );
  }

  return (
    <ScrollScreen>
      <Button label={t("back")} kind="ghost" onPress={() => router.back()} />
      <Display>{paid ? t("paidTitle") : t("pay")}</Display>
      {ticket.isLoading ? <Loading label={t("loading")} /> : null}
      {paid ? (
        <Card>
          <Money cents={paid.totalCents} large />
          <Body muted>{paid.tender || `${chosen?.brand ?? ""} ••${chosen?.last4 ?? ""}`}</Body>
          <Button label={t("done")} onPress={() => router.replace("/(app)/home")} />
        </Card>
      ) : (
        <>
          <AddCard token={session.token} onAdded={(card) => { setMethod(card); setShownTotal(null); void cards.refetch(); }} />
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {cards.data?.paymentMethods.map((card) => {
              const quote = quotes.data?.find((row) => row.id === card.id);
              const label = quotesReady && quote ? cardQuoteLabel(card, quote.quote.totalCents) : `${card.brand} ••${card.last4}`;
              return <Chip key={card.id} label={label} selected={chosen?.id === card.id} onPress={() => { setMethod(card); setShownTotal(null); }} />;
            })}
          </View>
          <Body>{t("tip")}</Body>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
            {TIPS.map((cents) => (
              <Chip key={cents} label={formatCents(cents)} selected={tip === cents} onPress={() => { setTip(cents); setShownTotal(null); }} />
            ))}
          </View>
          {!chosen ? <Body>{t("cardSurchargeNote")}</Body> : null}
          {quotes.isLoading || quotes.isFetching ? <Loading label={t("loading")} /> : null}
          {visit && visit.status !== "open" ? <Banner>{t("notLive")}</Banner> : null}
          {selected && lines.length ? (
            <Card>
              {lines.map((line) => (
                <View key={line.label} style={{ flexDirection: "row", justifyContent: "space-between", minHeight: 32 }}>
                  <Body>{line.label}</Body>
                  <Body>{formatCents(line.cents)}</Body>
                </View>
              ))}
              {selected.disclosures[0] ? <Banner>{selected.disclosures[0]}</Banner> : <Body muted>{t("noFee")}</Body>}
            </Card>
          ) : null}
          {error ? <Banner tone="bad">{error}</Banner> : null}
          {chosen ? (
            <PayConfirm
              bindRef={payBind}
              preview={buttonQuote}
              disabled={busy || !gate.confirm || !buttonQuote || visit?.status !== "open"}
              onPress={pay}
              onNothingCharged={() => setError(t("nothingCharged"))}
              onReprice={() => { setShownTotal(null); void quotes.refetch(); }}
              selectedPaymentMethodId={chosen.id}
              pricedPaymentMethodId={selected ? chosen.id : null}
              previewTotalCents={selected?.totalCents ?? null}
              displayedTotalCents={selected?.totalCents ?? null}
              cardLabel={selected ? cardQuoteLabel(chosen, selected.totalCents) : `${chosen.brand} ••${chosen.last4}`}
            />
          ) : null}
        </>
      )}
    </ScrollScreen>
  );
}
