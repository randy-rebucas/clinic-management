import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { deleteRepProduct, getRepProduct, repProductExpiry, updateRepProduct } from '@/lib/data/rep-field';
import { isValidId, notFound } from '@/lib/api/tenant-session';
import { parseBody, isValidationError } from '@/lib/api/validate';
import { requireRepSession, isRepSessionError } from '../../_lib/rep-session';

const optionalShort = z.preprocess(
  (v) => (v === '' || v === null ? undefined : v),
  z.string().trim().max(200).optional()
);

const updateProductSchema = z.object({
  name: z.string().trim().min(1).max(200),
  category: z.string().trim().min(1).max(100),
  manufacturer: z.string().trim().min(1).max(200),
  description: z.string().trim().min(1).max(2000),
  dosage: optionalShort,
  strength: optionalShort,
  packaging: z.string().trim().min(1).max(200),
  expiryDate: z.coerce.date(),
  status: z.enum(['active', 'discontinued', 'inactive']).optional(),
  /** What one pack holds ("30 tablets"); null clears it, left out keeps it. */
  packSize: z.object({ count: z.number().int().min(1).max(10000), unit: z.string().trim().min(1).max(50) }).nullable().optional(),
});

/**
 * GET /api/medical-representatives/products/[id]
 * One of the rep's products.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const { id: productId } = await params;
    if (!isValidId(productId)) return notFound('Product');

    const product = await getRepProduct(rep.owner, productId);
    if (!product) return notFound('Product');

    return NextResponse.json({ success: true, data: product });
  } catch (error: any) {
    console.error('Get product error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * PUT /api/medical-representatives/products/[id]
 * Update a product
 */
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const { id: productId } = await params;
    if (!isValidId(productId)) return notFound('Product');

    const parsed = await parseBody(request, updateProductSchema);
    if (isValidationError(parsed)) return parsed;
    const body = parsed.data;

    // A new expiry date gets a fresh "expires soon" alert.
    const current = await repProductExpiry(rep.owner, productId);
    if (!current) return notFound('Product');
    const expiryChanged = current.expiryDate?.getTime() !== body.expiryDate.getTime();

    // PUT takes the full object: an empty dosage or strength clears it, null packSize clears it.
    const updatedProduct = await updateRepProduct(rep.owner, productId, {
      ...(expiryChanged ? { expiryAlertSentAt: null } : {}),
      ...(body.packSize === null ? { packSize: null } : body.packSize ? { packSize: body.packSize } : {}),
      dosage: body.dosage ?? null,
      strength: body.strength ?? null,
      name: body.name,
      category: body.category,
      manufacturer: body.manufacturer,
      description: body.description,
      packaging: body.packaging,
      expiryDate: body.expiryDate,
      status: body.status || 'active',
    });

    if (!updatedProduct) return notFound('Product');

    return NextResponse.json({
      success: true,
      message: 'Product updated successfully',
      data: updatedProduct,
    });
  } catch (error: any) {
    console.error('Update product error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}

/**
 * DELETE /api/medical-representatives/products/[id]
 * Delete a product
 */
export async function DELETE(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const rep = await requireRepSession();
    if (isRepSessionError(rep)) return rep;

    const { id: productId } = await params;
    if (!isValidId(productId)) return notFound('Product');

    const outcome = await deleteRepProduct(rep.owner, productId);
    if (outcome === 'missing') return notFound('Product');
    if (outcome === 'in-deliveries') {
      return NextResponse.json(
        {
          success: false,
          error: 'This product is on delivery records, so it can’t be deleted. Mark it inactive instead.',
          code: 'PRODUCT_IN_DELIVERIES',
        },
        { status: 409 }
      );
    }

    return NextResponse.json({
      success: true,
      message: 'Product deleted successfully',
    });
  } catch (error: any) {
    console.error('Delete product error:', error);
    return NextResponse.json(
      { success: false, error: 'Internal server error' },
      { status: 500 }
    );
  }
}
