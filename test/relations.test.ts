import { strict as assert } from "node:assert";
import { Jev } from "../src/jev.ts";
import { scanRelations, parseRelationReport } from "../src/relations.ts";
import { Gemini } from "../src/gemini.ts";
import { stubCloudLogin } from "./builders.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { relationInputOf } from "./relation-fixtures.ts";
import { type RelationChoice } from "../src/relation-contract.ts";
import { testAsync } from "./harness.ts";

function clientOf(choice: RelationChoice | null = "contradicts", beforeSend?: () => Promise<void>, grounding: RelationChoice = "supports") {
  const bodies: unknown[] = [];
  const client = new Jev({ apiKey: "fixture", beforeSend, fetch: async (_url, request) => {
    const body = JSON.parse(String(request?.body)); bodies.push(body);
    const answer = choice === null ? {} : { q0000: { type: "choice", choice, confidence: 1,
      probabilities: { supports: 0, contradicts: 0, unrelated: 0, insufficient_context: 0, [choice]: 1 } },
      q0001: { type: "choice", choice: grounding, confidence: 1, probabilities: { supports: 0, contradicts: 0, unrelated: 0, insufficient_context: 0, [grounding]: 1 } } };
    return Response.json({ model: "fixture-model", answers: answer, usage: { input_tokens: 10 } });
  } });
  return { client, bodies };
}

await testAsync("relations: invalid Cloud routing fails before transmitting excerpts", async () => {
  let sent = 0;
  const clientOptions = { model: "google-cloud:gemini-decision-2", baseUrl: "https://proxy.example.org",
    fetch: async () => { sent++; return Response.json({}); } };
  await assert.rejects(scanRelations(relationInputOf(), { clientOptions }), /endpoint/);
  assert.equal(sent, 0);
});

await testAsync("relations: Cloud refusal keeps a completed split and stops later sends only for the refused credential", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-relations-")), restore = stubCloudLogin(dir);
  try {
    const input = relationInputOf();
    input.relations.push({ ...input.relations[0], id: "another-relation" });
    for (const refused of [true, false]) {
      let sent = 0;
      const answer = { type: "choice", choice: "supports", confidence: 1,
        probabilities: { supports: 1, contradicts: 0, unrelated: 0, insufficient_context: 0 } };
      const client = new Gemini({ model: "gemini-decision-2", cloudProject: "lint-project", fetch: async () => {
        if (++sent === 1 && refused) return new Response("max_tokens_exceeded", { status: 400 });
        if (sent === (refused ? 3 : 1)) return Response.json(refused ? { error: { status: "PERMISSION_DENIED" } } : {}, { status: 403 });
        return Response.json({ answers: { q0: answer, q1: answer }, usage: { total_input_tokens: 10, total_output_tokens: 0 } });
      } });
      const result = await scanRelations(input, { client });
      assert.equal(sent, refused ? 3 : 2);
      assert.equal(result.candidates[refused ? 0 : 1].judgment?.choice, "supports");
      assert.equal(result.candidates[0].claimJudgment, null);
      assert.equal(result.coverage.missing, refused ? 2 : 1);
      assert.ok(result.errors.every(e => e.code === "request-failed"));
      assert.deepEqual(parseRelationReport(result, input), result);
    }
  } finally { restore(); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("relations: detection preserves both citations without requiring executable repairs", async () => {
  const fixture = clientOf(); const input = relationInputOf();
  const report = await scanRelations(input, { client: fixture.client });
  assert.equal(report.status, "complete");
  assert.equal(report.candidates[0].resolution, "implementation");
  assert.deepEqual(report.candidates[0].evidence.map((e) => e.role), ["specification", "target"]);
  assert.equal(report.candidates[0].evidence[0].ref, input.sources[0].ref);
  assert.equal(report.candidates[0].evidence[1].quote, input.sources[1].content);
  assert.equal(report.usage.requests, 1);
  assert.ok(!JSON.stringify(fixture.bodies).includes("expectedChoice"));
  assert.ok(!("patches" in report.candidates[0]));
});

await testAsync("relations: a proposal cannot become normative and a guide cannot reverse repair direction", async () => {
  const input = relationInputOf();
  input.sources[0].authority = "proposal"; input.sources[0].approval = null; input.sources[0].ref = input.sourceSha;
  assert.equal((await scanRelations(input, { client: clientOf().client })).candidates[0].resolution, "needs_decision");
  input.sources[0] = relationInputOf().sources[0];
  input.sources[1].kind = "documentation"; input.sources[1].authority = "reference";
  assert.equal((await scanRelations(input, { client: clientOf().client })).candidates[0].resolution, "documentation");
});

await testAsync("relations: missing answers, context, unplanned claims and budgets remain distinct", async () => {
  const input = relationInputOf();
  const missing = await scanRelations(input, { client: clientOf(null).client });
  assert.equal(missing.status, "failed"); assert.equal(missing.coverage.missing, 1);
  assert.equal(missing.candidates[0].judgment, null);
  const context = await scanRelations(input, { client: clientOf("insufficient_context").client });
  assert.equal(context.status, "partial"); assert.equal(context.candidates[0].resolution, "needs_context");
  input.expectedClaimIds.push("not-extracted");
  const unplanned = await scanRelations(input, { client: clientOf().client });
  assert.equal(unplanned.status, "partial"); assert.equal(unplanned.coverage.unplannedClaims, 1);
  const fixture = clientOf(); const deferred = await scanRelations(input, { client: fixture.client, maxRelations: 0 });
  assert.equal(deferred.status, "partial"); assert.equal(deferred.coverage.deferred, 1); assert.equal(fixture.bodies.length, 0);
});

await testAsync("relations: authorization failure is no verdict and cannot send an additional request", async () => {
  const fixture = clientOf("supports", async () => { throw new Error("consent revoked"); });
  const report = await scanRelations(relationInputOf(), { client: fixture.client });
  assert.equal(report.status, "failed"); assert.equal(report.errors[0].code, "request-failed");
  assert.equal(fixture.bodies.length, 0);
});


await testAsync("relations: an extracted summary cannot inherit approval when its source contradicts it", async () => {
  const input = relationInputOf(); input.claims[0].statement = "Retain raw payloads for 90 days.";
  const report = await scanRelations(input, { client: clientOf("contradicts", undefined, "contradicts").client });
  assert.equal(report.candidates[0].resolution, "needs_context");
  assert.equal(report.status, "partial");
});
