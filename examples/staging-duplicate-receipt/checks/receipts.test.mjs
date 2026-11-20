// Business rules for app/receipts.mjs. On the shipped (broken) version the
// first test fails: the same request creates two receipts.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { SubmitError, submitExpense } from "../app/receipts.mjs";

const seed = JSON.parse(
  readFileSync(new URL("../data/seed.json", import.meta.url), "utf8"),
);
const freshState = () => ({
  expenses: structuredClone(seed.expenses),
  receipts: [],
  nextReceiptNumber: 1,
});

test("the same request submitted twice creates one receipt", () => {
  const state = freshState();
  const input = { expenseId: "EXP-017", requestId: "REQ-T1", note: "Travel test" };
  submitExpense(state, input);
  submitExpense(state, input);
  assert.equal(state.receipts.filter((r) => r.requestId === "REQ-T1").length, 1);
});

test("one normal submit creates one receipt", () => {
  const state = freshState();
  submitExpense(state, { expenseId: "EXP-017", requestId: "REQ-T2", note: "Travel test" });
  assert.equal(state.receipts.length, 1);
});

test("an empty note is rejected and creates no receipt", () => {
  const state = freshState();
  assert.throws(
    () => submitExpense(state, { expenseId: "EXP-017", requestId: "REQ-T3", note: "  " }),
    (error) => error instanceof SubmitError && error.code === "note_required",
  );
  assert.equal(state.receipts.length, 0);
});

test("two different requests for two expenses create one receipt each", () => {
  const state = freshState();
  submitExpense(state, { expenseId: "EXP-017", requestId: "REQ-T4", note: "Travel test" });
  submitExpense(state, { expenseId: "EXP-018", requestId: "REQ-T5", note: "Team lunch" });
  assert.equal(state.receipts.filter((r) => r.expenseId === "EXP-017").length, 1);
  assert.equal(state.receipts.filter((r) => r.expenseId === "EXP-018").length, 1);
  assert.equal(state.receipts.length, 2);
});
