import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { getDb } from '@/lib/db';
import { getPermissionChecker, requirePermission } from '@/app/lib/auth-helpers';
import { requireTenantSession, isTenantSessionError, isValidId, notFound } from '@/lib/api/tenant-session';
import { getPrescription, recordDispense } from '@/lib/data/prescriptions';
import { alertOnTransitions, lockStock, recordMovement, stockForMedicine, takeStock, type StatusTransition } from '@/lib/data/inventory';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { distribute, dispensedPerMedication, type DispenseItem } from '@/lib/prescription-dispense';

const dispenseSchema = z.object({
  pharmacyId: z.string().trim().max(100).optional(),
  pharmacyName: z.string().trim().max(200).optional(),
  dispensedBy: z.string().trim().max(200).optional(),
  // Legacy: one total, applied to the medications in order.
  quantityDispensed: z.coerce.number().int().min(0).max(100000).optional(),
  // Preferred: explicit per-medication quantities.
  items: z.array(z.object({
    medicationIndex: z.number().int().min(0).max(200),
    quantity: z.number().int().min(1).max(100000),
  })).max(200).optional(),
  notes: z.string().max(2000).optional(),
  trackingNumber: z.string().trim().max(200).optional(),
});

type Item = DispenseItem;

/** Thrown inside the dispense transaction to roll it back with a response. */
class Refusal extends Error {
  constructor(readonly response: NextResponse) {
    super('refused');
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const ctx = await requireTenantSession();
  if (isTenantSessionError(ctx)) return ctx;
  const { session, tenantId } = ctx;

  // Whoever may change prescriptions may dispense them; the front desk may only dispense.
  if (!(await getPermissionChecker(session))('prescriptions', 'update')) {
    const permissionCheck = await requirePermission(session, 'prescriptions', 'dispense');
    if (permissionCheck) return permissionCheck;
  }

  try {
    const { id } = await params;
    if (!isValidId(id)) return notFound('Prescription');

    const parsed = await parseBody(request, dispenseSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    const prescription = await getPrescription(tenantId, id);
    if (!prescription) return notFound('Prescription');

    if (prescription.status === 'cancelled') {
      return NextResponse.json({ success: false, error: 'Cancelled prescriptions cannot be dispensed' }, { status: 409 });
    }
    if (prescription.status === 'dispensed' || prescription.status === 'completed') {
      return NextResponse.json({ success: false, error: 'This prescription has already been fully dispensed' }, { status: 409 });
    }

    const medications: any[] = prescription.medications;
    const prescribed = medications.map((m) => Math.max(0, Number(m.quantity) || 0));
    const already = dispensedPerMedication(prescribed, prescription.pharmacyDispenses);

    let items: Item[];
    if (body.items && body.items.length) {
      // Lines for the same medication are added together before the check, so repeating a line
      // can't dispense more than was prescribed.
      const perMedication = new Map<number, number>();
      for (const it of body.items) {
        if (it.medicationIndex >= medications.length) {
          return NextResponse.json({ success: false, error: 'Invalid medication index' }, { status: 400 });
        }
        perMedication.set(it.medicationIndex, (perMedication.get(it.medicationIndex) ?? 0) + it.quantity);
      }
      items = [];
      for (const [medicationIndex, quantity] of perMedication) {
        const remaining = prescribed[medicationIndex] - already[medicationIndex];
        if (prescribed[medicationIndex] > 0 && quantity > remaining) {
          return NextResponse.json(
            { success: false, error: `Quantity for ${medications[medicationIndex].name} exceeds the remaining ${Math.max(0, remaining)}` },
            { status: 400 }
          );
        }
        items.push({ medicationIndex, quantity });
      }
    } else {
      const total = body.quantityDispensed || 0;
      const remainingTotal = prescribed.reduce((s, q, i) => s + Math.max(0, q - already[i]), 0);
      if (total > remainingTotal && remainingTotal > 0) {
        return NextResponse.json(
          { success: false, error: `Quantity exceeds the remaining ${remainingTotal}` },
          { status: 400 }
        );
      }
      items = distribute(total, prescribed, already);
      // Medications without a prescribed quantity: a single-medication prescription takes the whole amount.
      if (items.length === 0 && total > 0 && medications.length === 1) {
        items = [{ medicationIndex: 0, quantity: total }];
      }
    }

    const quantityDispensed = items.reduce((s, it) => s + it.quantity, 0);
    if (quantityDispensed <= 0) {
      return NextResponse.json({ success: false, error: 'Enter a quantity to dispense' }, { status: 400 });
    }

    const dispenses = prescription.pharmacyDispenses;
    const after = already.slice();
    for (const it of items) after[it.medicationIndex] += it.quantity;
    const tracked = prescribed.map((q, i) => ({ q, d: after[i] })).filter((x) => x.q > 0);
    const fullyDispensed = tracked.length > 0
      ? tracked.every((x) => x.d >= x.q)
      : after.every((d) => d > 0);

    // One transaction: the stock comes off, the dispense is recorded, and the ledger lines are
    // written, or none of it happens. A shortage of a stocked item blocks the dispense; another
    // dispense landing since this one read the prescription makes the remaining quantities stale.
    const warnings: string[] = [];
    const transitions: StatusTransition[] = [];
    let saved;
    try {
      saved = await getDb().transaction(async (tx) => {
        const deducted: Array<{ itemId: string; quantity: number; after: number }> = [];
        const lines = [];
        for (const it of items) {
          const med = medications[it.medicationIndex];
          // A stock item linked to the medicine, or else one not linked to any medicine with the same name.
          lines.push({ it, med, stockItem: await stockForMedicine(tenantId, { medicineId: med.medicineId, name: med.name }, tx) });
        }
        await lockStock(tenantId, lines.flatMap((l) => (l.stockItem ? [l.stockItem.id] : [])), tx);
        for (const { it, med, stockItem } of lines) {
          if (!stockItem) {
            warnings.push(`No inventory item matches ${med.name}; stock was not deducted.`);
            continue;
          }
          const taken = await takeStock(tenantId, stockItem.id, it.quantity, tx);
          if (!taken) {
            const used = deducted.reduce((s, d) => (d.itemId === stockItem.id ? s + d.quantity : s), 0);
            throw new Refusal(
              NextResponse.json(
                { success: false, error: `Insufficient stock for ${med.name} (available: ${(stockItem.quantity ?? 0) - used})` },
                { status: 409 }
              )
            );
          }
          transitions.push({ id: taken.row.id, tenantId, prev: taken.prev, next: taken.row.status });
          deducted.push({ itemId: stockItem.id, quantity: it.quantity, after: taken.row.quantity });
        }

        const row = await recordDispense(
          tenantId,
          prescription._id,
          dispenses.length,
          {
            pharmacyId: body.pharmacyId,
            pharmacyName: body.pharmacyName,
            dispensedBy: String(body.dispensedBy || session.name || session.email || 'Pharmacy Staff'),
            quantityDispensed,
            items,
            notes: body.notes,
            trackingNumber: body.trackingNumber,
          },
          fullyDispensed ? 'dispensed' : 'partially-dispensed',
          tx
        );
        if (!row) {
          throw new Refusal(
            NextResponse.json(
              { success: false, error: 'This prescription was dispensed by someone else just now. Reload it and try again.' },
              { status: 409 }
            )
          );
        }

        // The stock ledger records each deduction against this prescription.
        for (const d of deducted) {
          await recordMovement(
            {
              tenantId,
              itemId: d.itemId,
              type: 'dispense',
              change: -d.quantity,
              quantityAfter: d.after,
              prescriptionId: row.id,
              prescriptionCode: row.prescriptionCode ?? undefined,
              performedById: session.userId,
            },
            tx
          );
        }
        return row;
      });
    } catch (error) {
      if (error instanceof Refusal) return error.response;
      throw error;
    }
    alertOnTransitions(transitions);

    const data = await getPrescription(tenantId, saved.id, { visitFields: false });
    return NextResponse.json({ success: true, data, warnings });
  } catch (error: any) {
    console.error('Error recording dispense:', error);
    return NextResponse.json(
      { success: false, error: 'Failed to record dispense' },
      { status: 500 }
    );
  }
}
