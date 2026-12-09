import assert from "node:assert/strict";
import test from "node:test";
import { applyProcessedRefundAccounting, type ProcessedRefundAccountingInput } from "../../lib/refunds/processed-accounting";

const base: ProcessedRefundAccountingInput = {
  status: "PROCESSED", currentStatus: "PROCESSING", confirmedByWebhook: true,
  refundId: "refund-1", orderId: "order-1", reference: "GB_REFUND_1",
  amountKobo: 200_000, reason: "Customer return", actorId: "admin-2",
  allocations: [
    { id: "allocation-1", customerReturnId: "return-1", quantity: 2, amountKobo: 200_000, restoredAt: null, restockOnRefund: true, restockQuantity: 3 },
  ],
};

function fakeState() {
  return { revenueAdjustments: 0, stock: 10, movementQuantities: [] as number[], restored: new Set<string>() };
}

function fakeOperations(state: ReturnType<typeof fakeState>, failRestore = false) {
  return {
    createRevenueAdjustment: async () => { state.revenueAdjustments += 1; },
    restoreInventory: async (allocation: ProcessedRefundAccountingInput["allocations"][number]) => {
      state.stock += allocation.quantity;
      state.movementQuantities.push(allocation.quantity);
      if (failRestore) throw new Error("simulated inventory write failure");
    },
    markRestored: async (id: string) => { state.restored.add(id); },
  };
}

test("processed full or partial webhook restores exactly its allocated quantities and revenue", async () => {
  const state = fakeState();
  await applyProcessedRefundAccounting(base, fakeOperations(state));
  assert.equal(state.revenueAdjustments, 1);
  assert.equal(state.stock, 12);
  assert.deepEqual(state.movementQuantities, [2]);
  assert.deepEqual([...state.restored], ["allocation-1"]);
});

test("duplicate processed webhook is idempotent", async () => {
  const state = fakeState();
  await applyProcessedRefundAccounting(base, fakeOperations(state));
  await applyProcessedRefundAccounting({ ...base, currentStatus: "PROCESSED" }, fakeOperations(state));
  assert.equal(state.revenueAdjustments, 1);
  assert.equal(state.stock, 12);
  assert.equal(state.movementQuantities.length, 1);
});

test("failed refund never creates revenue or inventory adjustments", async () => {
  const state = fakeState();
  await applyProcessedRefundAccounting({ ...base, status: "FAILED" }, fakeOperations(state));
  assert.equal(state.revenueAdjustments, 0);
  assert.equal(state.stock, 10);
  assert.deepEqual(state.movementQuantities, []);
});

test("transaction rollback leaves revenue and stock unchanged after an inventory write failure", async () => {
  const state = fakeState();
  const before = { ...state, movementQuantities: [...state.movementQuantities], restored: new Set(state.restored) };
  const runTransaction = async () => {
    try {
      await applyProcessedRefundAccounting(base, fakeOperations(state, true));
    } catch (error) {
      state.revenueAdjustments = before.revenueAdjustments;
      state.stock = before.stock;
      state.movementQuantities = before.movementQuantities;
      state.restored = before.restored;
      throw error;
    }
  };
  await assert.rejects(runTransaction, /simulated inventory write failure/);
  assert.equal(state.revenueAdjustments, 0);
  assert.equal(state.stock, 10);
  assert.deepEqual(state.movementQuantities, []);
  assert.equal(state.restored.size, 0);
});
