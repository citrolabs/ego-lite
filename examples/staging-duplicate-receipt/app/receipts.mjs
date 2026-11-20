// Business rules for submitting a reimbursement on the practice staging site.
//
// Rules the site must follow:
// - One valid submit request (one requestId) creates exactly one receipt.
// - A submit with an empty note is rejected and creates no receipt.
// - Different requests, even for different expenses, each get their own receipt.
//
// This file ships with a bug. Fixing it is the exercise.

export class SubmitError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export function submitExpense(state, { expenseId, requestId, note }) {
  const expense = state.expenses.find((item) => item.id === expenseId);
  if (!expense) {
    throw new SubmitError("unknown_expense", `No expense ${expenseId}`);
  }
  if (typeof requestId !== "string" || requestId.trim() === "") {
    throw new SubmitError("request_id_required", "Missing requestId");
  }
  if (typeof note !== "string" || note.trim() === "") {
    throw new SubmitError("note_required", "A note is required");
  }

  const receipt = {
    receiptId: `RCPT-${String(state.nextReceiptNumber).padStart(4, "0")}`,
    expenseId,
    requestId,
    note: note.trim(),
    amount: expense.amount,
    currency: expense.currency,
    createdAt: new Date().toISOString(),
  };
  state.nextReceiptNumber += 1;
  state.receipts.push(receipt);
  return { receipt, duplicate: false };
}
