"use server";

import { auth } from "@/auth";
import { prisma } from "@/lib/prisma";
import { enqueueEmail } from "@/lib/email/outbox";
import { canViewFinancials, hasPermission } from "@/lib/permissions";

import {
  adjustStockSchema,
  adjustVariantStockSchema,
  bulkAdjustStockSchema,
  type AdjustStockInput,
  type AdjustVariantStockInput,
  type AdjustmentReasonType,
  recordCustomerReturnSchema,
  type RecordCustomerReturnInput,
} from "@/lib/validators/inventory";

import {
  formatAdjustmentReason,
  parseAdjustmentReason,
} from "@/lib/inventory/reason-log";

import {
  getStockStatus,
  type StockStatus,
} from "@/lib/utils/stock-status";

import {
  getPagination,
  getPageCount,
  DEFAULT_PAGE_SIZE,
} from "@/lib/utils/pagination";

import {
  revalidatePath,
  revalidateTag,
} from "next/cache";

const STOCK_STATUS_SEVERITY: Record<
  StockStatus,
  number
> = {
  OUT_OF_STOCK: 3,
  VERY_LOW_STOCK: 2,
  LOW_STOCK: 1,
  IN_STOCK: 0,
};

async function requireSession() {
  const session = await auth();

  if (!session?.user) {
    throw new Error(
      "UNAUTHENTICATED",
    );
  }

  return session;
}

async function requireInventoryRead() {
  const session = await requireSession();
  if (!hasPermission(session.user.role, "inventory:read")) {
    throw new Error("FORBIDDEN: you do not have permission to view inventory");
  }
  return session;
}

type StockRecord = {
  currentStock: number;
  reservedStock: number;
  soldStock: number;
  damagedStock: number;
  returnedStock: number;
};

function assertEnoughStock(
  currentStock: number,
  reservedStock: number,
  changeType:
    | AdjustStockInput["changeType"]
    | AdjustVariantStockInput["changeType"],
  quantity: number,
) {
  const availableToAdjust = currentStock;

  if (
    (changeType === "DECREASE" || changeType === "DAMAGE") &&
    quantity > availableToAdjust
  ) {
    throw new Error(
      `Only ${availableToAdjust} unreserved unit${availableToAdjust === 1 ? "" : "s"} are available to adjust. ${reservedStock} unit${reservedStock === 1 ? " is" : "s are"} reserved for active checkouts.`,
    );
  }

  if (changeType === "ADJUST" && quantity < reservedStock) {
    throw new Error(
      `The new stock level cannot be below the ${reservedStock} units already reserved for checkout.`,
    );
  }
}

function computeStockDelta(
  current: StockRecord,
  changeType:
    AdjustStockInput["changeType"],
  quantity: number,
  adjustmentReason:
    AdjustmentReasonType,
) {
  const data: Record<
    string,
    number
  > = {};

  switch (changeType) {
    case "INCREASE":
      data.currentStock =
        current.currentStock +
        quantity;
      break;

    case "DECREASE":
      data.currentStock =
        current.currentStock -
        quantity;

      if (
        adjustmentReason ===
        "OFFLINE_SALE"
      ) {
        data.soldStock =
          current.soldStock +
          quantity;
      }

      break;

    case "ADJUST":
      // Admin enters total physical stock; active reservations remain reserved.
      data.currentStock =
        quantity - current.reservedStock;
      break;

    case "DAMAGE":
      data.currentStock =
        current.currentStock -
        quantity;

      data.damagedStock =
        current.damagedStock +
        quantity;
      break;

    case "RETURN":
      data.currentStock =
        current.currentStock +
        quantity;

      data.returnedStock =
        current.returnedStock +
        quantity;
      break;
  }

  return data;
}

function activityAction(
  reason: AdjustmentReasonType,
) {
  switch (reason) {
    case "RESTOCK":
      return "INVENTORY_RESTOCK";

    case "OFFLINE_SALE":
      return "INVENTORY_OFFLINE_SALE";

    case "CORRECTION":
      return "INVENTORY_CORRECTION";

    case "DAMAGED":
      return "INVENTORY_DAMAGED";

    case "CUSTOMER_RETURN":
      return "INVENTORY_CUSTOMER_RETURN";
  }
}

function calculateAfterStock(
  beforeStock: number,
  data: Record<
    string,
    number
  >,
) {
  return typeof data.currentStock ===
    "number"
    ? data.currentStock
    : beforeStock;
}

function actualQuantityChanged(
  beforeStock: number,
  afterStock: number,
) {
  return Math.abs(
    afterStock - beforeStock,
  );
}

function revalidateInventory() {
  revalidatePath(
    "/admin/inventory",
  );

  revalidatePath(
    "/admin/products",
  );

  revalidatePath(
    "/admin/dashboard",
  );

  revalidateTag("products");
}


export async function recordCustomerReturn(input: RecordCustomerReturnInput) {
  const session = await requireSession();
  if (!hasPermission(session.user.role, "inventory:write")) throw new Error("FORBIDDEN: you do not have permission to record customer returns");
  const parsed = recordCustomerReturnSchema.parse(input);
  const canRecordRefundAmount = canViewFinancials(session.user.role);
  if (parsed.refundStatus === "PENDING" && parsed.restockQuantity !== parsed.quantity) {
    throw new Error("Paystack refunds require every returned unit to be inspected in good condition before the refund is requested.");
  }
  if (!canRecordRefundAmount && parsed.refundAmount !== undefined) {
    throw new Error("FORBIDDEN: refund amounts are restricted to Super Admin.");
  }
  const businessDate = new Date(parsed.businessDate + "T00:00:00.000Z");
  if (Number.isNaN(businessDate.getTime()) || businessDate.toISOString().slice(0, 10) !== parsed.businessDate || parsed.businessDate > new Date().toISOString().slice(0, 10)) {
    throw new Error("Return date must be valid and cannot be in the future.");
  }

  const returnId = await prisma.$transaction(async (tx) => {
    const lockedItems = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "OrderItem" WHERE "id" = ${parsed.orderItemId} FOR UPDATE
    `;
    if (!lockedItems.length) throw new Error("Order item not found.");
    const item = await tx.orderItem.findUniqueOrThrow({
      where: { id: parsed.orderItemId },
      include: {
        order: { select: { id: true, orderNumber: true, customerId: true, status: true } },
        product: { select: { id: true, name: true, sku: true } },
        variant: { select: { id: true, value: true, sku: true } },
      },
    });
    if (!["DELIVERED", "RETURNED"].includes(item.order.status)) {
      throw new Error("Only items from delivered orders can be returned.");
    }
    const previous = await tx.customerReturn.aggregate({
      where: { orderItemId: item.id }, _sum: { quantity: true },
    });
    const remaining = item.quantity - (previous._sum.quantity ?? 0);
    if (parsed.quantity > remaining) throw new Error(`Only ${remaining} unit(s) remain eligible for return on this order item.`);

    const restockAfterPaystack = parsed.refundStatus === "PENDING";
    if (parsed.restockQuantity > 0 && !restockAfterPaystack) {
      if (item.variantId) {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "ProductVariant" WHERE "id" = ${item.variantId} FOR UPDATE
        `;
        if (!locked.length) throw new Error("The purchased variant no longer exists.");
        await tx.productVariant.update({
          where: { id: item.variantId },
          data: { currentStock: { increment: parsed.restockQuantity }, returnedStock: { increment: parsed.restockQuantity } },
        });
        await tx.variantInventoryLog.create({
          data: { variantId: item.variantId, changeType: "RETURN", quantity: parsed.restockQuantity,
            reason: `[CUSTOMER_RETURN][DATE:${parsed.businessDate}] Order ${item.order.orderNumber}; returned ${parsed.quantity}; restocked ${parsed.restockQuantity}${parsed.note ? `; ${parsed.note}` : ""}`,
            performedById: session.user.id },
        });
      } else {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT "id" FROM "Inventory" WHERE "productId" = ${item.productId} FOR UPDATE
        `;
        if (!locked.length) throw new Error("Inventory record not found for the returned product.");
        await tx.inventory.update({
          where: { id: locked[0].id },
          data: { currentStock: { increment: parsed.restockQuantity }, returnedStock: { increment: parsed.restockQuantity } },
        });
        await tx.inventoryLog.create({
          data: { inventoryId: locked[0].id, changeType: "RETURN", quantity: parsed.restockQuantity,
            reason: `[CUSTOMER_RETURN][DATE:${parsed.businessDate}] Order ${item.order.orderNumber}; returned ${parsed.quantity}; restocked ${parsed.restockQuantity}${parsed.note ? `; ${parsed.note}` : ""}`,
            performedById: session.user.id },
        });
      }
    }
    const record = await tx.customerReturn.create({
      data: { orderId: item.orderId, orderItemId: item.id, quantity: parsed.quantity,
        restockQuantity: parsed.restockQuantity, refundAmount: parsed.refundAmount,
        refundStatus: parsed.refundStatus,
        restockOnRefund: restockAfterPaystack,
        businessDate, note: parsed.note?.trim() || null, processedById: session.user.id },
    });
    await tx.customerEvent.create({
      data: { customerId: item.order.customerId, label: "Customer return recorded",
        metadata: { orderNumber: item.order.orderNumber, productName: item.product.name,
          variant: item.variant?.value ?? null, quantity: parsed.quantity,
          restockQuantity: parsed.restockQuantity, refundStatus: parsed.refundStatus } },
    });
    await tx.activityLog.create({
      data: {
        userId: session.user.id,
        action: "INVENTORY_CUSTOMER_RETURN",
        resource: `CustomerReturn:${record.id}`,
        metadata: {
          orderNumber: item.order.orderNumber,
          orderItemId: item.id,
          productName: item.product.name,
          variant: item.variant?.value ?? null,
          quantityReturned: parsed.quantity,
          quantityRestocked: parsed.restockQuantity,
          refundStatus: parsed.refundStatus,
          ...(canRecordRefundAmount ? { refundAmount: parsed.refundAmount ?? null } : {}),
          businessDate: parsed.businessDate,
          note: parsed.note ?? null,
        },
      },
    });
    return record.id;
  });


  revalidateInventory();
  revalidatePath("/admin/reports");
  revalidatePath("/admin/customers");
  return { success: true, returnId };
}


export async function listPendingCustomerRefunds() {
  const session = await requireSession();
  if (!hasPermission(session.user.role, "inventory:write")) {
    throw new Error("FORBIDDEN: you do not have permission to manage customer refunds");
  }
  const records = await prisma.customerReturn.findMany({
    where: { refundStatus: "PENDING" },
    orderBy: [{ businessDate: "asc" }, { createdAt: "asc" }],
    take: 200,
    select: {
      id: true, quantity: true, restockQuantity: true, businessDate: true, note: true,
      order: { select: { orderNumber: true, customer: { select: { name: true } } } },
      orderItem: { select: { product: { select: { name: true } }, variant: { select: { value: true } } } },
    },
  });
  return records.map((record) => ({
    id: record.id,
    orderNumber: record.order.orderNumber,
    customerName: record.order.customer.name,
    productName: record.orderItem.product.name,
    variant: record.orderItem.variant?.value ?? null,
    quantity: record.quantity,
    businessDate: record.businessDate.toISOString().slice(0, 10),
    note: record.note,
  }));
}

export async function completeCustomerRefund(returnId: string) {
  const session = await requireSession();
  if (!hasPermission(session.user.role, "inventory:write")) {
    throw new Error("FORBIDDEN: you do not have permission to complete customer refunds");
  }
  if (typeof returnId !== "string" || returnId.trim().length === 0) throw new Error("A valid return record is required.");
  const id = returnId.trim();
  await prisma.$transaction(async (tx) => {
    const updated = await tx.customerReturn.updateMany({
      where: { id, refundStatus: "PENDING" },
      data: { refundStatus: "COMPLETED" },
    });
    if (updated.count !== 1) {
      throw new Error("This refund is no longer pending. Refresh the list and check its current status.");
    }
    const record = await tx.customerReturn.findUniqueOrThrow({
      where: { id },
      include: {
        order: { select: { orderNumber: true, customer: { select: { name: true, email: true } } } },
        orderItem: { select: { product: { select: { name: true } } } },
      },
    });
    if (record.restockOnRefund) {
      throw new Error("This return is linked to a Paystack refund. Only a verified refund.processed event can complete it and restore stock.");
    }
    await tx.activityLog.create({
      data: {
        userId: session.user.id,
        action: "CUSTOMER_REFUND_COMPLETED",
        resource: `CustomerReturn:${record.id}`,
        metadata: {
          orderNumber: record.order.orderNumber,
          productName: record.orderItem.product.name,
          quantityReturned: record.quantity,
          refundStatus: "COMPLETED",
          completedBy: session.user.name ?? session.user.email ?? "Admin",
        },
      },
    });
    await enqueueEmail(tx, {
      eventKey: `customer-refund-completed:${record.id}`,
      eventType: "ORDER_REFUNDED",
      recipientEmail: record.order.customer.email,
      recipientName: record.order.customer.name,
      payload: {
        customerName: record.order.customer.name,
        orderNumber: record.order.orderNumber,
        productName: record.orderItem.product.name,
        quantityReturned: record.quantity,
        refundAmount: record.refundAmount === null ? null : Number(record.refundAmount),
      },
    });
    return record;
  });
  revalidatePath("/admin/inventory");
  revalidatePath("/admin/reports");
  revalidatePath("/admin/analytics");
  revalidatePath("/admin/customers");
  return { success: true };
}

export async function listReturnableOrderItems() {
  const session = await requireSession();
  if (!hasPermission(session.user.role, "inventory:write")) throw new Error("FORBIDDEN: you do not have permission to manage customer returns");
  const items = await prisma.orderItem.findMany({
    where: { order: { status: { in: ["DELIVERED", "RETURNED"] } } },
    orderBy: { order: { createdAt: "desc" } },
    take: 300,
    select: {
      id: true, quantity: true, variant: { select: { value: true } },
      product: { select: { name: true, sku: true } },
      order: { select: { id: true, orderNumber: true, status: true, createdAt: true, customer: { select: { name: true, email: true } } } },
      customerReturns: { select: { quantity: true } },
    },
  });
  return items.map((item) => ({
    canRecordRefundAmount: canViewFinancials(session.user.role),
    orderItemId: item.id,
    orderNumber: item.order.orderNumber,
    orderDate: item.order.createdAt,
    customerName: item.order.customer.name,
    customerEmail: item.order.customer.email,
    productName: item.product.name,
    sku: item.product.sku,
    variant: item.variant?.value ?? null,
    orderedQuantity: item.quantity,
    returnedQuantity: item.customerReturns.reduce((sum, r) => sum + r.quantity, 0),
    remainingQuantity: item.quantity - item.customerReturns.reduce((sum, r) => sum + r.quantity, 0),
  })).filter((item) => item.remainingQuantity > 0);
}

export async function adjustStock(
  input: AdjustStockInput,
) {
  const session = await requireSession();

  if (!hasPermission(session.user.role, "inventory:write")) {
    throw new Error("FORBIDDEN: you do not have permission to adjust inventory");
  }

  const parsed = adjustStockSchema.parse(input);

  // Lock the inventory row before reading stock. Checkout reservations update
  // this same row, so they serialize with manual adjustments instead of being
  // overwritten by a stale read.
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "Inventory" WHERE "productId" = ${parsed.productId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new Error("Inventory record not found");
    }

    const inventory = await tx.inventory.findUniqueOrThrow({
      where: { id: locked[0].id },
      include: {
        product: {
          select: { id: true, name: true, sku: true, price: true },
        },
      },
    });

    assertEnoughStock(
      inventory.currentStock,
      inventory.reservedStock,
      parsed.changeType,
      parsed.quantity,
    );

    const beforeStock = inventory.currentStock;
    const data = computeStockDelta(
      inventory,
      parsed.changeType,
      parsed.quantity,
      parsed.adjustmentReason,
    );
    const afterStock = calculateAfterStock(beforeStock, data);
    const originalPrice =
      parsed.adjustmentReason === "OFFLINE_SALE"
        ? Number(inventory.product.price)
        : undefined;
    const reason = formatAdjustmentReason(
      parsed.adjustmentReason,
      parsed.reason,
      parsed.unitSellingPrice,
      originalPrice,
      parsed.businessDate,
    );

    await tx.inventory.update({
      where: { id: inventory.id },
      data,
    });
    await tx.inventoryLog.create({
      data: {
        inventoryId: inventory.id,
        changeType: parsed.changeType,
        quantity: parsed.quantity,
        reason,
        performedById: session.user.id,
      },
    });
    await tx.activityLog.create({
      data: {
        userId: session.user.id,
        action: activityAction(parsed.adjustmentReason),
        resource: `Inventory:${inventory.id}`,
        metadata: {
          productId: inventory.product.id,
          productName: inventory.product.name,
          productSku: inventory.product.sku,
          targetKind: "base",
          changeType: parsed.changeType,
          adjustmentReason: parsed.adjustmentReason,
          businessDate: parsed.businessDate,
          requestedQuantity: parsed.quantity,
          quantityChanged: actualQuantityChanged(beforeStock, afterStock),
          beforeStock,
          afterStock,
          note: parsed.reason ?? null,
          unitSellingPrice: parsed.unitSellingPrice ?? null,
          originalPrice: originalPrice ?? null,
          performedByName: session.user.name ?? session.user.email ?? "Admin",
        },
      },
    });
  });

  revalidateInventory();
}

export async function adjustVariantStock(
  input: AdjustVariantStockInput,
) {
  const session = await requireSession();

  if (!hasPermission(session.user.role, "inventory:write")) {
    throw new Error("FORBIDDEN: you do not have permission to adjust inventory");
  }

  const parsed = adjustVariantStockSchema.parse(input);

  // Lock the variant row before reading stock. Reservations and adjustments
  // now serialize on the same database row.
  await prisma.$transaction(async (tx) => {
    const locked = await tx.$queryRaw<Array<{ id: string }>>`
      SELECT "id" FROM "ProductVariant" WHERE "id" = ${parsed.variantId} FOR UPDATE
    `;
    if (locked.length === 0) {
      throw new Error("Product variant not found");
    }

    const variant = await tx.productVariant.findUniqueOrThrow({
      where: { id: locked[0].id },
      include: {
        product: {
          select: { id: true, name: true, sku: true, price: true },
        },
      },
    });

    assertEnoughStock(
      variant.currentStock,
      variant.reservedStock,
      parsed.changeType,
      parsed.quantity,
    );

    const beforeStock = variant.currentStock;
    const data = computeStockDelta(
      variant,
      parsed.changeType,
      parsed.quantity,
      parsed.adjustmentReason,
    );
    const afterStock = calculateAfterStock(beforeStock, data);
    const originalPrice =
      parsed.adjustmentReason === "OFFLINE_SALE"
        ? Number(variant.product.price)
        : undefined;
    const reason = formatAdjustmentReason(
      parsed.adjustmentReason,
      parsed.reason,
      parsed.unitSellingPrice,
      originalPrice,
      parsed.businessDate,
    );

    await tx.productVariant.update({
      where: { id: variant.id },
      data,
    });
    await tx.variantInventoryLog.create({
      data: {
        variantId: variant.id,
        changeType: parsed.changeType,
        quantity: parsed.quantity,
        reason,
        performedById: session.user.id,
      },
    });
    await tx.activityLog.create({
      data: {
        userId: session.user.id,
        action: activityAction(parsed.adjustmentReason),
        resource: `ProductVariant:${variant.id}`,
        metadata: {
          productId: variant.product.id,
          productName: variant.product.name,
          productSku: variant.product.sku,
          variantId: variant.id,
          variantLabel: variant.value,
          variantSku: variant.sku,
          targetKind: "variant",
          changeType: parsed.changeType,
          adjustmentReason: parsed.adjustmentReason,
          businessDate: parsed.businessDate,
          requestedQuantity: parsed.quantity,
          quantityChanged: actualQuantityChanged(beforeStock, afterStock),
          beforeStock,
          afterStock,
          note: parsed.reason ?? null,
          unitSellingPrice: parsed.unitSellingPrice ?? null,
          originalPrice: originalPrice ?? null,
          performedByName: session.user.name ?? session.user.email ?? "Admin",
        },
      },
    });
  });

  revalidateInventory();
}

export async function bulkAdjustStock(
  input: {
    adjustments:
      AdjustStockInput[];
  },
) {
  const parsed =
    bulkAdjustStockSchema.parse(
      input,
    );

  for (const adjustment of
    parsed.adjustments) {
    await adjustStock(
      adjustment,
    );
  }
}

export async function listInventory(
  params: {
    search?: string;
    categoryId?: string;
    lowStockOnly?: boolean;
    page?: number;
    pageSize?: number;
  },
) {
  await requireInventoryRead();

  const {
    skip,
    take,
    page,
    pageSize,
  } = getPagination(
    params.page,
    params.pageSize ??
      DEFAULT_PAGE_SIZE,
  );

  const where = {
    status: {
      not: "ARCHIVED" as const,
    },

    ...(params.search
      ? {
          OR: [
            {
              name: {
                contains:
                  params.search,
                mode:
                  "insensitive" as const,
              },
            },

            {
              sku: {
                contains:
                  params.search,
                mode:
                  "insensitive" as const,
              },
            },
          ],
        }
      : {}),

    ...(params.categoryId
      ? {
          categories: {
            some: {
              id:
                params.categoryId,
            },
          },
        }
      : {}),
  };

  const [products, total] =
    await Promise.all([
      prisma.product.findMany({
        where,
        skip,
        take,

        orderBy: {
          updatedAt: "desc",
        },

        select: {
          id: true,
          name: true,
          sku: true,
          status: true,
          variantType: true,
          updatedAt: true,

          categories: {
            select: {
              id: true,
              name: true,
              slug: true,
            },
          },

          images: {
            select: {
              url: true,
            },

            orderBy: {
              sortOrder: "asc",
            },

            take: 1,
          },

          inventory: {
            select: {
              id: true,
              currentStock: true,
              soldStock: true,
              reservedStock: true,
              lowStockThreshold: true,
            },
          },

          variants: {
            select: {
              id: true,
              value: true,
              sku: true,
              currentStock: true,
              soldStock: true,
              reservedStock: true,
              lowStockThreshold: true,
              status: true,
            },

            orderBy: {
              value: "asc",
            },
          },
        },
      }),

      prisma.product.count({
        where,
      }),
    ]);

  const rows = products.map(
    (p: (typeof products)[number]) => {
      const base = p.inventory
        ? {
            ...p.inventory,

            stockStatus:
              getStockStatus(
                p.inventory,
              ),
          }
        : null;

      const variants =
        p.variants.map(
          (
            v: (typeof p.variants)[number],
          ) => ({
            ...v,

            stockStatus:
              getStockStatus(v),
          }),
        );

      const worstStatus =
        base
          ? base.stockStatus
          : variants.reduce(
              (worst, v) =>
                STOCK_STATUS_SEVERITY[
                  v.stockStatus
                ] >
                STOCK_STATUS_SEVERITY[
                  worst
                ]
                  ? v.stockStatus
                  : worst,

              "IN_STOCK" as StockStatus,
            );

      return {
        productId: p.id,

        productName: p.name,

        productSku: p.sku,

        productImage:
          p.images[0]?.url ??
          null,

        categories:
          p.categories,

        variantType:
          p.variantType,

        updatedAt:
          p.updatedAt,

        base,

        variants,

        // currentStock already excludes reserved units. Total physical
        // on-hand is available currentStock plus reservedStock.
        totalStock: base
          ? base.currentStock + base.reservedStock
          : variants.reduce(
              (sum, v) =>
                sum + v.currentStock + v.reservedStock,
              0,
            ),

        stockStatus:
          worstStatus,

        isLowStock:
          worstStatus !==
          "IN_STOCK",
      };
    },
  );

  const filtered =
    params.lowStockOnly
      ? rows.filter(
          (r) =>
            r.isLowStock,
        )
      : rows;

  return {
    items: filtered,

    total:
      params.lowStockOnly
        ? filtered.length
        : total,

    page,

    pageSize,

    pageCount:
      getPageCount(
        params.lowStockOnly
          ? filtered.length
          : total,

        pageSize,
      ),
  };
}

export async function getInventoryHistory(
  productId: string,
) {
  await requireInventoryRead();

  const inventory =
    await prisma.inventory.findUniqueOrThrow(
      {
        where: {
          productId,
        },
      },
    );

  const history =
    await prisma.inventoryLog.findMany(
      {
        where: {
          inventoryId:
            inventory.id,
        },

        orderBy: {
          createdAt: "desc",
        },

        take: 50,

        include: {
          performedBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      },
    );

  return history.map(
    (entry) => ({
      ...entry,

      parsedReason:
        parseAdjustmentReason(
          entry.reason,
        ),
    }),
  );
}

export async function getVariantInventoryHistory(
  variantId: string,
) {
  await requireInventoryRead();

  const history =
    await prisma.variantInventoryLog.findMany(
      {
        where: {
          variantId,
        },

        orderBy: {
          createdAt: "desc",
        },

        take: 50,

        include: {
          performedBy: {
            select: {
              id: true,
              name: true,
              email: true,
            },
          },
        },
      },
    );

  return history.map(
    (entry) => ({
      ...entry,

      parsedReason:
        parseAdjustmentReason(
          entry.reason,
        ),
    }),
  );
}

export async function getLowStockCount() {
  await requireInventoryRead();

  const [
    baseInventories,
    variants,
  ] = await Promise.all([
    prisma.inventory.findMany({
      select: {
        currentStock: true,
        reservedStock: true,
        soldStock: true,
        lowStockThreshold: true,
      },
    }),

    prisma.productVariant.findMany(
      {
        where: {
          status: {
            not: "ARCHIVED",
          },
        },

        select: {
          currentStock: true,
          reservedStock: true,
          soldStock: true,
          lowStockThreshold: true,
        },
      },
    ),
  ]);

  const lowBase =
    baseInventories.filter(
      (i) =>
        getStockStatus(i) !==
        "IN_STOCK",
    ).length;

  const lowVariants =
    variants.filter(
      (v) =>
        getStockStatus(v) !==
        "IN_STOCK",
    ).length;

  return (
    lowBase + lowVariants
  );
}
