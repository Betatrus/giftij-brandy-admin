import assert from "node:assert/strict";
import test from "node:test";
import { allocateRefundToReturnedUnits } from "../../lib/refunds/allocations";

const returnedUnits = [
  { id: "return-a", restockQuantity: 3, unitPrice: 1250, allocatedQuantity: 0 },
  { id: "return-b", restockQuantity: 2, unitPrice: 750, allocatedQuantity: 0 },
];

test("full refund allocation restores every inspected unit and equals the order amount", () => {
  const allocations = allocateRefundToReturnedUnits(525_000, returnedUnits);
  assert.deepEqual(allocations, [
    { customerReturnId: "return-a", quantity: 3, amountKobo: 375_000 },
    { customerReturnId: "return-b", quantity: 2, amountKobo: 150_000 },
  ]);
  assert.equal(allocations.reduce((sum, item) => sum + item.amountKobo, 0), 525_000);
});

test("partial refund allocates only the matching returned quantities", () => {
  const allocations = allocateRefundToReturnedUnits(200_000, returnedUnits);
  assert.deepEqual(allocations, [{ customerReturnId: "return-a", quantity: 1, amountKobo: 125_000 }, { customerReturnId: "return-b", quantity: 1, amountKobo: 75_000 }]);
  assert.equal(allocations.reduce((sum, item) => sum + item.quantity, 0), 2);
});

test("subsequent partial refunds cannot allocate a unit twice", () => {
  const allocations = allocateRefundToReturnedUnits(200_000, [
    { ...returnedUnits[0], allocatedQuantity: 2 },
    { ...returnedUnits[1], allocatedQuantity: 1 },
  ]);
  assert.deepEqual(allocations, [{ customerReturnId: "return-a", quantity: 1, amountKobo: 125_000 }, { customerReturnId: "return-b", quantity: 1, amountKobo: 75_000 }]);
  assert.throws(() => allocateRefundToReturnedUnits(1, returnedUnits), /match inspected/);
});
