// Independent check of one replay folder. It recounts from the website's own event log
// (website-state.json) instead of trusting the counts the resume script wrote.
//
//   node checks/check-results.mjs <run folder>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const run = process.argv[2];
if (!run) {
	console.error("usage: node checks/check-results.mjs <run folder>");
	process.exit(2);
}
const read = (f) => JSON.parse(readFileSync(join(run, f), "utf8"));
const website = read("website-state.json");
const results = read("batch-results.json");
const mixed = read("mixed-journal.json");
const interruption = read("interruption-proof.json");
const events = website.events;

const problems = [];
const expect = (ok, message) => {
	if (!ok) problems.push(message);
};

// Totals from the website's events.
const count = (type, id) => events.filter((e) => e.type === type && (!id || e.id === id)).length;
const totals = {
	submit_attempts: count("submit_attempt"),
	accepted_writes: count("accepted_write"),
	preexisting_seeds: count("declared_preexisting_seed"),
	no_write_rejections: count("validation_rejected"),
	duplicate_submits: count("duplicate_submit"),
};
const wanted = { submit_attempts: 4, accepted_writes: 3, preexisting_seeds: 1, no_write_rejections: 1, duplicate_submits: 0 };
for (const [k, v] of Object.entries(wanted)) expect(totals[k] === v, `${k} is ${totals[k]}, expected ${v}`);

// Per record: what the spreadsheet asked for, what the website holds now, and how it got there.
const attempts = (id) => events.filter((e) => e.type === "submit_attempt" && e.id === id).map((e) => e.input.priority);
const rows = results.journal.rows.map((r) => {
	const rec = website.records[r.record];
	return {
		row: r.row,
		record: r.record,
		input: `${r.owner} / ${r.target_status} / priority ${r.priority}`,
		website_now: `${rec.owner} / ${rec.status} / priority ${rec.priority} / revision ${rec.revision}`,
		submit_priorities: attempts(r.record),
		accepted_writes: count("accepted_write", r.record),
		verdict: r.verdict,
	};
});
const byId = Object.fromEntries(rows.map((r) => [r.record, r]));
expect(byId.V1.verdict === "verified_after_interruption", "V1 verdict");
expect(JSON.stringify(byId.V1.submit_priorities) === "[2]", "V1 must be submitted exactly once");
expect(byId.V2.verdict === "verified_preexisting", "V2 verdict");
expect(byId.V2.submit_priorities.length === 0, "V2 must not be submitted");
expect(byId.V3.verdict === "verified_after_correction", "V3 verdict");
expect(JSON.stringify(byId.V3.submit_priorities) === "[0,2]", "V3 must be rejected at priority 0, then accepted at 2");
expect(count("accepted_write", "V3") === 1, "V3 must have one accepted write");
expect(byId.V4.verdict === "pending_approval", "V4 verdict");
expect(website.records.V4.status === "Pending approval", "V4 must stay Pending approval");
expect(JSON.stringify(byId.V4.submit_priorities) === "[2]", "V4 must be submitted exactly once");

// The interruption and the retry list.
expect(interruption.signal === "SIGKILL" && interruption.journal_verdict === "in_flight", "worker must be killed while V1 is in_flight");
expect(interruption.website_record?.status === "Ready" && interruption.website_record?.revision === 1, "V1 must already be saved when the worker is killed");
expect(JSON.stringify(mixed.retry_only) === '["V3"]', `retry list before correction is ${JSON.stringify(mixed.retry_only)}, expected ["V3"]`);
expect(JSON.stringify(results.journal.retry_only) === "[]", "retry list after correction must be empty");

const verified = rows.filter((r) => r.verdict.startsWith("verified")).length;
const pending = rows.filter((r) => r.verdict === "pending_approval").length;
expect(verified === 3 && pending === 1, `verified ${verified}, pending ${pending}; expected 3 and 1`);

for (const r of rows)
	console.log(
		`${r.row}  ${r.record}  input: ${r.input.padEnd(30)} website now: ${r.website_now.padEnd(48)} submits at priority ${JSON.stringify(r.submit_priorities).padEnd(6)} ${r.verdict}`,
	);
console.log(
	`Totals: ${totals.submit_attempts} submit attempts, ${totals.accepted_writes} accepted writes, ${totals.preexisting_seeds} preexisting seed, ${totals.no_write_rejections} no-write rejection, ${totals.duplicate_submits} duplicate submits, ${verified} verified rows, ${pending} pending row`,
);
console.log(`Retry list after the interruption: ${mixed.retry_only.join(", ")}. V4 stays Pending approval.`);

const csv = [
	"row,record,input,website_now,submit_priorities,accepted_writes,verdict",
	...rows.map((r) => [r.row, r.record, r.input, r.website_now, r.submit_priorities.join(" "), r.accepted_writes, r.verdict].map((v) => `"${v}"`).join(",")),
].join("\n");
writeFileSync(join(run, "row-results.csv"), `${csv}\n`);

if (problems.length) {
	for (const p of problems) console.log(`FAIL  ${p}`);
	process.exit(1);
}
console.log("PASS  all checks");
