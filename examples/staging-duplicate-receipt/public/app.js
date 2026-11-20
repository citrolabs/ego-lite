// Reimbursement form on the practice staging site.
const form = document.getElementById("submit-form");
const statusLine = document.getElementById("status");
const requestIdInput = document.getElementById("request-id");

function newRequestId() {
  const id = "REQ-" + Math.random().toString(36).slice(2, 8).toUpperCase();
  requestIdInput.value = id;
  document.getElementById("request-id-label").textContent = id;
}

function post(expenseId, body) {
  return fetch(`/api/expenses/${expenseId}/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

// Staging is slow. If the server has not answered within 800 ms, send the
// same request again so the user is not left waiting.
async function submitWithRetry(expenseId, body) {
  const first = post(expenseId, body);
  const slow = new Promise((resolve) => setTimeout(() => resolve("slow"), 800));
  if ((await Promise.race([first, slow])) === "slow") {
    const retry = post(expenseId, body);
    return Promise.any([first, retry]);
  }
  return first;
}

async function init() {
  const session = await (await fetch("/api/session")).json();
  document.getElementById("account").textContent = session.email;
  const expenses = await (await fetch("/api/expenses")).json();
  document.getElementById("expense").innerHTML = expenses
    .map((e) => `<option value="${e.id}">${e.id}: ${e.category}, ${e.amount.toFixed(2)} ${e.currency}</option>`)
    .join("");
  newRequestId();
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  const expenseId = form.expense.value;
  const note = form.note.value;
  if (note.trim() === "") {
    statusLine.className = "error";
    statusLine.textContent = "Add a note before submitting.";
    return;
  }
  statusLine.className = "";
  statusLine.textContent = "Submitting…";
  const res = await submitWithRetry(expenseId, { requestId: requestIdInput.value, note });
  const data = await res.json();
  if (res.ok) {
    statusLine.className = "ok";
    statusLine.textContent = `Submitted ${expenseId}. Receipt ${data.receipt.receiptId}.`;
    form.note.value = "";
    newRequestId();
  } else {
    statusLine.className = "error";
    statusLine.textContent = `Not submitted: ${data.message || data.error}`;
  }
});

init();
