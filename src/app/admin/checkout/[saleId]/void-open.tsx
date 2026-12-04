"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { useAction } from "@/components/use-action";
import { Button, Input } from "@/components/ui";
import { voidAction } from "../../sales/actions";
import { ManagerPin, approvalReady, type ApprovalValue } from "../../sales/[id]/manager-pin";

/** An open ticket with no payment. Paid tickets use Void on the sale page. */
export function VoidOpenTicket({
  saleId,
  needsPin = false,
  approvers = [],
}: {
  saleId: string;
  /** A shop login, or anyone without void, approves with a manager's PIN. The desk PIN only says who is at the register. */
  needsPin?: boolean;
  approvers?: { id: string; label: string }[];
}) {
  const router = useRouter();
  const { pending, error, run } = useAction();
  const [reason, setReason] = useState("");
  const [open, setOpen] = useState(false);
  const [approval, setApproval] = useState<ApprovalValue>({ staffId: "", pin: "" });
  const pinOk = approvalReady(needsPin, approval);
  if (!open) {
    return (
      <Button size="sm" variant="secondary" onClick={() => setOpen(true)}>
        Void ticket
      </Button>
    );
  }
  return (
    <div className="flex w-full max-w-md flex-col gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Input value={reason} onChange={(e) => setReason(e.target.value)} placeholder="Why void this open ticket?" aria-label="Void reason" className="w-56" />
        <Button
          size="sm"
          variant="danger"
          disabled={pending || !reason.trim() || !pinOk}
          onClick={() => run(() => voidAction(saleId, reason.trim(), needsPin ? approval : null), () => router.push(`/admin/sales/${saleId}`), "Ticket voided", { refresh: false })}
        >
          Void ticket
        </Button>
      </div>
      {needsPin && <ManagerPin approvers={approvers} value={approval} onChange={setApproval} what="voiding this ticket" />}
      {error && <span className="text-xs text-red-600">{error}</span>}
    </div>
  );
}
