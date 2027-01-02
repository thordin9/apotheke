// An executed project must have passing tests. Skips stay visible for G7 review.
import assert from "node:assert/strict";
import { readFileSync, appendFileSync } from "node:fs";

const report = JSON.parse(readFileSync("tests/visual/matrix-report.json", "utf8"));
const projects = new Map(report.config.projects.map(p => [p.name, { passed: 0, skipped: 0, failed: 0 }]));
assert.equal(projects.size, 8);
const exclusions = [];
function visit(suite) {
	for (const spec of suite.specs) {
		for (const test of spec.tests) {
			const counts = projects.get(test.projectName);
			const name = [test.projectName, spec.file, spec.title].join(" / ");
			if (test.status === "skipped") {
				counts.skipped++;
				const reason = test.annotations.find(a => a.type === "skip" || a.type === "fixme");
				exclusions.push(name + " — " + (reason?.description || "no reason recorded"));
			} else if (test.status === "expected" && test.results.length === 1 && test.results[0].status === "passed") {
				counts.passed++;
			} else {
				counts.failed++;
				console.error(name, test.status);
			}
		}
	}
	for (const child of suite.suites ?? []) visit(child);
}
for (const suite of report.suites) visit(suite);
const summary = [...projects].map(([p,c]) => [p,c.passed,c.skipped,c.failed].join(" | "));
const {expected, skipped, unexpected, flaky} = report.stats;
const totals = [expected+" passed", skipped+" skipped", unexpected+" unexpected", flaky+" flaky"].join(", ");
console.log(totals);
console.log("::notice::" + totals);
if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY,
	[totals,"","Project | Passed | Skipped | Failed","--- | --- | --- | ---", ...summary,
	"", "### Exclusions", ...exclusions.map(e => "- " + e), ""].join("\n"));
assert.equal(report.errors.length, 0);
for (const [name, counts] of projects) {
	assert.ok(counts.passed > 0, name);
	assert.equal(counts.failed, 0, name);
}
assert.equal(exclusions.length, skipped);
assert.equal(unexpected + flaky, 0);
