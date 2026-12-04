-- Close three leftover test visits. Nothing with a payment is touched, and no payment
-- amount is rewritten. An open ticket with no payments is voided the same way the desk
-- voids one: the sale is voided, a void row is written, and the visit is cancelled.
-- NRGY5PC3KJ and FUTNO0TIP are the two visit codes. Sale number 14866 is the open seed ticket.
DO $$
DECLARE
  r record;
  amt int;
BEGIN
  FOR r IN
    SELECT a.id AS appt_id, s.id AS sale_id, s.status AS sale_status, s.shop_id, s.total_cents
    FROM appointments a
    LEFT JOIN sales s ON s.appointment_id = a.id AND s.status <> 'voided'
    WHERE a.code IN ('NRGY5PC3KJ', 'FUTNO0TIP')
      AND a.status NOT IN ('cancelled', 'no_show')
  LOOP
    IF r.sale_id IS NOT NULL AND r.sale_status IS DISTINCT FROM 'open' THEN
      CONTINUE;
    END IF;
    IF r.sale_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = r.sale_id) THEN
      SELECT coalesce(sum(net_cents + tax_cents), 0)::int INTO amt FROM sale_items WHERE sale_id = r.sale_id;
      amt := greatest(0, coalesce(r.total_cents, 0), coalesce(amt, 0));
      UPDATE sales SET status = 'voided', voided_at = now(), void_reason = 'Closed leftover test ticket'
        WHERE id = r.sale_id AND status = 'open';
      INSERT INTO refunds (sale_id, shop_id, business_date, method, amount_cents, reason, kind, source)
        VALUES (r.sale_id, r.shop_id, (now() AT TIME ZONE 'America/Chicago')::date, 'cash', amt, 'Closed leftover test ticket', 'void', 'staff');
    END IF;
    UPDATE appointments
      SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff', cancel_reason = 'Closed leftover test visit'
      WHERE id = r.appt_id AND status NOT IN ('cancelled', 'no_show');
  END LOOP;

  FOR r IN
    SELECT s.id, s.shop_id, s.total_cents, s.appointment_id
    FROM sales s
    WHERE s.number = 14866 AND s.status = 'open'
      AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.sale_id = s.id)
  LOOP
    SELECT coalesce(sum(net_cents + tax_cents), 0)::int INTO amt FROM sale_items WHERE sale_id = r.id;
    amt := greatest(0, coalesce(r.total_cents, 0), coalesce(amt, 0));
    UPDATE sales SET status = 'voided', voided_at = now(), void_reason = 'Closed leftover test ticket'
      WHERE id = r.id AND status = 'open';
    INSERT INTO refunds (sale_id, shop_id, business_date, method, amount_cents, reason, kind, source)
      VALUES (r.id, r.shop_id, (now() AT TIME ZONE 'America/Chicago')::date, 'cash', amt, 'Closed leftover test ticket', 'void', 'staff');
    UPDATE appointments
      SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff', cancel_reason = 'Closed leftover test visit'
      WHERE id = r.appointment_id AND status NOT IN ('cancelled', 'no_show');
    UPDATE appointments a
      SET status = 'cancelled', cancelled_at = now(), cancelled_by = 'staff', cancel_reason = 'Closed leftover test visit'
      FROM sale_appointments sa
      WHERE sa.sale_id = r.id AND sa.appointment_id = a.id AND a.status NOT IN ('cancelled', 'no_show');
  END LOOP;
END $$;
