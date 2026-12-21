import { strict as assert } from "node:assert";
import { randomUUID } from "node:crypto";
import { Cache } from "../src/cache.ts";
import { mkdtempSync, writeFileSync, readFileSync, rmSync, mkdirSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { planBatches } from "../src/batch.ts";
import { commitFixtureSubjects } from "../src/commits.ts";
import { evalCorpus } from "../src/evals.ts";
import { undeclared } from "../src/rules.ts";
import { SHIPPED_CUSTOM_LANGUAGES } from "../src/types.ts";
import { decide, blocks, gate } from "../src/gate.ts";
import { DEFAULT_BASE_URL, Jev, JevError, type JevOptions } from "../src/jev.ts";
import { Gemini } from "../src/gemini.ts";
import { Clef } from "../src/clef.ts";
import { OpenRouter } from "../src/openrouter.ts";
import { buildQuestion } from "../src/questions.ts";
import { formatGithub, formatJson, formatPretty } from "../src/report.ts";
import { normalizeRule, loadRules } from "../src/rules.ts";
import { emitRuleFile, ruleLanguages } from "../src/scan.ts";
import { explain } from "../src/schedule.ts";
import { splitBlocks, textSubjects, MAX_BLOCK_CHARS } from "../src/text.ts";
import { LANGUAGE_DIRS } from "../src/types.ts";
import type { Question, Rule, RunResult } from "../src/types.ts";
import { scoreRule, noulRule, tempRepo, commitRule, changeRule, subjectOf, fakeClient, stubCloudLogin } from "./builders.ts";
import { test, testAsync } from "./harness.ts";

const blockRule = (over: Record<string, unknown> = {}): Rule =>
  normalizeRule({
    id: "query-name-describes-sql",
    language: "Text",
    subject: "block",
    split: "^-- name: (?<NAME>\\w+) :(?<KIND>\\w+)",
    extensions: ["sql"],
    kind: "noul",
    state: "bare",
    ask: "This query's name ($NAME) misdescribes what the SQL does.",
    criteria: { true: "y", false: "n" },
    at: 0.5,
    ...over,
  }).rule!;

test("rules: a block rule splits text files by a header regex, and is Text only", () => {
  const r = blockRule();
  assert.equal(r.subject, "block");
  assert.deepEqual(r.languages, ["Text"]);
  assert.equal(r.split, "^-- name: (?<NAME>\\w+) :(?<KIND>\\w+)");
  assert.deepEqual(r.extensions, ["sql"]);
  const bad = (over: Record<string, unknown>): string =>
    normalizeRule({ id: "b", language: "Text", subject: "block", split: "^x", extensions: ["sql"], kind: "noul", ask: "a", criteria: { true: "y", false: "n" }, ...over }).error ?? "";
  assert.match(bad({ split: "(" }), /regex/, "a header regex must compile");
  // Without `split`, the whole file is one block: a document judged as a
  // whole, the way a markdown rule reads an article.
  const whole = normalizeRule({ id: "w", language: "Text", subject: "block", extensions: ["md"], kind: "noul", ask: "a", criteria: { true: "y", false: "n" } });
  assert.equal(whole.error, undefined, whole.error ?? "");
  assert.equal(whole.rule!.split, null);
  const blocks = splitBlocks("# Title\n\nbody\n", null);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0]!.line, 1);
  assert.equal(blocks[0]!.endLine, 3);
  assert.deepEqual(blocks[0]!.captured, {});
  assert.equal(splitBlocks("", null).length, 0, "an empty file is no block");
  assert.deepEqual(LANGUAGE_DIRS.markdown, ["Text"]);
  // A block over the cap is cut at a line boundary and the question says so.
  const long = Array.from({ length: 3000 }, (_, i) => `line ${i} of a long document that goes on`).join("\n");
  const tdir = mkdtempSync(join(tmpdir(), "jev-block-"));
  writeFileSync(join(tdir, "long.md"), long);
  const [big] = textSubjects([whole.rule!], ["."], tdir);
  rmSync(tdir, { recursive: true, force: true });
  assert.ok(big!.text.length <= MAX_BLOCK_CHARS && big!.text.endsWith("goes on"), "cut on a line");
  assert.equal(big!.textCut?.of, long.length);
  const q = buildQuestion(whole.rule!, big!, "q0000");
  assert.match(String(q.instructions.note_on_text), /cut at a line boundary/);
  assert.equal(q.instructions.text, big!.text);
  // And the finding says so, in every format: a verdict on the part sent.
  const cutFinding = decide(big!, { value: 0.9, confidence: null, kind: "noul" });
  assert.deepEqual(cutFinding.cut, { judged: big!.text.length, of: long.length });
  const cutReport = { findings: [cutFinding], all: [cutFinding], review: [], stats: { subjects: 1, reported: 1, missing: 0, unsure: 0, review: 0, byRule: {}, byFile: {} } };
  assert.match(formatPretty(cutReport, { color: false }), /judged on the first [\d,]+ of [\d,]+ characters/);
  assert.match(formatGithub(cutReport), /judged on the first/);
  assert.equal(JSON.parse(formatJson(cutReport)).findings[0].cut.of, long.length);
  assert.match(bad({ extensions: [] }), /extensions/, "so is at least one extension");
  assert.match(bad({ language: "TypeScript" }), /Text/, "a block rule is Text only");
  assert.match(bad({ subject: "node" }), /block/, "and Text is for block rules only");
  assert.match(bad({ rule: { kind: "x" } }), /matcher/, "no matcher on a block rule");
  assert.match(bad({ state: "graph" }), /bare|located/, "the state is bare or located: there is no graph of a text file");
  // Never reaches ast-grep.
  assert.ok(!emitRuleFile([r], ruleLanguages([r])).includes("Text"));
});

await testAsync("run: selecting Gemini in the library uses Google, its calibration and a separate cache", async () => {
  const { run } = await import("../src/run.ts");
  const { rules } = loadRules(["rules/typescript/comment-describes-declaration/rule.yml"]);
  const cwd = mkdtempSync(join(tmpdir(), "jev-run-google-"));
  const transport = globalThis.fetch;
  const sent: string[] = [];
  try {
    writeFileSync(join(cwd, "a.ts"), "/** Returns zero. */\nexport function zero() { return 1; }\n");
    globalThis.fetch = async (url, init) => {
      sent.push(String(url));
      const body = JSON.parse(String(init?.body));
      return Response.json({ answers: Object.fromEntries(Object.keys(body.questions).map(id => [id, { type: "noul", noul: 0.4 }])),
        usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    const options = { cwd, rules, paths: ["a.ts"], apiKey: randomUUID(), cachePath: join(cwd, "cache") };
    const first = await run({ ...options, model: "google:gemini-decision-1" });
    assert.deepEqual(sent, ["https://generativelanguage.googleapis.com/v1beta/decisions"]);
    assert.equal(first.findings.length, 1);
    const next = await run({ ...options, model: "google:gemini-decision-2" });
    assert.equal(next.stats.missing, 0);
    assert.equal(next.findings.length, 0);
    assert.equal((await run({ ...options, model: "google:gemini-decision-1" })).cachedCount, 1);
    assert.equal(sent.length, 2);
    await assert.rejects(run({ ...options, model: "google:unknown" }), /unknown Google decisions model/);
    assert.equal(sent.length, 2);
  } finally {
    globalThis.fetch = transport;
    rmSync(cwd, { recursive: true, force: true });
  }
});

await testAsync("run: Google Cloud uses Decision 2 through ADC and rejects explicit API keys", async () => {
  const { run } = await import("../src/run.ts");
  const { rules } = loadRules(["rules/typescript/comment-describes-declaration/rule.yml"]);
  const cwd = mkdtempSync(join(tmpdir(), "jev-run-cloud-")), transport = globalThis.fetch;
  const original = process.env;
  try {
    const token = randomUUID();
    process.env = { ...original, PATH: `${cwd}:${original.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "library-test", JEV_TEST_ADC: token };
    writeFileSync(join(cwd, "gcloud"), '#!/bin/sh\necho "$JEV_TEST_ADC"\n', { mode: 0o755 });
    writeFileSync(join(cwd, "a.ts"), "/** Returns zero. */\nexport function zero() { return 1; }\n");
    let sent = 0;
    globalThis.fetch = async (url, init) => {
      sent++;
      if (!String(url).startsWith("https://aiplatform.googleapis.com/") || new Headers(init?.headers).get("authorization") !== `Bearer ${token}`) {
        return new Response(null, { status: 403 });
      }
      return Response.json({ answers: { q0: { type: "noul", noul: 0.4 } }, usage: { total_input_tokens: 100, total_output_tokens: 0 } });
    };
    const options = { cwd, rules, paths: ["a.ts"], model: "google-cloud:gemini-decision-2", cachePath: join(cwd, "cache") };
    await assert.rejects(run({ ...options, apiKey: randomUUID() }), /api.key/i);
    const result = await run(options);
    assert.equal(result.stats.missing, 0);
    assert.equal(result.findings.length, 0);
    assert.equal((await run(options)).cachedCount, 1);
    process.env.JEV_LINT_MODEL = options.model;
    const ambient = { ...options, model: null };
    assert.equal((await run(ambient)).cachedCount, 1);
    for (const dryRun of [true, false]) {
      await assert.rejects(run({ ...ambient, apiKey: randomUUID(), dryRun }), /Google Cloud.*API key/i);
    }
    assert.equal(sent, 1);
  } finally {
    process.env = original; globalThis.fetch = transport; rmSync(cwd, { recursive: true, force: true });
  }
});

for (const strictCache of [null, { namespace: "team", repository: "org/repo", endpoint: "global", model: "pinned" }]) {
  await testAsync(`run: explicit Cloud clients sharing a ${strictCache ? "strict" : "regular"} cache keep each project's verdicts`, async () => {
    const { run } = await import("../src/run.ts");
    const { Ledger } = await import("../src/ledger.ts");
    const { CLOUD_CACHE_SCHEMA, readCacheEntry } = await import("../src/cache.ts");
    const cwd = mkdtempSync(join(tmpdir(), "jev-projects-")), restore = stubCloudLogin(cwd);
    try {
      writeFileSync(join(cwd, "a.sql"), "-- name: A :one\nSELECT 1;\n");
      const cachePath = join(cwd, "shared");
      const opts = { cwd, paths: ["a.sql"], rules: [blockRule({ severity: "error" })], cachePath, strictCache };
      const projects: string[] = [];
      const check = (cloudProject: string) => run({ ...opts, client: new Gemini({
        model: "gemini-decision-2", cloudProject, fetch: async url => {
          const project = String(url).match(/\/projects\/([^/]+)\//)?.[1] ?? "";
          projects.push(project);
          return Response.json({ answers: { q0: { type: "noul", noul: project === "project-alpha" ? 0.1 : 0.9 } },
            usage: { total_input_tokens: 10, total_output_tokens: 0 } });
        },
      }) });
      const alpha = await check("project-alpha");
      assert.equal(alpha.stats.missing, 0);
      assert.equal(alpha.stats.reported, 0);
      const bravo = await check("project-bravo");
      assert.ok(blocks(bravo.findings, "error"));
      Ledger.load(cachePath, CLOUD_CACHE_SCHEMA, readCacheEntry).compact();
      for (const [project, expected] of [["project-alpha", alpha], ["project-bravo", bravo]] as const) {
        const warm = await check(project);
        assert.equal(warm.cachedCount, 1);
        assert.deepEqual(warm.findings, expected.findings);
      }
      assert.deepEqual(projects, ["project-alpha", "project-bravo"]);
    } finally { restore(); rmSync(cwd, { recursive: true, force: true }); }
  });
}

await testAsync("run: custom Cloud clients need a project identity to persist verdicts", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-project-"));
  try {
    writeFileSync(join(cwd, "a.sql"), "-- name: A :one\nSELECT 1;\n");
    const client = fakeClient(() => 0.9);
    client.model = "google-cloud:gemini-decision-2";
    const opts = { cwd, paths: ["a.sql"], rules: [blockRule()], client };
    await assert.rejects(run({ ...opts, cachePath: join(cwd, "shared") }), /project/i);
    assert.equal(client.spent.calls, 0);
    assert.equal((await run(opts)).stats.reported, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: `exclude` keeps a path under the roots out of the subjects, and says how many", async () => {
  // This repository's suite was one file, named in the config so that
  // test/fixtures -- planted defects for the cookbook test -- stayed out.
  // Split into a directory, the config names the directory and carves the
  // fixtures out of it. An excluded file is never a subject, for the code
  // rules and the block rules both, and the count is on the result so the
  // carve-out is visible.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-exclude-"));
  try {
    mkdirSync(join(dir, "src/fixtures"), { recursive: true });
    writeFileSync(join(dir, "src/a.ts"), "export function a() {}\n");
    writeFileSync(join(dir, "src/fixtures/planted.ts"), "export function b() {}\n");
    writeFileSync(join(dir, "src/fixtures/q.sql"), "-- name: GetA :one\nselect 1;\n");
    const code = noulRule({ id: "c", language: "TypeScript", rule: { kind: "function_declaration" } });
    const block = noulRule({ id: "q", language: "Text", subject: "block", split: "^-- name: (?<NAME>\\w+)", extensions: ["sql"], rule: undefined });
    const all = await collectSubjects({ rules: [code, block], paths: ["src"], cwd: dir });
    assert.deepEqual(all.subjects.map((s) => s.file).sort(), ["src/a.ts", "src/fixtures/planted.ts", "src/fixtures/q.sql"]);
    const some = await collectSubjects({ rules: [code, block], paths: ["src"], cwd: dir, exclude: ["src/fixtures"] });
    assert.deepEqual(some.subjects.map((s) => s.file), ["src/a.ts"]);
    assert.equal(some.excluded, 2);
    const globbed = await collectSubjects({ rules: [code, block], paths: ["src"], cwd: dir, exclude: ["**/planted.ts", "**/*.sql"] });
    assert.deepEqual(globbed.subjects.map((s) => s.file), ["src/a.ts"], "a glob leaves out what it matches");
    assert.equal(globbed.excluded, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a suppression comment silences a block rule as it does a code rule", async () => {
  // Block subjects come from the text walk, not from ast-grep, so the
  // markers have to be consulted there too, or a markdown document rule
  // judges a file whose `<!-- jev-lint-ignore-file <id> -->` names it.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-ignore-block-"));
  try {
    writeFileSync(join(dir, "a.sql"), "-- jev-lint-ignore-file q\n-- name: GetA :one\nselect 1;\n");
    writeFileSync(join(dir, "b.sql"), "-- jev-lint-ignore-file other\n-- name: GetB :one\nselect 2;\n");
    const block = noulRule({ id: "q", language: "Text", subject: "block", split: "^-- name: (?<NAME>\\w+)", extensions: ["sql"], rule: undefined });
    const { subjects, ignored } = await collectSubjects({ rules: [block], paths: ["."], cwd: dir });
    assert.deepEqual(subjects.map((s) => s.file), ["b.sql"], "only the file whose marker names the rule is left out");
    assert.equal(ignored.subjects, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a rule for a language nobody declared a parser for is dropped, and the run names the language", async () => {
  // The shipped `moonbit` rules load anywhere; they can only be SCANNED
  // where a config names the compiled parser. Handing them to ast-grep
  // without one fails the whole scan, and dropping them without a word
  // would report a language's worth of nothing.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-undeclared-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export function a() {}\n");
    writeFileSync(join(dir, "a.mbt"), "///|\npub fn a() -> Int {\n  1\n}\n");
    const mbt = noulRule({ id: "m", language: "moonbit", rule: { kind: "function_definition" } });
    const ts = noulRule({ id: "t", language: "TypeScript", rule: { kind: "function_declaration" } });
    const { subjects, undeclared } = await collectSubjects({ rules: [mbt, ts], paths: ["."], cwd: dir });
    assert.deepEqual(subjects.map((s) => s.rule.id), ["t"]);
    assert.deepEqual(undeclared, ["moonbit"]);
    // With no file of that language under the paths there is nothing the
    // parser would have been used on, and nothing to tell anyone about:
    // a repository with no MoonBit in it would otherwise carry the notice
    // on every run for a rule its config selected by a bare id.
    rmSync(join(dir, "a.mbt"));
    const noMbt = await collectSubjects({ rules: [mbt, ts], paths: ["."], cwd: dir });
    assert.deepEqual(noMbt.undeclared, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: same rule id in two languages keeps each language's contract", async () => {
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-shared-id-"));
  try {
    writeFileSync(join(dir, "a.ts"), "export function a() {}\n");
    writeFileSync(join(dir, "b.py"), "def b():\n    pass\n");
    const ts = { ...noulRule({ id: "shared", language: "TypeScript", rule: { kind: "function_declaration" }, ask: "TypeScript contract" }), languageDir: "typescript" };
    const py = { ...noulRule({ id: "shared", language: "Python", rule: { kind: "function_definition" }, ask: "Python contract" }), languageDir: "python" };
    const { subjects } = await collectSubjects({ rules: [ts, py], paths: ["."], cwd: dir });
    assert.deepEqual(subjects.map((s) => [s.file, s.rule.languageDir, s.rule.ask]).sort(), [
      ["a.ts", "typescript", "TypeScript contract"],
      ["b.py", "python", "Python contract"],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a replay record preserves each answer's qualified rule identity", async () => {
  const { buildRecord } = await import("../src/run.ts");
  const ts = { ...noulRule({ id: "shared", language: "TypeScript", at: 0.3 }), languageDir: "typescript" };
  const py = { ...noulRule({ id: "shared", language: "Python", at: 0.7 }), languageDir: "python" };
  const subjects = [
    subjectOf({ rule: ts, file: "a.ts", language: "TypeScript" }),
    subjectOf({ rule: py, file: "b.py", language: "Python" }),
  ];
  const result = {
    ...gate(subjects.map((subject) => ({ subject, answer: { kind: "noul" as const, value: 0.5, confidence: null } }))),
    rules: [ts, py], subjects, batches: [], cachedCount: 0, spent: {},
  } as unknown as RunResult;
  const record = buildRecord(result, { arm: null, cutoffs: {}, unsureBelow: null }) as {
    rules: Array<{ languageDir: string }>;
    answers: Array<{ ruleKey: string }>;
  };
  assert.deepEqual(record.rules.map((r) => r.languageDir), ["typescript", "python"]);
  assert.deepEqual(record.answers.map((a) => a.ruleKey), ["typescript/shared", "python/shared"]);
});

await testAsync("run: a paired subject with no related test is dropped and counted, never asked", async () => {
  // A question about tests with no tests in the state is one the state cannot
  // answer; asking it anyway returns whatever the model thinks of untested
  // code in general. Dropping it silently would be the matcher failing
  // silently by another route, so the count is on the result.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-unpaired-"));
  try {
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src/tested.ts"), "export function a() { throw new Error('x'); }\n");
    writeFileSync(join(dir, "src/tested.test.ts"), "import { a } from './tested';\nit('a throws', () => { a(); });\n");
    writeFileSync(join(dir, "src/lonely.ts"), "export function b() { throw new Error('y'); }\n");
    const rule = noulRule({ id: "p", language: "TypeScript", state: "paired", rule: { kind: "function_declaration" } });
    const { subjects, tests, unpaired } = await collectSubjects({ rules: [rule], paths: ["src"], cwd: dir });
    assert.deepEqual(subjects.map((s) => s.file), ["src/tested.ts"]);
    assert.equal(tests!.get("src/tested.ts")!.length, 1);
    assert.deepEqual(unpaired, { subjects: 1, files: ["src/lonely.ts"] });
    // Under another arm the same rule asks about both, and pairs nothing.
    const located = await collectSubjects({ rules: [rule], paths: ["src"], cwd: dir, arm: "located" });
    assert.equal(located.subjects.length, 2, "the test file itself matches too? no: it is not a function_declaration file");
    assert.deepEqual(located.unpaired, { subjects: 0, files: [] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: --explain asks a second question of the findings only, and attaches the label", async () => {
  // jev-review's shape: a cheap screen, then a follow-up classification of
  // what came over the threshold. Here the matcher is the screen and the
  // verdict is the threshold; the follow-up is one choice per finding, sent
  // per batch with the same state, so nothing under the cutoff costs a token.
  const { run } = await import("../src/run.ts");
  const rule = scoreRule({
    id: "r",
    rule: { kind: "function_declaration" },
    explain: { mutates: "It changes state", narrows: "It handles a narrower case" },
  });

  const seen: Array<Record<string, { type: string }>> = [];
  const client = {
    model: "fake",
    servedModel: null,
    spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
    askSplitting: async (_state: unknown, questions: Record<string, { type: string }>) => {
      seen.push(questions);
      const answers: Record<string, unknown> = {};
      let i = 0;
      for (const [id, q] of Object.entries(questions)) {
        answers[id] =
          q.type === "choice"
            ? { type: "choice", choice: "narrows", confidence: 0.7, probabilities: { mutates: 0.3, narrows: 0.7 } }
            : { type: "score", score: i++ % 2 === 0 ? 3 : 1, confidence: 0.9 };
      }
      return { answers, usage: { input_tokens: 1 } };
    },
  };
  const result = await run({ rules: [rule], paths: ["rules/typescript/fn-name-promises/fixtures"], cachePath: null, client, explain: true });
  const verdictRounds = seen.filter((qs) => Object.values(qs).every((q) => q.type === "score"));
  const explainRounds = seen.filter((qs) => Object.values(qs).every((q) => q.type === "choice"));
  assert.ok(verdictRounds.length > 0 && explainRounds.length > 0, "two kinds of request, never mixed");
  assert.equal(
    explainRounds.reduce((n, qs) => n + Object.keys(qs).length, 0),
    result.findings.length,
    "exactly one explain question per reported finding",
  );
  assert.ok(result.findings.length > 0 && result.findings.length < result.all.length, "the fake put only some over the cutoff");
  for (const f of result.findings) assert.deepEqual(f.explanation, { choice: "narrows", confidence: 0.7 });
  for (const f of result.all.filter((f) => !f.reported)) assert.equal(f.explanation, undefined, "nothing under the cutoff is explained");
  // And the explanation reaches every format.
  assert.match(formatPretty(result, { color: false }), /why: narrows \(0\.70\)/);
  assert.match(formatGithub(result), /why: narrows/);
  assert.equal(JSON.parse(formatJson(result)).findings[0].explanation.choice, "narrows");
  // Without the flag nothing is asked twice, whatever the rule declares.
  seen.length = 0;
  const plain = await run({ rules: [rule], paths: ["rules/typescript/fn-name-promises/fixtures"], cachePath: null, client });
  assert.equal(seen.filter((qs) => Object.values(qs).some((q) => q.type === "choice")).length, 0);
  assert.ok(plain.findings.every((f) => f.explanation === undefined));
});

await testAsync("run: an explanation outside the requested labels is discarded without removing its finding", async () => {
  const { run } = await import("../src/run.ts");
  const rule = scoreRule({ rule: { kind: "function_declaration" }, explain: { mutates: "It changes state", narrows: "It handles a narrower case" } });
  const client = fakeClient(() => 3);
  const ask = client.askSplitting;
  client.askSplitting = async (state, questions) => {
    if (Object.values(questions)[0]!.type !== "choice") return ask(state, questions);
    return { answers: Object.fromEntries(Object.keys(questions).map((id) => [id, { type: "choice", choice: "attacker-label", confidence: 1 }])) };
  };
  const result = await run({ rules: [rule], paths: ["rules/typescript/fn-name-promises/fixtures"], cachePath: null, client, explain: true });
  assert.ok(result.findings.length > 0);
  assert.ok(result.findings.every((f) => f.explanation === undefined));
  assert.ok(result.errors?.some((e) => /^explain:/.test(e.error)));
});

await testAsync("run: score validation follows each rule's rubric before caching", async () => {
  const { run } = await import("../src/run.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-score-bounds-")));
  try {
    writeFileSync(join(dir, "a.ts"), "export function f() {}\n");
    const rule = scoreRule({ rule: { kind: "function_declaration" }, levels: ["none", "mild", "moderate", "strong", "certain"], at: 3.5 });
    const cachePath = join(dir, "cache");
    const valid = await run({ rules: [rule], paths: ["a.ts"], cwd: dir, cachePath, client: fakeClient(() => 4) });
    assert.equal(valid.findings[0]!.value, 4, "a custom rubric can exceed the shared 0-3 scale");
    const invalid = await run({ rules: [rule], paths: ["a.ts"], cwd: dir, cachePath, force: true, client: fakeClient(() => 5) });
    assert.equal(invalid.stats.missing, 1);
    const cached = [...Cache.load(cachePath).entries.values()];
    assert.deepEqual(cached.map((entry) => entry.value), [4], "the malformed answer never replaces a usable cached verdict");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: --loose reaches every format as a section of its own, and costs no request", async () => {
  const { run } = await import("../src/run.ts");
  const rule = scoreRule({ id: "r", rule: { kind: "function_declaration" }, at: 2.0 });
  let calls = 0;
  const client = {
    model: "fake",
    servedModel: null,
    spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
    askSplitting: async (_state: unknown, questions: Record<string, unknown>) => {
      calls += 1;
      const answers: Record<string, unknown> = {};
      let i = 0;
      // A spread of answers: some over 2.0, some in [1.0, 2.0), some under.
      for (const id of Object.keys(questions)) answers[id] = { type: "score", score: [2.5, 1.5, 0.5][i++ % 3], confidence: 0.9 };
      return { answers, usage: { input_tokens: 1 } };
    },
  };
  const opts = { rules: [rule], paths: ["rules/typescript/fn-name-promises/fixtures"], cachePath: null, client };
  const loose = await run({ ...opts, loose: Infinity });
  const before = calls;
  const tight = await run(opts);
  assert.equal(calls, before * 2, "the band is a second line on the same answers, not a second request");
  assert.equal(loose.findings.length, tight.findings.length, "findings are identical");
  assert.ok(loose.review.length > 0 && tight.review.length === 0);
  assert.ok(loose.review.every((f) => f.value! >= 1.0 && f.value! < 2.0));
  const pretty = formatPretty(loose, { color: false });
  assert.match(pretty, new RegExp(`${loose.review.length} subject\\(s\\) under a cutoff but over its loose floor`));
  assert.match(formatGithub(loose), /::notice .*loose/);
  const json = JSON.parse(formatJson(loose));
  assert.equal(json.review.length, loose.review.length);
  assert.equal(json.review[0].messageId, "review");
  assert.equal(json.findings.length, loose.findings.length, "and never mixed into the findings");
});

await testAsync("run: block rules take their subjects from text files beside ast-grep's, and located carries the file", async () => {
  const { collectSubjects } = await import("../src/run.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-text-")));
  try {
    mkdirSync(join(dir, "db"));
    writeFileSync(join(dir, "db/users.sql"), "-- name: GetUser :one\nSELECT 1;\n\n-- name: DeleteUser :exec\nDELETE FROM users WHERE id = $1;\n");
    writeFileSync(join(dir, "db/notes.txt"), "-- name: NotSql :one\nignored\n");
    writeFileSync(join(dir, "a.ts"), "export function f() {}\n");
    const block = blockRule({ state: "located" });
    const ordinary = scoreRule({ rule: { kind: "function_declaration" } });
    const { subjects, sources } = await collectSubjects({ rules: [block, ordinary], paths: ["."], cwd: dir });
    const texts = subjects.filter((s) => s.rule.subject === "block");
    assert.equal(texts.length, 2, "two headers in the .sql file; the .txt is not in extensions");
    assert.equal(subjects.filter((s) => s.rule.id === "r").length, 1, "and the ast-grep rule still ran");
    assert.deepEqual(texts.map((s) => s.captured.NAME), ["GetUser", "DeleteUser"]);
    assert.equal(texts[1]!.line, 4);
    assert.equal(texts[0]!.file, "db/users.sql");
    assert.equal(texts[0]!.nodeKind, "block");
    assert.equal(texts[0]!.arm, "located");
    assert.ok(sources.get("db/users.sql")?.includes("DELETE FROM"), "the file is read once for the located state");
    const [batch] = planBatches(texts, { sources });
    assert.ok(String(batch!.state.source).includes("-- name: GetUser"), "located carries the whole file");
    const q = batch!.questions[batch!.subjects[0]!.id!]!;
    assert.deepEqual(q.instructions.matcher_captured, { NAME: "GetUser", KIND: "one" });
    assert.equal(q.instructions.matched_because, undefined, "no loose matcher to caveat");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: commits mode judges a range with the commit rules only, and every format names the commit", async () => {
  const { run } = await import("../src/run.ts");
  const dir = tempRepo([
    { message: "Add cart", files: { "cart.ts": "a\n" } },
    { message: "Remove the cart entirely", files: { "cart.ts": "b\n" } },
  ]);
  try {
    const rule = commitRule();
    const ordinary = scoreRule({ rule: { kind: "function_declaration" } });
    const seen: unknown[] = [];
    const client = {
      model: "fake",
      servedModel: null,
      spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
      askSplitting: async (state: { message?: string }, questions: Record<string, unknown>) => {
        seen.push(state);
        const answers: Record<string, unknown> = {};
        for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: state.message?.startsWith("Remove") ? 0.9 : 0.1 };
        return { answers, usage: { input_tokens: 1 } };
      },
    };
    const result = await run({ rules: [rule, ordinary], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
    assert.equal(result.subjects.length, 2, "two commits, one commit rule; the ordinary rule made no subject");
    assert.equal(seen.length, 2, "one request per commit");
    assert.equal(result.findings.length, 1);
    const [commitFinding] = result.findings;
    assert.match(commitFinding!.file, /^[0-9a-f]{40}$/);
    assert.equal(commitFinding!.line, 1);
    const pretty = formatPretty(result, { color: false });
    assert.match(pretty, new RegExp(`${commitFinding!.file.slice(0, 8)}  "Remove the cart entirely"`), "the commit is named by short sha and subject line");
    assert.match(formatGithub(result), /title=commit-message-describes-diff/);
    assert.equal(JSON.parse(formatJson(result)).findings[0].commit.subject, "Remove the cart entirely");
    // Dry run lists the commits and asks nothing.
    const dry = await run({ rules: [rule], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client, dryRun: true });
    assert.equal(dry.subjects.length, 2);
    assert.equal(seen.length, 2, "nothing more was asked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a split refusal keeps completed findings and caches only those verdicts", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-split-"));
  try {
    writeFileSync(join(cwd, "queries.sql"), "-- name: First :one\nSELECT 1;\n-- name: Second :one\nSELECT 2;\n");
    let requests = 0;
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const names = Object.keys(JSON.parse(String(init?.body)).questions);
      if (names.length > 1) return new Response("max_tokens_exceeded", { status: 400 });
      if (++requests > 1) return new Response(null, { status: 401 });
      return Response.json({ answers: { [names[0]]: { type: "noul", noul: 0.9 } } });
    } });
    const options = { cwd, rules: [blockRule()], paths: ["queries.sql"], cachePath: join(cwd, "cache"), client };
    const result = await run(options);
    assert.equal(client.spent.splits, 1);
    assert.equal(result.findings.length, 1);
    assert.equal(result.stats.missing, 1);
    assert.equal(result.errors?.length, 1);
    assert.match(result.errors![0].error, /401/);
    const next = await run(options);
    assert.equal(next.cachedCount, 1);
    assert.equal(next.findings.length, 1);
    assert.equal(next.stats.missing, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a late split error preserves completed blocking findings and both failures", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-late-split-"));
  try {
    writeFileSync(join(cwd, "changes.sql"), ["A", "B", "C", "D"].map((name, i) => `-- name: ${name} :one\nSELECT ${i};\n`).join(""));
    writeFileSync(join(cwd, "other.sql"), "-- name: Sibling :one\nSELECT 99;\n");
    for (const status of [503, 429, 200]) {
      let dispatch!: () => void;
      const sent = new Promise<void>(resolve => { dispatch = resolve; });
      let pages = 0;
      const client = new Jev({ apiKey: randomUUID(), baseUrl: "https://proxy.example.org", fetch: async (_, init) => {
        const raw = String(init?.body);
        const ids = Object.keys(JSON.parse(raw).questions);
        if (raw.includes("SELECT 99")) {
          await sent;
          return new Response(null, { status: 401 });
        }
        if (ids.length > 1) return new Response("max_tokens_exceeded", { status: 400 });
        if (++pages === 4) {
          dispatch();
          await new Promise<void>(resolve => setImmediate(resolve));
          return new Response("{", { status });
        }
        return Response.json({ answers: { [ids[0]]: { type: "noul", noul: 0.95 } }, usage: { input_tokens: 10 } });
      } });
      const options = { cwd, rules: [blockRule({ severity: "error" })], paths: ["changes.sql", "other.sql"],
        cachePath: join(cwd, `cache-${status}`), client, concurrency: 2 };
      const result = await run(options);
      assert.equal(result.errors?.length, 2);
      assert.ok(result.errors!.some(e => /401/.test(e.error) && e.subjects === 1));
      assert.ok(result.errors!.some(e => (status === 200 ? /JSON/.test(e.error) : e.error.includes(`HTTP ${status}`)) && e.subjects === 1));
      assert.equal(result.stats.reported, 3);
      assert.equal(result.stats.missing, 2);
      assert.ok(blocks(result.findings, "error"));
      assert.equal(result.spent.inputTokens, 30);
      assert.equal(pages, 4);
      assert.equal((await run({ ...options, dryRun: true })).cachedCount, 3);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a split refusal counts unusable and unanswered verdicts together", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-missing-"));
  try {
    writeFileSync(join(cwd, "queries.sql"), ["First", "Second", "Third"].map((name, i) => `-- name: ${name} :one\nSELECT ${i};\n`).join(""));
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const ids = Object.keys(JSON.parse(String(init?.body)).questions);
      if (ids.length === 3) return new Response("max_tokens_exceeded", { status: 400 });
      if (ids.length === 1) return new Response(null, { status: 401 });
      return Response.json({ answers: { [ids[0]]: null, [ids[1]]: { type: "noul", noul: 0.9 } } });
    } });
    const result = await run({ cwd, rules: [blockRule()], paths: ["queries.sql"], cachePath: null, client });
    assert.equal(result.findings.length, 1);
    assert.equal(result.stats.missing, 2);
    assert.equal(result.errors?.[0].subjects, 2);
    assert.match(result.errors![0].error, /401/);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: only a request-local proxy denial leaves queued verdicts available", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-proxy-"));
  try {
    const paths = ["a.ts", "b.ts"];
    for (const path of paths) writeFileSync(join(cwd, path), "export function f() { return 1; }\n");
    const rule = noulRule({ language: "TypeScript", rule: { kind: "function_declaration" }, threshold: 0.7 });
    for (const [status, body, challenge, refused] of [
      [401, "Denied", "", true], [402, "Denied", "", true],
      [403, "Request blocked", "", false], [403, '{"error":"blocked"}', "", false],
      [403, "Denied", 'Basic realm="proxy", error="invalid_token"', false],
      [403, "Denied", 'Bearer error_description="denied, error=invalid_token"', false],
      [403, "Denied", 'Bearer error="insufficient_scope"', true],
      [403, "Denied", 'Bearer error="invalid_token"', true],
      [403, "<html>Denied</html>", 'Basic realm="proxy", Bearer realm="api", error=invalid_token', true],
    ] as const) {
      let sent = 0;
      const client = new Jev({ apiKey: randomUUID(), baseUrl: "https://proxy.example.org",
        beforeSend: async ({ request }) => { if (request === 2) await new Promise<void>(resolve => setImmediate(resolve)); },
        fetch: async (_, init) => {
          if (++sent === 1) return new Response(body, { status,
            headers: challenge ? { "www-authenticate": challenge } : {} });
          const questions = JSON.parse(String(init?.body)).questions;
          return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.9 }])) });
        },
      });
      const result = await run({ cwd, paths, rules: [rule], cachePath: null, client, concurrency: 2 });
      assert.equal(sent, refused ? 1 : 2, challenge);
      assert.equal(result.stats.missing, refused ? 2 : 1);
      assert.equal(result.stats.reported, refused ? 0 : 1);
      assert.equal(result.errors?.length, 1);
      assert.match(result.errors![0].error, new RegExp(String(status)));
      assert.doesNotMatch(result.errors![0].error, /HTML/);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a refusal stops a second batch waiting for permission but not a later run", async () => {
  const { run } = await import("../src/run.ts");
  const rule = scoreRule({ id: "r", rule: { kind: "function_declaration" } });
  for (const Provider of [Jev, Gemini, OpenRouter, Clef]) {
    let sends = 0, waiting = false;
    const controller = new AbortController();
    const client = new Provider({
      apiKey: randomUUID(), accountId: "test", requestIntervalMs: 0, signal: controller.signal, budget: { maxRequests: 2 },
      beforeSend: async ({ request }) => {
        if (request === 2 && !waiting) { waiting = true; await new Promise<void>(() => {}); }
      },
      fetch: async () => { sends++; return new Response(null, { status: 401 }); },
    });
    const options = { rules: [rule], paths: ["rules/typescript/fn-name-promises/fixtures"], cachePath: null, client };
    const timeout = setTimeout(() => controller.abort(), 2000);
    const result = await run({ ...options, concurrency: 2 }).finally(() => clearTimeout(timeout));
    assert.ok(waiting);
    assert.ok(!controller.signal.aborted, `${Provider.name} waited for external cancellation`);
    assert.equal(sends, 1, Provider.name);
    assert.equal(result.errors?.length, 1);
    assert.equal(result.stats.missing, result.subjects.length);
    await run({ ...options, concurrency: 1 });
    assert.equal(sends, 2, "the same client can be used for a new run");
  }
});

await testAsync("run: an auth error stops the run instead of failing every batch and every pass", async () => {
  // A key that does not work on the first batch does not work on the other
  // twenty-two, or on the next two passes. Sending them anyway is 69 failed
  // requests for one cause, a wall of identical error rows, and -- with
  // retries and backoff -- minutes of waiting for nothing. The subjects still
  // come back without a verdict, and the one error is still reported.
  const { run } = await import("../src/run.ts");
  const rule = scoreRule({ id: "r", rule: { kind: "function_declaration" } });
  let calls = 0;
  const client = {
    model: "fake",
    servedModel: null,
    spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
    askSplitting: async () => {
      calls += 1;
      throw new JevError("HTTP 402: no credits", { status: 402, kind: "auth" });
    },
  };
  const result = await run({
    rules: [rule],
    paths: ["rules/typescript/fn-name-promises/fixtures"],
    cachePath: null,
    retry: 3,
    concurrency: 1,
    client,
  });
  assert.ok(result.subjects.length > 3, "the cases must produce several batches");
  assert.equal(calls, 1, "one refusal is enough; nothing after it should be sent");
  assert.equal(result.errors?.length, 1, "and reported once, not once per batch");
  assert.match(result.errors![0]!.error, /402/);
  assert.equal(result.stats.missing, result.subjects.length, "every subject is missing, none is clean");
});

await testAsync("end to end: every shipped rule finds subjects in its own evals, and every labelled case is one", async () => {
  // The one test that touches ast-grep over the shipped rules. It asserts
  // the MATCHING and the plumbing, never a verdict: no request is made, so
  // there is no answer to assert. That the rules separate their classes is
  // what `jev-lint eval` measures, against each rule's evals/baseline.json.
  const { collectSubjects } = await import("../src/run.ts");
  const { rules: everyRule } = loadRules(["rules"]);
  // A rule for a grammar ast-grep does not have built in cannot be scanned
  // here: its parser is a library the reader of this suite compiles, not
  // something the repository carries. Those rules and their fixtures are
  // left out, and the set is asserted so the exclusion cannot widen in
  // silence. What checks them is `jev-lint eval` against their baselines.
  const needParser = undeclared(everyRule, {});
  assert.deepEqual(needParser, Object.keys(SHIPPED_CUSTOM_LANGUAGES));
  const rules = everyRule.filter((r) => !r.languages.some((l) => needParser.includes(l)));
  const { paths: everyPath, labels: everyLabel } = evalCorpus(["rules"]);
  const paths = everyPath.filter((p) => !needParser.some((l) => p.includes(`${sep}${l}${sep}`)));
  const labels = Object.fromEntries(Object.entries(everyLabel).filter(([f]) => !needParser.some((l) => f.includes(`${sep}${l}${sep}`))));
  assert.ok(paths.length >= 15, `expected a cases directory per rule, got ${paths.length}`);
  const { subjects: fromFiles } = await collectSubjects({ rules, paths });
  // A commit suite's fixtures are patches, judged as commits of a throwaway
  // repository and named by their patch files.
  const fromPatches = paths.filter((p) => p.includes(`${sep}git${sep}`) || p.includes("/git/")).flatMap((p) => commitFixtureSubjects(rules, p));
  const subjects = [...fromFiles, ...fromPatches];
  assert.ok(subjects.length > 50, `expected the evals to produce subjects, got ${subjects.length}`);

  const byRule = new Map();
  for (const s of subjects) byRule.set(s.rule.id, (byRule.get(s.rule.id) ?? 0) + 1);
  for (const r of rules) {
    assert.ok(byRule.get(r.id) > 0, `${r.id} matched nothing in its evals`);
  }
  // A label that no subject sits on is a label about nothing -- a line that
  // moved, or a case the matcher does not reach -- and it would silently
  // count as a miss or as nothing at all.
  const at = new Set(subjects.map((s) => `${s.rule.id}\u0000${s.file}\u0000${s.line}`));
  const orphans: string[] = [];
  for (const [file, list] of Object.entries(labels)) {
    if (file.startsWith("$") || !Array.isArray(list)) continue;
    for (const l of list) {
      if (!l.rule) continue;
      const w = l.window ?? 3;
      const hit = [...at].some((k) => {
        const [rule, f, line] = k.split("\u0000");
        return rule === l.rule && f === file && Math.abs(Number(line) - l.line) <= w;
      });
      if (!hit) orphans.push(`${file}:${l.line} ${l.rule}`);
    }
  }
  assert.deepEqual(orphans, [], "every label must sit on a subject its rule produces");

  // The naming rules only work if the matcher hands over the captured name.
  const named = subjects.filter((s) => Object.keys(s.captured ?? {}).length > 0);
  assert.ok(named.length > 20, "captures should reach most naming subjects");

  // A file subject is one per file and carries an outline, not source.
  const fileSubjects = subjects.filter((s) => s.rule.subject === "file");
  assert.ok(fileSubjects.length >= 8);
  assert.ok(fileSubjects.every((s) => s.isOutline && s.text.startsWith("path: ")));
});

await testAsync("end to end: every cookbook recipe loads and matches its fixture", async () => {
  // The cookbook is the part of the plugin a reader copies from, so a recipe
  // that does not load, or names a node kind the grammar does not have, is a
  // shipped defect. Every ```yaml block in it is written to a temp dir, loaded
  // as a rule file, and run over test/fixtures/cookbook, which holds one
  // instance of each shape. A fragment that is not a whole rule is fenced
  // ```yml in the cookbook, precisely so this picks up the complete ones only.
  const { collectSubjects } = await import("../src/run.ts");
  const md = readFileSync("skills/jev-lint/references/cookbook.md", "utf8");
  const blocks = [...md.matchAll(/```yaml\n([\s\S]*?)```/g)].map((m) => m[1]!);
  assert.ok(blocks.length >= 8, `expected the cookbook to hold recipes, found ${blocks.length} yaml blocks`);
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cookbook-"));
  try {
    blocks.forEach((b, i) => writeFileSync(join(dir, `recipe-${i}.yml`), b));
    const { rules, errors } = loadRules([dir]);
    assert.deepEqual(errors, [], "every recipe must load");
    const { subjects } = await collectSubjects({ rules, paths: ["test/fixtures/cookbook"] });
    const byRule = new Map<string, number>();
    for (const s of subjects) byRule.set(s.rule.id, (byRule.get(s.rule.id) ?? 0) + 1);
    for (const r of rules) {
      assert.ok((byRule.get(r.id) ?? 0) > 0, `cookbook recipe ${r.id} matched nothing in the fixture`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("end to end: a statement inside a test callback promotes to the test, named by its title", async () => {
  // A `test("...", () => { ... })` body is an arrow function passed to a call:
  // no declarator names it, so it was not a container, and a `subject:
  // enclosing` rule matching a statement inside it could promote to nothing.
  // The model then judged one line and its comment -- which is why the
  // comment-describes-block rule read every test preamble in this repository
  // as a false claim about the first `const` under it. The test call is a
  // container now, named by its title, with role `test`.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-test-"));
  try {
    writeFileSync(
      join(dir, "a.test.ts"),
      [
        'import { test, expect } from "vitest";',
        "",
        'test("keeps the order", () => {',
        "  // Sorting must not touch the input: a later test",
        "  // relies on the original order.",
        "  const before = [3, 1, 2];",
        "  expect(sort(before)).toEqual([1, 2, 3]);",
        "});",
        "",
        'describe("group", () => {',
        '  it("nested", async () => {',
        "    // Nested too.",
        "    const x = await load();",
        "    expect(x).toBe(1);",
        "  });",
        "});",
      ].join("\n"),
    );
    const rule = scoreRule({
      id: "b",
      subject: "enclosing",
      rule: { kind: "lexical_declaration", follows: { kind: "comment", pattern: "$DOC" } },
    });
    const { subjects, symbols } = await collectSubjects({ rules: [rule], paths: [dir] });
    assert.equal(subjects.length, 2);
    const [outer, inner] = subjects.sort((a, b) => a.line - b.line);
    assert.equal(outer!.promoted, true);
    assert.equal(outer!.nodeKind, "test");
    assert.ok(outer!.text.startsWith('test("keeps the order"'), "promoted to the whole test call, title included");
    assert.ok(outer!.text.includes("expect(sort(before))"), "the whole body, not the one statement");
    assert.ok(inner!.text.startsWith('it("nested"'), "the narrowest container wins: the it, not the describe");
    assert.ok(!inner!.text.includes("keeps the order"));
    // And the captured comment is the whole comment, not its last line.
    assert.equal(outer!.captured.DOC, "// Sorting must not touch the input: a later test\n// relies on the original order.");
    const entry = [...symbols.values()][0]!;
    assert.ok(entry.symbols.some((s) => s.role === "test" && s.name === "keeps the order" && s.isTest));
    assert.ok(entry.symbols.some((s) => s.role === "suite" && s.name === "group"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("end to end: overlapping grammars produce one subject per node", async () => {
  // `.js` and `.mjs` are claimed by BOTH the JavaScript and Jsx grammars, so a
  // rule listing them matched every node twice and reported every finding
  // twice. Found by running this tool on its own source.
  const { collectSubjects } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-test-"));
  try {
    // `.mjs` deliberately: the whole point is that this extension is claimed by
    // BOTH the JavaScript and Jsx grammars. A `.ts` file is claimed by
    // TypeScript alone and would match once, testing nothing.
    writeFileSync(join(dir, "a.mjs"), 'test("one", () => {});\ntest("two", () => {});\n');
    const rule = normalizeRule({
      id: "dup",
      languages: ["JavaScript", "Jsx"],
      kind: "noul",
      rule: { pattern: "test($T, $B)" },
      ask: "a",
      criteria: { true: "y", false: "n" },
    }).rule!;
    const { subjects, duplicateGrammars } = await collectSubjects({
      rules: [rule],
      paths: [dir],
    });
    assert.equal(subjects.length, 2, "two calls, two subjects, not four");
    assert.equal(duplicateGrammars, 2, "the duplicates should be counted, not merely dropped");
    // Two distinct nodes must survive; dedupe must key on the range, not the file.
    assert.equal(new Set(subjects.map((s) => s.line)).size, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// The attribution pass over a `subject: change` finding: the fixture repo
// below has one commit, one AGENTS.md with
// two top-level bullets (two directives, `splitDirectives` puts the first at
// line 3), a `package.json` that adds the dependency the first bullet
// forbids. A directive question is told apart from the verdict question by
// `"instruction" in q.instructions`, which only the per-directive question
// (built in `attributeFindings`) carries.
const AGENTS_MD = "# Rules\n\n- Never add a dependency on left-pad.\n- Keep the changelog updated.\n";
const changeFixture = () =>
  tempRepo([
    {
      message: "Add left-pad dependency",
      files: { "AGENTS.md": AGENTS_MD, "package.json": '{"dependencies":{"left-pad":"^1.0.0"}}\n' },
    },
  ]);
const isDirectiveQuestion = (q: { instructions: Record<string, unknown> }) => "instruction" in q.instructions;

await testAsync("run: a change finding names the one instruction that clears the cutoff", async () => {
  const { run } = await import("../src/run.ts");
  const dir = changeFixture();
  try {
    const rule = changeRule();
    const seen: Array<Record<string, { instructions: Record<string, unknown> }>> = [];
    const client = {
      model: "fake",
      servedModel: null,
      spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
      askSplitting: async (_state: unknown, questions: Record<string, { instructions: Record<string, unknown> }>) => {
        seen.push(questions);
        const answers: Record<string, unknown> = {};
        for (const [id, q] of Object.entries(questions)) {
          answers[id] = {
            type: "noul",
            // The verdict question always answers high; of the two
            // directives only the one about the dependency does.
            noul: isDirectiveQuestion(q) ? (String(q.instructions.body).includes("left-pad") ? 0.9 : 0.1) : 0.9,
          };
        }
        return { answers, usage: { input_tokens: 1 } };
      },
    };
    const result = await run({ rules: [rule], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
    assert.equal(result.findings.length, 1);
    const [finding] = result.findings;
    assert.equal(finding!.violates?.length, 1);
    assert.equal(finding!.violates![0]!.file, "AGENTS.md");
    assert.equal(finding!.violates![0]!.line, 3);
    assert.match(finding!.violates![0]!.body, /left-pad/);
    // One attribution round, one question per directive -- beside the
    // verdict round, not instead of it.
    const attributionRounds = seen.filter((qs) => Object.values(qs).some(isDirectiveQuestion));
    assert.equal(attributionRounds.length, 1);
    assert.equal(Object.keys(attributionRounds[0]!).length, 2, "one noul question per directive");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a change finding no directive accounts for is retracted, not printed", async () => {
  const { run } = await import("../src/run.ts");
  const dir = changeFixture();
  try {
    const rule = changeRule();
    const client = {
      model: "fake",
      servedModel: null,
      spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
      askSplitting: async (_state: unknown, questions: Record<string, { instructions: Record<string, unknown> }>) => {
        const answers: Record<string, unknown> = {};
        // Every directive answers low, however high the verdict itself was.
        for (const [id, q] of Object.entries(questions)) {
          answers[id] = { type: "noul", noul: isDirectiveQuestion(q) ? 0.1 : 0.9 };
        }
        return { answers, usage: { input_tokens: 1 } };
      },
    };
    const result = await run({ rules: [rule], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
    assert.deepEqual(result.findings, []);
    assert.equal(result.stats.reported, 0);
    // The same run, `--loose`: the retracted finding is listed for a reader,
    // never counted -- see gate.ts's `review` band.
    const loose = await run({ rules: [rule], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client, loose: Infinity });
    assert.equal(loose.review.length, 1);
    assert.equal(loose.review[0]!.messageId, "review");
    assert.equal(loose.review[0]!.violates, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const phase of ["attribute", "explain"]) {
  await testAsync(`run: a split ${phase} refusal reports the cause once and preserves completed results`, async () => {
    const { run } = await import("../src/run.ts");
    const cwd = changeFixture();
    try {
      const rules = ["first", "second"].map(id => phase === "attribute" ? changeRule({ id })
        : commitRule({ id, explain: { a: "Unsupported", b: "Overstated" } }));
      let pages = 0;
      const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
        const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
        const ids = Object.keys(questions), first = questions[ids[0]];
        if (first.type !== "choice" && !isDirectiveQuestion(first)) {
          return Response.json({ answers: Object.fromEntries(ids.map(id => [id, { type: "noul", noul: 0.9 }])) });
        }
        if (ids.length > (phase === "attribute" ? 2 : 1)) return new Response("max_tokens_exceeded", { status: 400 });
        if (++pages > 1) return new Response(null, { status: 401 });
        const answer = phase === "attribute" ? { type: "noul", noul: 0.1 } : { type: "choice", choice: "a", confidence: 1 };
        return Response.json({ answers: Object.fromEntries(ids.map(id => [id, answer])) });
      } });
      const result = await run({ cwd, client, rules, paths: [], commits: { range: "HEAD" }, explain: true, cachePath: null });
      assert.equal(pages, 2);
      assert.equal(result.findings.length, phase === "attribute" ? 1 : 2);
      if (phase === "explain") assert.equal(result.findings.filter(f => f.explanation?.choice === "a").length, 1);
      assert.equal(result.errors?.length, 1);
      assert.match(result.errors![0].error, new RegExp(phase + ":.*401"));
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

await testAsync("run: concurrent explanation refusals report one cause and keep unrelated errors", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-explain-"));
  try {
    for (let i = 0; i < 3; i++) writeFileSync(join(cwd, i + ".sql"), `-- name: Query :one\nSELECT ${i};\n`);
    let explanations = 0;
    const client = new Jev({ apiKey: randomUUID(), retries: 0, fetch: async (_, init) => {
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      if (Object.values(questions)[0].type === "choice") return new Response(null, { status: ++explanations === 1 ? 503 : 401 });
      return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.9 }])) });
    } });
    const rule = blockRule({ explain: { a: "Unsupported", b: "Overstated" } });
    const result = await run({ cwd, client, rules: [rule], paths: ["."], group: "file", explain: true, cachePath: null });
    assert.equal(result.findings.length, 3);
    assert.equal(result.errors?.filter(e => /503/.test(e.error)).length, 1);
    assert.equal(result.errors?.filter(e => /401/.test(e.error)).length, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a refused explanation cannot turn an unsupported change into a violation", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      if (Object.values(questions).some(q => q.type === "choice")) return new Response(null, { status: 401 });
      const answers = Object.fromEntries(Object.entries(questions).map(([id, q]) =>
        [id, { type: "noul", noul: isDirectiveQuestion(q) ? 0.1 : 0.9 }]));
      return Response.json({ answers });
    } });
    const rules = [changeRule(), commitRule({ explain: { a: "Unsupported", b: "Overstated" } })];
    const result = await run({ cwd, client, rules, paths: [], commits: { range: "HEAD" }, explain: true, cachePath: null });
    assert.ok(result.errors?.some(e => /explain:.*401/.test(e.error)));
    assert.deepEqual(result.findings.map(f => f.rule), [rules[1].id]);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a request-local proxy failure leaves later directive attribution available", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    let attributed = false;
    const client = new Jev({ apiKey: randomUUID(), baseUrl: "https://proxy.example.org", fetch: async (_, init) => {
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      if (Object.values(questions).some(q => "message" in q.instructions)) {
        return new Response(new ReadableStream({ start(controller) { controller.error(new Error("interrupted")); } }),
          { status: 403, headers: { "content-type": "application/json" } });
      }
      const answers = Object.fromEntries(Object.entries(questions).map(([id, q]) => {
        const directive = isDirectiveQuestion(q);
        if (directive) attributed = true;
        return [id, { type: "noul", noul: directive ? 0.1 : 0.9 }];
      }));
      return Response.json({ answers });
    } });
    const result = await run({ cwd, client, rules: [changeRule(), commitRule()], paths: [], commits: { range: "HEAD" }, cachePath: null });
    assert.ok(attributed);
    assert.equal(result.stats.missing, 1);
    assert.equal(result.stats.reported, 0);
    assert.ok(result.errors?.some(e => /403/.test(e.error)));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: an ordinary Jev proxy cache hit uses the whole change until a forced instruction check", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    let sends = 0, refused = true;
    const client = new Jev({ apiKey: randomUUID(), baseUrl: "https://proxy.example.org", fetch: async (_, init) => {
      sends++;
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      const directive = isDirectiveQuestion(Object.values(questions)[0]);
      if (directive && refused) return new Response(null, { status: 401 });
      const answers = Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: directive ? 0.1 : 0.9 }]));
      return Response.json({ answers });
    } });
    const options = { cwd, client, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
      cachePath: join(cwd, "verdicts") };
    const interrupted = await run(options);
    assert.equal(interrupted.stats.advisories, 1);
    const sent = sends;
    refused = false;
    const cached = await run(options);
    assert.equal(cached.cachedCount, 1);
    assert.equal(sends, sent);
    assert.ok(blocks(cached.findings, "error"));
    const refreshed = await run({ ...options, force: true });
    assert.equal(refreshed.stats.reported, 0);
    assert.equal(refreshed.stats.missing, 0);
    assert.equal(refreshed.errors?.length, 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const scenario of ["missing", "confirmed", "cached"] as const) {
  await testAsync(`run: a refused explanation leaves only confirmed instruction violations blocking (${scenario})`, async () => {
    const { run, buildRecord } = await import("../src/run.ts");
    const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
    const { parseArgs } = await import("../src/cli/args.ts");
    const cwd = changeFixture();
    try {
      const change = changeRule({ severity: "error" });
      const message = commitRule({ severity: "info", explain: { a: "Unsupported", b: "Overstated" } });
      let checks = 0, explanations = 0;
      const client = new Jev({ apiKey: randomUUID(), baseUrl: "https://proxy.example.org", fetch: async (_, init) => {
        const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
        const [id, q] = Object.entries(questions)[0];
        if (q.type === "choice") {
          explanations++;
          return new Response(null, { status: 403, headers: { "www-authenticate": 'Bearer error="invalid_token"' } });
        }
        if (isDirectiveQuestion(q)) {
          checks++;
          return Response.json({ answers: { [id]: { type: "noul", noul: scenario === "confirmed" ? 0.9 : 0.1 } } });
        }
        return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(key => [key, { type: "noul", noul: 0.9 }])) });
      } });
      const options = { cwd, client, paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, scenario) };
      if (scenario === "cached") await run({ ...options, rules: [change] });
      const result = await run({ ...options, rules: [change, message], explain: true });
      const confirmed = scenario === "confirmed";
      assert.equal(checks, 1);
      assert.equal(explanations, 1);
      assert.equal(result.cachedCount, scenario === "cached" ? 1 : 0);
      assert.equal(blocks(result.findings, "error"), confirmed, scenario);
      assert.equal(result.stats.advisories ?? 0, confirmed ? 0 : 1);
      const path = join(cwd, "replay.json");
      writeFileSync(path, JSON.stringify(buildRecord(result, { arm: null, cutoffs: {}, unsureBelow: null })));
      const opts = parseArgs([path, "--no-config", "--json", "--fail-on", "error"], { color: false });
      assert.equal(cmdReplay(opts, () => {}, () => {}), confirmed ? 1 : 3);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

for (const route of ["native", "proxy"]) await testAsync(`run: explicit ${route} refusals during attribution stop pending checks and explanations`, async () => {
  const { run, buildRecord } = await import("../src/run.ts");
  const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
  const { parseArgs } = await import("../src/cli/args.ts");
  const cwd = tempRepo([
    { message: "First", files: { "AGENTS.md": AGENTS_MD, "a.ts": "export const a = 1;" } },
    { message: "Second", files: { "b.ts": "export const b = 2;" } },
  ]);
  try {
    for (const status of [403, 401, 402]) {
      let checks = 0, explanations = 0;
      const client = new Jev({
        apiKey: randomUUID(), baseUrl: route === "proxy" ? "https://proxy.example.org" : DEFAULT_BASE_URL,
        beforeSend: async ({ request }) => {
          if (request === 4) await new Promise<void>(resolve => setImmediate(resolve));
        },
        fetch: async (_, init) => {
          const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
          const q = Object.values(questions)[0];
          if (q.type === "choice") explanations++;
          if (isDirectiveQuestion(q) && ++checks === 1) return new Response("Denied", { status,
            headers: status === 403 ? { "www-authenticate": 'Bearer error="invalid_token"' } : {} });
          return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.9 }])) });
        },
      });
      const rules = [changeRule({ severity: "error", explain: { a: "Unsupported", b: "Overstated" } })];
      const result = await run({ cwd, client, rules, paths: [], commits: { range: "HEAD" }, explain: true });
      assert.equal(checks, 1);
      assert.equal(explanations, 0);
      assert.equal(result.errors?.length, 1);
      assert.equal(result.stats.advisories, 2);
      assert.ok(!blocks(result.findings, "error"));
      const path = join(cwd, "run.json");
      writeFileSync(path, JSON.stringify(buildRecord(result, { arm: null, cutoffs: {}, unsureBelow: null })));
      const opts = parseArgs([path, "--no-config", "--json"], { color: false });
      assert.equal(cmdReplay(opts, () => {}, () => {}), 3);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: overlapping proxy failures leave the same changes unconfirmed in either response order", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = tempRepo([
    { message: "First", files: { "AGENTS.md": AGENTS_MD, "a.ts": "export const a = 1;" } },
    { message: "Second", files: { "b.ts": "export const b = 2;" } },
  ]);
  try {
    for (const refusedFirst of [false, true]) {
      let checks = 0, ready!: () => void;
      const bothSent = new Promise<void>(resolve => { ready = resolve; });
      const client = new Jev({
        apiKey: randomUUID(), baseUrl: "https://proxy.example.org", retries: 0,
        fetch: async (_, init) => {
          const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
          if (!isDirectiveQuestion(Object.values(questions)[0])) {
            return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.9 }])) });
          }
          const refused = ++checks === 1;
          if (checks === 2) ready();
          await bothSent;
          if (refused !== refusedFirst) await new Promise<void>(resolve => setImmediate(resolve));
          return refused ? new Response(null, { status: 403, headers: { "www-authenticate": 'Bearer error="invalid_token"' } })
            : new Response(null, { status: 503 });
        },
      });
      const result = await run({ cwd, client, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" } });
      assert.equal(result.errors?.length, 2);
      assert.equal(result.stats.advisories, 2);
      assert.ok(!blocks(result.findings, "error"));
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: an initial Jev refusal leaves a separate unconfirmed change nonblocking", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    let checks = 0;
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      const q = Object.values(questions)[0]!;
      if ("message" in q.instructions) {
        await new Promise<void>(resolve => setImmediate(resolve));
        return new Response(null, { status: 401 });
      }
      if (isDirectiveQuestion(q)) checks++;
      return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.95 }])) });
    } });
    const rules = [changeRule({ severity: "error" }), commitRule()];
    const options = { cwd, client, rules, paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "verdicts"), concurrency: 2 };
    const result = await run(options);
    assert.equal(result.errors?.length, 1);
    assert.match(result.errors![0].error, /401/);
    assert.equal(checks, 0);
    assert.equal(result.findings.length, 1);
    assert.equal(blocks(result.findings, "error"), false);
    assert.match(result.findings[0]!.nextCheck!, /instruction check is incomplete/);
    assert.doesNotMatch(result.findings[0]!.nextCheck!, /Google Cloud/);
    const { buildRecord } = await import("../src/run.ts");
    const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
    const { parseArgs } = await import("../src/cli/args.ts");
    const record = buildRecord(result, { arm: null, cutoffs: {}, unsureBelow: null });
    const path = join(cwd, "run.json");
    writeFileSync(path, JSON.stringify(record));
    const opts = parseArgs([path, "--no-config", "--json"], { color: false });
    assert.equal(cmdReplay(opts, () => {}, () => {}), 3);
    const cached = await run(options);
    assert.equal(cached.cachedCount, 1);
    assert.equal(blocks(cached.findings, "error"), false);
    assert.equal(checks, 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a refusal still lets an empty instruction list retract a change finding", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = tempRepo([{ message: "Add a module", files: { "AGENTS.md": "# Rules\n", "a.ts": "export const a = 1;\n" } }]);
  try {
    const client = new Jev({ apiKey: randomUUID(), fetch: async (_, init) => {
      const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
      if (Object.values(questions).some(q => "message" in q.instructions)) return new Response(null, { status: 401 });
      return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id => [id, { type: "noul", noul: 0.9 }])) });
    } });
    const result = await run({ cwd, client, rules: [changeRule(), commitRule()], paths: [], commits: { range: "HEAD" }, cachePath: null, concurrency: 2 });
    assert.equal(result.stats.missing, 1);
    assert.equal(result.stats.reported, 0);
    assert.equal(result.errors?.length, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: Cloud keeps a confirmed instruction when the next page exhausts its retries", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  const restore = stubCloudLogin(cwd);
  try {
    let recover = false;
    const checked: string[] = [];
    const client = new Gemini({ cloudProject: "lint-project", model: "gemini-decision-2", retries: 1,
      fetch: async (_, init) => {
        const { questions } = JSON.parse(String(init?.body));
        if (Object.keys(questions).length > 1) return new Response("max_tokens_exceeded", { status: 400 });
        const body = JSON.parse(questions.q0.instructions).body;
        if (body) checked.push(body);
        const last = body?.includes("changelog");
        if (last && !recover) return new Response(null, { status: 503, headers: { "retry-after": "0" } });
        return Response.json({ answers: { q0: { type: "noul", noul: last ? 0.1 : 0.9 } },
          usage: { total_input_tokens: 10, total_output_tokens: 0 } });
      },
    });
    const options = { cwd, client, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
      cachePath: join(cwd, "verdicts") };
    const first = await run(options);
    assert.match(first.errors![0].error, /503/);
    assert.ok(!first.credentialRefused);
    assert.equal(checked.filter(s => s.includes("changelog")).length, 2);
    assert.ok(blocks(first.findings, "error"));
    assert.match(first.findings[0]!.violates![0].body, /left-pad/);
    recover = true;
    checked.length = 0;
    const resumed = await run(options);
    assert.ok(blocks(resumed.findings, "error"));
    assert.equal(resumed.errors?.length, 0);
    assert.equal(checked.length, 1);
    assert.match(checked[0]!, /changelog/);
    await run(options);
    assert.equal(checked.length, 1);
  } finally { restore(); rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: Cloud replay rechecks every repeated change under the instructions in force at that commit", async () => {
  const { run, buildRecord } = await import("../src/run.ts");
  const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
  const { parseArgs } = await import("../src/cli/args.ts");
  for (const revised of [false, true]) {
    const original = { "AGENTS.md": "Keep the changelog updated.\n", "a.ts": "export const a = 0;\n" };
    const update = { "a.ts": "export const a = 1;\n" };
    const cwd = tempRepo([
      { message: "Initial", files: original },
      { message: "Update", files: update },
      { message: "Revert", files: revised ? { ...original, "AGENTS.md": "Preserve the public API.\n" } : original },
      { message: "Reapply", files: update },
    ]);
    try {
      const client = fakeClient(q => String(q.body).includes("public API") ? 0.1 : 0.6);
      client.model = "google-cloud:gemini-decision-2@lint-project";
      const rule = changeRule({ severity: "error", at: 0.8 });
      const opts = { cwd, rules: [rule], paths: [], commits: { range: "HEAD~3..HEAD" },
        cachePath: join(cwd, "verdicts"), recordInstructions: true, client };
      const cold = await run(opts);
      assert.equal(cold.stats.subjects, 3);
      assert.equal(cold.stats.reported, 0);
      assert.equal(cold.errors?.length, 0);
      const path = join(cwd, "record.json");
      writeFileSync(path, JSON.stringify(buildRecord(cold, { arm: null, cutoffs: {}, unsureBelow: null })));
      const args = parseArgs([path, "--json", "--at", `${rule.id}=0.5`], { color: false });
      let json = "";
      assert.equal(cmdReplay(args, s => { json += s; }, () => {}), 1);
      const replay = JSON.parse(json);
      assert.equal(replay.stats.missing, 0);
      assert.equal(replay.stats.reported, revised ? 1 : 3);
      const count = revised ? 3 : 2;
      assert.equal(client.asked.length, 2 * count);
      const warm = await run({ ...opts, cutoffs: { [rule.id]: 0.5 } });
      assert.equal(warm.stats.reported, replay.stats.reported);
      assert.equal(warm.cachedCount, 3);
      assert.equal(client.asked.length, 2 * count);
      const fresh = await run({ ...opts, force: true, cutoffs: { [rule.id]: 0.5 } });
      assert.equal(fresh.stats.reported, replay.stats.reported);
      assert.ok(fresh.findings.every(f => f.violates?.length === 1));
      assert.equal(client.asked.length, 4 * count);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  }
});

await testAsync("run: Cloud keeps confirmed instructions when an unrelated change rule is added or reordered", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const a = changeRule({ id: "first", severity: "error" });
    const b = changeRule({ id: "second", severity: "error" });
    const prime = fakeClient(() => 0.9);
    const denied = fakeClient(() => { throw new JevError("denied", { kind: "auth" }); });
    prime.model = denied.model = "google-cloud:gemini-decision-2@lint-project";
    const opts = { cwd, paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "cache") };
    const original = await run({ ...opts, rules: [a], client: prime });
    assert.ok(blocks(original.findings, "error"));
    for (const rules of [[a, b], [b, a]]) {
      const result = await run({ ...opts, rules, client: denied });
      assert.ok(result.credentialRefused);
      assert.equal(result.cachedCount, 1);
      assert.ok(blocks(result.findings, "error"));
      assert.deepEqual(result.findings, original.findings);
    }
    const changed = changeRule({ id: a.id, ask: "Does this diff break a test requirement?", severity: "error" });
    const result = await run({ ...opts, rules: [changed], client: denied });
    assert.equal(result.cachedCount, 0);
    assert.equal(result.stats.missing, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: identical Cloud questions respect each qualified rule's instruction cutoff", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const rule = changeRule({ severity: "error" });
    const first = { ...rule, languageDir: "first" }, second = { ...rule, languageDir: "second" };
    const client = fakeClient(q => q.instruction ? 0.6 : 0.95);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const opts = { cwd, paths: [], commits: { range: "HEAD" }, client, cachePath: join(cwd, "cache"),
      cutoffs: { [`first/${rule.id}`]: 0.5, [`second/${rule.id}`]: 0.8 } };
    for (const rules of [[first, second], [second, first]]) {
      const result = await run({ ...opts, rules });
      assert.deepEqual(result.findings.map(f => f.ruleKey), [`first/${rule.id}`]);
      assert.equal(result.findings[0]?.violates?.length, 2);
      assert.equal(result.stats.missing, 0);
      assert.equal(client.asked.length, 3);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

function pauseRequests(client: ReturnType<typeof fakeClient>) {
  let start!: () => void, release!: () => void;
  const dispatched = new Promise<void>(resolve => { start = resolve; });
  const delay = new Promise<void>(resolve => { release = resolve; });
  const send = client.askSplitting;
  client.askSplitting = async (...args) => { start(); await delay; return send(...args); };
  return { dispatched, release };
}

await testAsync("run: the first forced Cloud verdict wins over a delayed cold lookup", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const cloud = "google-cloud:gemini-decision-2@lint-project";
    const slow = fakeClient(() => 0.1), fast = fakeClient(() => 0.9);
    slow.model = fast.model = cloud;
    const opts = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
      cachePath: join(cwd, "cache") };
    const { dispatched, release } = pauseRequests(slow);
    const older = run({ ...opts, client: slow });
    await Promise.race([dispatched, older.then(() => assert.fail("missing cold lookup"))]);
    try {
      assert.ok(blocks((await run({ ...opts, client: fast, force: true })).findings, "error"));
    } finally { release(); }
    assert.equal((await older).stats.reported, 0);
    const offline = fakeClient(() => { throw new Error("unexpected submission"); });
    offline.model = cloud;
    const warm = await run({ ...opts, client: offline });
    assert.equal(warm.cachedCount, 1);
    assert.equal(offline.spent.calls, 0);
    assert.ok(blocks(warm.findings, "error"));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const recorded of [false, true]) {
  const mode = recorded ? "recorded" : "ordinary";
  await testAsync(`run: a late ${mode} cold Cloud verdict preserves a confirmed blocker`, async () => {
    const { run } = await import("../src/run.ts");
    const { Ledger } = await import("../src/ledger.ts");
    const { CLOUD_CACHE_SCHEMA, readCacheEntry } = await import("../src/cache.ts");
    const cwd = changeFixture();
    try {
      const opts = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
        cachePath: join(cwd, "cache") };
      const slow = fakeClient(q => q.instruction && String(q.body).includes("left-pad") ? Number.NaN : 0.1);
      const fast = fakeClient(q => q.instruction && String(q.body).includes("changelog") ? 0.1 : 0.9);
      const offline = fakeClient(() => { throw new JevError("denied", { kind: "auth" }); });
      slow.model = fast.model = offline.model = "google-cloud:gemini-decision-2@lint-project";
      const { dispatched, release } = pauseRequests(slow);
      const late = run({ ...opts, client: slow, recordInstructions: recorded });
      await Promise.race([dispatched, late.then(() => assert.fail("missing cold lookup"))]);
      try {
        assert.ok(blocks((await run({ ...opts, client: fast })).findings, "error"));
      } finally { release(); }
      assert.equal((await late).stats.reported, 0);
      const check = async () => {
        const result = await run({ ...opts, client: offline });
        assert.ok(blocks(result.findings, "error"));
        assert.match(result.findings[0]!.violates![0]!.body, /left-pad/);
        assert.equal(offline.spent.calls, 0);
      };
      await check();
      Ledger.load(opts.cachePath, CLOUD_CACHE_SCHEMA, readCacheEntry).compact();
      await check();
      await run({ ...opts, client: slow, force: true });
      assert.equal((await run({ ...opts, client: offline })).stats.reported, 0);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });
}

await testAsync("run: conflicting cold Cloud scores cannot create a blocker from unrelated evidence", async () => {
  const { run } = await import("../src/run.ts");
  const { Ledger } = await import("../src/ledger.ts");
  const { CLOUD_CACHE_SCHEMA, readCacheEntry } = await import("../src/cache.ts");
  const cwd = changeFixture();
  try {
    const rule = changeRule({ severity: "error" });
    const model = "google-cloud:gemini-decision-2@lint-project";
    for (const strictCache of [null, { namespace: "account", repository: "example/project", endpoint: "test", model }]) {
      const opts = { cwd, rules: [rule], paths: [], commits: { range: "HEAD" }, strictCache,
        cachePath: join(cwd, strictCache ? "strict" : "cache") };
      const slow = fakeClient(q => q.instruction ? Number.NaN : 0.9);
      const fast = fakeClient(q => q.instruction ? 0.9 : 0.1);
      const denied = fakeClient(() => { throw new JevError("denied", { kind: "auth" }); });
      const retry = fakeClient(() => 0.1);
      slow.model = fast.model = denied.model = retry.model = model;
      const { dispatched, release } = pauseRequests(slow);
      const late = run({ ...opts, client: slow });
      await Promise.race([dispatched, late.then(() => assert.fail("missing cold lookup"))]);
      try {
        assert.equal((await run({ ...opts, client: fast, recordInstructions: true })).stats.reported, 0);
      } finally { release(); }
      assert.equal(blocks((await late).findings, "error"), false);
      const paused = await run({ ...opts, client: denied });
      assert.ok(paused.credentialRefused);
      assert.equal(paused.findings[0]?.category, "advisory");
      assert.equal(paused.findings[0]?.value, 0.9);
      assert.equal(blocks(paused.findings, "error"), false);
      Ledger.load(opts.cachePath, CLOUD_CACHE_SCHEMA, readCacheEntry).compact();
      const merged = await run({ ...opts, client: retry });
      assert.equal(merged.cachedCount, 1);
      assert.equal(merged.stats.reported, 0);
      assert.equal(merged.stats.missing, 0);
      assert.equal(retry.asked.length, 2);
      assert.ok(retry.asked.every(q => isDirectiveQuestion(q as { instructions: Record<string, unknown> })));
      assert.equal((await run({ ...opts, client: retry })).stats.reported, 0);
      assert.equal(retry.asked.length, 2);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: the active Cloud cutoff decides when a competing incomplete verdict needs recovery", async () => {
  const { run, buildRecord } = await import("../src/run.ts");
  const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
  const { parseArgs } = await import("../src/cli/args.ts");
  const cwd = changeFixture();
  try {
    const rule = changeRule({ severity: "error" });
    const opts = { cwd, rules: [rule], paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "cache") };
    const slow = fakeClient(q => !q.instruction ? 0.95 : String(q.body).includes("left-pad") ? 0.1 : Number.NaN);
    const fast = fakeClient(() => 0.6);
    const retry = fakeClient(() => 0.9);
    slow.model = fast.model = retry.model = "google-cloud:gemini-decision-2@lint-project";
    const { dispatched, release } = pauseRequests(slow);
    const late = run({ ...opts, client: slow });
    await Promise.race([dispatched, late.then(() => assert.fail("missing cold lookup"))]);
    try {
      assert.ok(blocks((await run({ ...opts, client: fast })).findings, "error"));
    } finally { release(); }
    assert.equal((await late).findings[0]?.category, "advisory");
    const denied = fakeClient(() => { throw new JevError("denied", { kind: "auth" }); });
    denied.model = retry.model;
    const highRule = { ...rule, languageDir: "raised" };
    const highKey = `raised/${rule.id}`;
    const cutoffs = { [highKey]: 0.8 };
    for (const rules of [[rule, highRule], [highRule, rule]]) {
      const both = await run({ ...opts, client: denied, rules, cutoffs });
      const standard = both.findings.find(f => f.ruleKey === rule.id);
      const strict = both.findings.find(f => f.ruleKey === highKey);
      assert.equal(standard?.violates?.length, 2);
      assert.equal(strict?.category, "advisory");
      assert.deepEqual(strict?.instructionScores, [0.1, null]);
      assert.ok(both.credentialRefused);
    }
    const low = await run({ ...opts, client: retry, recordInstructions: true });
    assert.ok(blocks(low.findings, "error"));
    assert.equal(low.findings[0]?.value, 0.6);
    const path = join(cwd, "record.json");
    const replay = (at: number) => {
      const args = parseArgs([path, "--json", "--at", `${rule.id}=${at}`], { color: false });
      let output = "";
      const code = cmdReplay(args, s => { output += s; }, () => {});
      return { code, ...JSON.parse(output) };
    };
    const record = buildRecord(low, { arm: null, cutoffs: {}, unsureBelow: null });
    writeFileSync(path, JSON.stringify(record));
    assert.equal(replay(0.5).code, 1);
    const pending = replay(0.8);
    assert.equal(pending.code, 3);
    assert.equal(pending.stats.missing, 1);
    assert.deepEqual(pending.gaps[0].values, [0.6]);
    assert.equal(replay(0.96).code, 0);
    const invalid = JSON.parse(JSON.stringify(record));
    invalid.answers[0].instructionAlternatives = [];
    writeFileSync(path, JSON.stringify(invalid));
    assert.equal(replay(0.8).code, 3);
    const malformed = JSON.parse(JSON.stringify(record));
    malformed.answers[0].instructionAlternatives[0].instructionScores = [0.1];
    writeFileSync(path, JSON.stringify(malformed));
    assert.equal(replay(0.8).code, 3);
    writeFileSync(path, JSON.stringify(record));
    assert.equal(retry.spent.calls, 0);
    const higher = { ...opts, client: retry, cutoffs: { [rule.id]: 0.8 }, recordInstructions: true };
    const recovered = await run(higher);
    assert.ok(blocks(recovered.findings, "error"));
    assert.equal(recovered.findings[0]?.value, 0.95);
    assert.deepEqual(recovered.findings[0]?.instructionScores, [0.1, 0.9]);
    assert.equal(retry.asked.length, 1);
    assert.match(String((retry.asked[0]!.instructions as { body: string }).body), /changelog/);
    assert.deepEqual((await run(higher)).findings, recovered.findings);
    assert.equal(replay(0.8).code, 3);
    writeFileSync(path, JSON.stringify(buildRecord(recovered, { arm: null, cutoffs: higher.cutoffs, unsureBelow: null })));
    assert.equal(replay(0.8).code, 1);
    assert.equal(replay(0.8).findings[0]?.value, 0.95);
    assert.equal(replay(0.93).code, 0);
    assert.equal(retry.asked.length, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: recovery finishes competing above-cutoff checks without reusing another verdict's answers", async () => {
  const { run, buildRecord } = await import("../src/run.ts");
  const { cmdReplay } = await import("../src/cli/cmd-replay.ts");
  const { parseArgs } = await import("../src/cli/args.ts");
  const cwd = changeFixture();
  try {
    const rule = changeRule({ severity: "error" });
    const opts = { cwd, rules: [rule], paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "cache") };
    const high = fakeClient(q => !q.instruction ? 0.95 : String(q.body).includes("left-pad") ? 0.1 : Number.NaN);
    const lower = fakeClient(q => !q.instruction ? 0.8 : String(q.body).includes("left-pad") ? Number.NaN : 0.2);
    const retry = fakeClient(q => String(q.body).includes("left-pad") ? 0.9 : 0.1);
    high.model = lower.model = retry.model = "google-cloud:gemini-decision-2@lint-project";
    const { dispatched, release } = pauseRequests(high);
    const late = run({ ...opts, client: high });
    await Promise.race([dispatched, late.then(() => assert.fail("missing cold lookup"))]);
    try {
      assert.equal((await run({ ...opts, client: lower })).findings[0]?.category, "advisory");
    } finally { release(); }
    assert.equal((await late).findings[0]?.category, "advisory");
    const completed = await run({ ...opts, client: retry, recordInstructions: true });
    assert.ok(blocks(completed.findings, "error"));
    assert.equal(completed.findings[0]?.value, 0.8);
    assert.deepEqual(completed.findings[0]?.instructionScores, [0.9, 0.2]);
    assert.deepEqual((await run({ ...opts, client: retry })).findings, completed.findings);
    const strict = await run({ ...opts, client: retry, cutoffs: { [rule.id]: 0.85 } });
    assert.equal(strict.stats.reported, 0);
    assert.equal(strict.stats.missing, 0);
    assert.equal(retry.asked.length, 2);
    assert.equal(retry.spent.calls, 1);
    const path = join(cwd, "completed.json");
    writeFileSync(path, JSON.stringify(buildRecord(completed, { arm: null, cutoffs: {}, unsureBelow: null })));
    const replay = (at: number) => cmdReplay(parseArgs([path, "--at", `${rule.id}=${at}`], { color: false }), () => {}, () => {});
    assert.equal(replay(0.5), 1);
    assert.equal(replay(0.85), 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

for (const warmStart of [false, true]) {
  const start = warmStart ? "warm" : "cold";
  for (const partial of [false, true]) {
    const outcome = partial ? "retries only its missing check" : "keeps its confirmed blocker";
    await testAsync(`run: the later of two forced Cloud checks on a ${start} cache ${outcome}`, async () => {
      const { run } = await import("../src/run.ts");
      const cwd = changeFixture();
      try {
        const opts = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
          cachePath: join(cwd, "cache") };
        const slow = fakeClient(() => partial ? 0.9 : 0.1);
        const fast = fakeClient(q => {
          if (!partial || !q.instruction) return 0.9;
          return String(q.body).includes("changelog") ? Number.NaN : 0.1;
        });
        const retry = fakeClient(() => 0.1);
        slow.model = fast.model = retry.model = "google-cloud:gemini-decision-2@lint-project";
        if (warmStart) await run({ ...opts, client: slow, force: true });
        const { dispatched, release } = pauseRequests(slow);
        const older = run({ ...opts, client: slow, force: true });
        await Promise.race([dispatched, older.then(() => assert.fail("missing refresh"))]);
        try {
          const newer = await run({ ...opts, client: fast, force: true });
          assert.equal(blocks(newer.findings, "error"), !partial);
          if (partial) assert.equal(newer.findings[0]?.category, "advisory");
        } finally { release(); }
        assert.equal(blocks((await older).findings, "error"), partial);
        const cached = await run({ ...opts, client: retry });
        assert.equal(cached.cachedCount, 1);
        assert.equal(retry.asked.length, partial ? 1 : 0);
        if (partial) assert.match(String((retry.asked[0]!.instructions as { body: string }).body), /changelog/);
        assert.equal(blocks(cached.findings, "error"), !partial);
        assert.equal(cached.stats.reported, partial ? 0 : 1);
      } finally { rmSync(cwd, { recursive: true, force: true }); }
    });
  }
}

await testAsync("run: a blocked Cloud refresh reservation preserves evidence and makes no submission", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const cachePath = join(cwd, "cache");
    const client = fakeClient(() => 0.9);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const opts = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
      cachePath, client };
    await run({ ...opts, force: true, dryRun: true });
    assert.equal(existsSync(cachePath), false);
    assert.ok(blocks((await run(opts)).findings, "error"));
    const counter = join(cachePath, ".jev-lint-refresh");
    writeFileSync(counter, "occupied");
    const count = client.spent.calls;
    await assert.rejects(run({ ...opts, force: true }), /refresh/i);
    assert.ok(blocks((await run(opts)).findings, "error"));
    assert.equal(client.spent.calls, count);
    assert.equal(readFileSync(counter, "utf8"), "occupied");
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a Cloud change survives interruption during its instruction check", async () => {
  const { run } = await import("../src/run.ts");
  const { spawnSync } = await import("node:child_process");
  const cwd = changeFixture();
  try {
    const client = fakeClient(() => 0.9);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const opts = { client, cwd, rules: [changeRule({ severity: "error" })], paths: [],
      commits: { range: "HEAD" }, cachePath: join(cwd, "cache") };
    const stopped = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
      import { run } from "${new URL("../src/run.ts", import.meta.url).href}";
      import { changeRule, fakeClient } from "${new URL("./builders.ts", import.meta.url).href}";
      const client = fakeClient(q => { if (q.instruction) process.exit(72); return 0.8; });
      client.model = process.argv[3];
      await run({ client, cwd: process.argv[1], cachePath: process.argv[2], rules: [changeRule({ severity: "error" })],
        paths: [], commits: { range: "HEAD" } });
    `, cwd, opts.cachePath, client.model], { encoding: "utf8", timeout: 15000 });
    assert.equal(stopped.status, 72, stopped.stderr);
    const resumed = await run(opts);
    assert.equal(resumed.cachedCount, 1);
    assert.equal(resumed.findings[0]?.value, 0.8);
    assert.ok(blocks(resumed.findings, "error"));
    assert.equal(client.asked.length, 2);
    assert.ok(client.asked.every(q => isDirectiveQuestion(q as { instructions: Record<string, unknown> })));
    assert.deepEqual((await run(opts)).findings, resumed.findings);
    assert.equal(client.asked.length, 2);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a later Cloud refresh in another process wins across a clock rollback", async () => {
  const { run } = await import("../src/run.ts");
  const { execFileSync } = await import("node:child_process");
  const cwd = changeFixture();
  try {
    const client = fakeClient(() => 0.1);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const opts = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" },
      cachePath: join(cwd, "cache"), client };
    const { dispatched, release } = pauseRequests(client);
    const late = run({ ...opts, force: true });
    await Promise.race([dispatched, late.then(() => assert.fail("missing refresh"))]);
    try {
      execFileSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", `
        import { run } from "${new URL("../src/run.ts", import.meta.url).href}";
        import { changeRule, fakeClient } from "${new URL("./builders.ts", import.meta.url).href}";
        import { blocks } from "${new URL("../src/gate.ts", import.meta.url).href}";
        const client = fakeClient(() => 0.9);
        client.model = process.argv[3];
        const earlier = Date.now() - 60000;
        globalThis.performance = { timeOrigin: earlier, now: () => 0 };
        globalThis.Date = class extends Date {
          constructor(...args) { super(...(args.length ? args : [earlier])); }
          static now() { return earlier; }
        };
        const result = await run({ client, cwd: process.argv[1], cachePath: process.argv[2], force: true,
          rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" } });
        if (!blocks(result.findings, "error")) throw new Error("expected a blocking refresh");
      `, cwd, opts.cachePath, client.model], { timeout: 15000 });
    } finally { release(); }
    assert.equal((await late).stats.reported, 0);
    const warm = await run(opts);
    assert.equal(warm.cachedCount, 1);
    assert.ok(blocks(warm.findings, "error"));
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a late instruction answer cannot undo a forced Cloud check", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const client = fakeClient(q => q.instruction ? 0.1 : 0.6);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const rule = changeRule({ severity: "error", at: 0.8 });
    const opts = { cwd, client, rules: [rule], paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "cache") };
    assert.equal((await run(opts)).stats.reported, 0);
    const late = fakeClient(() => 0.9);
    late.model = client.model;
    const { dispatched, release } = pauseRequests(late);
    const cutoffs = { [rule.id]: 0.5 };
    const prior = run({ ...opts, client: late, cutoffs });
    await Promise.race([dispatched, prior.then(() => assert.fail("missing instruction request"))]);
    try {
      assert.equal((await run({ ...opts, cutoffs, force: true })).stats.reported, 0);
    } finally { release(); }
    assert.equal((await prior).stats.reported, 1);
    const count = client.asked.length;
    const warm = await run({ ...opts, cutoffs });
    assert.equal(warm.stats.reported, 0);
    assert.equal(warm.stats.missing, 0);
    assert.equal(client.asked.length, count);
    assert.equal(warm.cachedCount, 1);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: Cloud replays complete instruction evidence at a new threshold without another request", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  const restore = stubCloudLogin(cwd);
  try {
    let verdicts = 0, checks = 0;
    const client = new Gemini({ cloudProject: "lint-project", model: "gemini-decision-2", fetch: async (_, init) => {
      const questions = JSON.parse(String(init?.body)).questions;
      const directive = "instruction" in JSON.parse(questions.q0.instructions);
      if (directive) checks++;
      else verdicts++;
      const answers = Object.fromEntries(Object.keys(questions).map((id, i) => [id,
        { type: "noul", noul: directive ? (i === 0 ? 0.65 : 0.1) : 0.95 }]));
      return Response.json({ answers, usage: { total_input_tokens: 10, total_output_tokens: 0 } });
    } });
    const rule = changeRule({ severity: "error" });
    const options = { cwd, rules: [rule], paths: [], commits: { range: "HEAD" }, client };
    for (const strictCache of [null, { namespace: "one", repository: "org/repo", endpoint: client.endpointIdentity, model: client.model }]) {
      checks = 0;
      verdicts = 0;
      const opts = { ...options, cachePath: join(cwd, strictCache ? "strict" : "standard"), strictCache };
      const first = await run(opts);
      assert.ok(blocks(first.findings, "error"));
      assert.equal(first.findings[0]?.violates?.length, 1);
      const warm = await run(opts);
      assert.equal(warm.cachedCount, 1);
      assert.deepEqual(warm.findings, first.findings);
      const raised = await run({ ...opts, cutoffs: { [rule.id]: 0.8 } });
      assert.equal(raised.stats.reported, 0);
      assert.equal(raised.stats.missing, 0);
      assert.equal(raised.errors?.length, 0);
      assert.equal(raised.stats.subjects, 1);
      assert.equal(raised.cachedCount, 1);
      assert.equal(raised.all[0]?.value, first.all[0]?.value);
      assert.equal(checks, 1);
      assert.equal(verdicts, 1);
      await run({ ...opts, force: true });
      assert.equal(checks, 2);
      assert.equal(verdicts, 2);
    }
  } finally { restore(); rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: Cloud rechecks stale, incomplete or invalid cached directive scores", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const client = fakeClient(() => 0.95);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const cachePath = join(cwd, "verdicts");
    const options = { cwd, rules: [changeRule({ severity: "error" })], paths: [], commits: { range: "HEAD" }, client, cachePath };
    const first = await run(options);
    const key = first.subjects[0]!.key!;
    const seed = Cache.load(cachePath, client.model).entries.get(key)!;
    const digest = seed.attribution!.digest;
    for (const attribution of [undefined, { digest: "stale", values: [0, 0] }, { digest, values: [0] }, { digest, values: [-1, 0] }]) {
      const cache = Cache.load(cachePath, client.model);
      cache.set(key, seed, { ...seed, ...await cache.startInstructionRefresh(), attribution });
      assert.ok(cache.save());
      client.asked.length = 0;
      const result = await run(options);
      assert.equal(result.cachedCount, 1);
      assert.equal(client.asked.length, 2);
      assert.ok(client.asked.every(q => isDirectiveQuestion(q as { instructions: Record<string, unknown> })));
      assert.ok(blocks(result.findings, "error"));
      assert.equal(result.findings[0]?.violates?.length, 2);
      assert.deepEqual((await run(options)).findings, result.findings);
      assert.equal(client.asked.length, 2);
    }
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: independent attribution jobs can retract unrelated findings unless the provider refused credentials", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = tempRepo([
    { message: "First", files: { "AGENTS.md": AGENTS_MD, "a.ts": "export const a = 1;" } },
    { message: "Second", files: { "b.ts": "export const b = 2;" } },
  ]);
  const restore = stubCloudLogin(cwd);
  try {
    const denied = '{"error":{"code":403,"status":"PERMISSION_DENIED"}}';
    for (const { cloud, body, denyAt, requests, kept, incomplete } of [
      { cloud: false, body: denied, denyAt: 1, requests: 1, kept: 2, incomplete: 2 },
      { cloud: false, body: "Request blocked", denyAt: 1, requests: 2, kept: 1, incomplete: 0 },
      { cloud: true, body: denied, denyAt: 1, requests: 1, kept: 2, incomplete: 2 },
      { cloud: true, body: "Request blocked", denyAt: 1, requests: 2, kept: 1, incomplete: 1 },
      { cloud: true, body: "{}", denyAt: 1, requests: 2, kept: 1, incomplete: 1 },
      { cloud: true, body: denied, denyAt: 2, requests: 2, kept: 2, incomplete: 1 },
    ]) {
      let verdicts = 0, pending = false, checks = 0;
      const options = {
        beforeSend: async () => {
          if (verdicts !== 2) return;
          if (pending) await new Promise<void>(resolve => setImmediate(resolve));
          pending = true;
        },
        fetch: async (_, init) => {
          const questions: Record<string, Question> = JSON.parse(String(init?.body)).questions;
          const { instructions } = Object.values(questions)[0];
          const attribution = isDirectiveQuestion({ instructions: typeof instructions === "string" ? JSON.parse(instructions) : instructions });
          if (!attribution) verdicts++;
          else if (++checks === denyAt) return new Response(body, {
            status: 403, headers: { "content-type": body.startsWith("{") ? "application/json" : "text/html" },
          });
          return Response.json({ answers: Object.fromEntries(Object.keys(questions).map(id =>
            [id, { type: "noul", noul: attribution && denyAt === 1 ? 0.1 : 0.9 }])), usage: { total_input_tokens: 10, total_output_tokens: 0 } });
        },
      } satisfies JevOptions;
      const client = cloud
        ? new Gemini({ ...options, cloudProject: "lint-project", model: "gemini-decision-2" })
        : new Jev({ ...options, apiKey: randomUUID() });
      const rules = [changeRule({ nextCheck: "Inspect the diff." })];
      const result = await run({ cwd, client, rules, paths: [], commits: { range: "HEAD" }, cachePath: null });
      assert.equal(result.errors?.length, 1);
      assert.match(result.errors![0].error, /attribute:.*403/);
      assert.equal(checks, requests, client.model);
      assert.equal(result.findings.length, kept, client.model);
      if (denyAt === 2) assert.equal(result.findings.filter(f => f.violates?.length).length, 1);
      for (const output of [formatGithub(result), formatPretty(result), formatJson(result)]) {
        assert.equal(output.match(/instruction check is incomplete/gi)?.length ?? 0, incomplete);
      }
      assert.equal(result.stats.advisories ?? 0, incomplete);
      assert.equal(blocks(result.findings, null), kept > incomplete);
      for (const finding of result.findings) {
        assert.match(finding.nextCheck!, /Inspect the diff/);
        if (finding.violates?.length || incomplete === 0) assert.equal(finding.nextCheck, "Inspect the diff.");
        else {
          if (cloud) assert.match(finding.nextCheck!, /Google Cloud/);
          else assert.doesNotMatch(finding.nextCheck!, /Google Cloud/);
          assert.match(finding.nextCheck!, /--force/);
          assert.match(finding.nextCheck!, /force: true/);
        }
      }
    }
  } finally { restore(); rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a failed attribution request leaves the finding exactly as the verdict pass left it", async () => {
  const { run } = await import("../src/run.ts");
  const dir = changeFixture();
  try {
    const rule = changeRule();
    const client = {
      model: "fake",
      servedModel: null,
      spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
      askSplitting: async (_state: unknown, questions: Record<string, { instructions: Record<string, unknown> }>) => {
        const first = Object.values(questions)[0]!;
        if (isDirectiveQuestion(first)) throw new Error("attribution boom");
        const answers: Record<string, unknown> = {};
        for (const id of Object.keys(questions)) answers[id] = { type: "noul", noul: 0.9 };
        return { answers, usage: { input_tokens: 1 } };
      },
    };
    const result = await run({ rules: [rule], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
    assert.equal(result.findings.length, 1, "the verdict finding survives a follow-up that could not be asked");
    assert.equal(result.findings[0]!.violates, undefined);
    assert.equal(result.findings[0]!.reported, true);
    assert.ok(result.errors?.some((e) => /^attribute:/.test(e.error)), "the failure is reported, naming the pass it came from");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const mode of ["missing", "partial", "malformed", "out-of-range"] as const) {
  await testAsync(`run: ${mode} attribution answers cannot retract a finding`, async () => {
    const { run } = await import("../src/run.ts");
    const dir = changeFixture();
    try {
      const client = fakeClient(() => 0.9);
      const ask = client.askSplitting;
      client.askSplitting = async (state, questions) => {
        if (!isDirectiveQuestion(Object.values(questions)[0]!)) return ask(state, questions);
        const ids = Object.keys(questions);
        assert.equal(ids.length, 2);
        const answers: Record<string, unknown> = {};
        if (mode !== "missing") answers[ids[0]!] = { type: "noul", noul: 0.1 };
        if (mode === "malformed") answers[ids[1]!] = { type: "score", score: 0 };
        if (mode === "out-of-range") answers[ids[1]!] = { type: "noul", noul: -1 };
        return { answers };
      };
      const result = await run({ rules: [changeRule()], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
      assert.equal(result.findings.length, 1, "absence of usable evidence is not a negative attribution");
      assert.equal(result.findings[0]!.violates, undefined);
      assert.ok(result.errors?.some((e) => /^attribute:/.test(e.error)), "an incomplete follow-up is visible in the report");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await testAsync("run: two change rules over one commit share a batch but never a question id", async () => {
  // `planBatches` groups by (arm, file, rule.subject), not by rule id, so
  // two `subject: change` rules over the same commit land in one batch and
  // one verdict request. Their directive questions must not collide either:
  // this is what a subject id's own uniqueness within its batch buys when a
  // directive's id is built by suffixing it.
  const { run } = await import("../src/run.ts");
  const dir = changeFixture();
  try {
    const ruleA = changeRule({ id: "diff-follows-instructions" });
    const ruleB = changeRule({ id: "diff-follows-instructions-2" });
    const seenIds = new Set<string>();
    let collided = false;
    const client = {
      model: "fake",
      servedModel: null,
      spent: { calls: 0, inputTokens: 0, usd: 0, ms: 0 },
      askSplitting: async (_state: unknown, questions: Record<string, { instructions: Record<string, unknown> }>) => {
        const answers: Record<string, unknown> = {};
        for (const [id, q] of Object.entries(questions)) {
          if (seenIds.has(id)) collided = true;
          seenIds.add(id);
          answers[id] = {
            type: "noul",
            noul: isDirectiveQuestion(q) ? (String(q.instructions.body).includes("left-pad") ? 0.9 : 0.1) : 0.9,
          };
        }
        return { answers, usage: { input_tokens: 1 } };
      },
    };
    const result = await run({ rules: [ruleA, ruleB], paths: [], commits: { range: "HEAD" }, cwd: dir, cachePath: null, client });
    assert.equal(collided, false, "a question id must never repeat, even across two change rules sharing a commit's batch");
    assert.equal(result.findings.length, 2);
    for (const f of result.findings) {
      assert.equal(f.violates?.length, 1);
      assert.match(f.violates![0]!.body, /left-pad/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("run: a partial strict Cloud batch keeps a confirmed verdict through refusal and recovery", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = changeFixture();
  try {
    const rules = ["first", "second"].map(id => changeRule({ id, severity: "error" }));
    const model = "google-cloud:gemini-decision-2@lint-project";
    const strictCache = { namespace: "account", repository: "example/project", endpoint: "test", model };
    const opts = { cwd, rules, paths: [], commits: { range: "HEAD" }, cachePath: join(cwd, "cache"), strictCache };
    const seed = fakeClient(() => 0.9), denied = fakeClient(() => { throw new JevError("denied", { kind: "auth" }); });
    const missing = fakeClient(() => Number.NaN), restored = fakeClient(() => 0.1);
    seed.model = denied.model = missing.model = restored.model = model;
    const send = seed.askSplitting;
    seed.askSplitting = async (state, questions) => {
      const res = await send(state, questions);
      if (!isDirectiveQuestion(Object.values(questions)[0]!)) delete res.answers![Object.keys(questions)[1]!];
      return res;
    };
    const first = await run({ ...opts, client: seed, force: true });
    assert.equal(first.stats.missing, 1);
    assert.ok(blocks(first.findings, "error"));
    for (const client of [denied, missing, restored]) {
      const result = await run({ ...opts, client });
      assert.equal(result.cachedCount, 1);
      assert.equal(result.stats.missing, client === restored ? 0 : 1);
      assert.deepEqual(result.findings, first.findings);
      assert.deepEqual(client.states, [seed.states[0]]);
      if (client === denied) assert.ok(result.credentialRefused);
      else assert.deepEqual(client.asked, seed.asked.slice(0, 2));
    }
    const warm = await run({ ...opts, client: denied });
    assert.equal(warm.cachedCount, 2);
    assert.deepEqual(warm.findings, first.findings);
    assert.equal(denied.spent.calls, 1);
    const retry = await run({ ...opts, client: denied, force: true });
    assert.equal(retry.cachedCount, 0);
    assert.equal(retry.stats.missing, 2);
    assert.equal((await run({ ...opts, client: restored, force: true })).stats.reported, 0);
    assert.equal((await run({ ...opts, client: denied })).stats.reported, 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: a failed strict retry reuses only valid cached answers from the original batch", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = mkdtempSync(join(tmpdir(), "jev-strict-retry-"));
  try {
    const path = join(cwd, "changes.sql");
    const source = "-- name: A :one\nSELECT 1;\n-- name: B :one\nSELECT 2;\n";
    writeFileSync(path, source);
    const seed = fakeClient(q => JSON.stringify(q).includes("SELECT 1") ? 0.9 : Number.NaN);
    const strictCache = { namespace: "account", repository: "example/project", endpoint: "test", model: seed.model! };
    const opts = { cwd, rules: [blockRule({ severity: "error" })], paths: [path], cachePath: join(cwd, "cache"), strictCache };
    const first = await run({ ...opts, client: seed });
    assert.equal(first.stats.missing, 1);
    assert.ok(blocks(first.findings, "error"));
    const failed = fakeClient(() => { throw new Error("offline"); });
    const retry = await run({ ...opts, client: failed });
    assert.equal(retry.cachedCount, 1);
    assert.deepEqual(retry.findings, first.findings);
    assert.equal(retry.errors?.[0]?.subjects, 1);
    assert.equal(retry.stats.missing, 1);
    writeFileSync(path, source.replace("SELECT 2", "SELECT 3"));
    const changed = await run({ ...opts, client: failed });
    assert.equal(changed.cachedCount, 0);
    assert.equal(changed.stats.missing, 2);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: strict cache keys cover the entire request, model, policy and tenant", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "jev-strict-")));
  try {
    const path = join(cwd, "a.ts"), cachePath = join(cwd, "cache.json");
    const rule = scoreRule({ rule: { kind: "function_declaration" }, state: "located" });
    writeFileSync(path, "export function f() { return 1; }\nconst context = 'first';\n");
    const client = fakeClient(() => 0.1);
    const strictCache = { namespace: "account-one", repository: "example/project", endpoint: "test", model: "fake" };
    const options = { rules: [rule], paths: ["a.ts"], cwd, cachePath, client, strictCache };
    await run(options);
    const warm = await run(options);
    assert.equal(warm.cachedCount, 1);
    assert.equal(client.spent.calls, 1);
    writeFileSync(path, "export function f() { return 1; }\nconst context = 'second';\n");
    assert.equal((await run(options)).cachedCount, 0, "unchanged subject with changed surrounding evidence is re-asked");
    assert.equal((await run({ ...options, strictCache: { ...strictCache, namespace: "account-two" } })).cachedCount, 0);
    assert.equal((await run({ ...options, strictCache: { ...strictCache, model: "other-model" } })).cachedCount, 0);
    assert.equal((await run({ ...options, strictCache: { ...strictCache, endpoint: "other-endpoint" } })).cachedCount, 0);
    assert.equal((await run({ ...options, strictCache: { ...strictCache, policyDigest: "another-policy" } })).cachedCount, 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});

await testAsync("run: choosing a different approved policy retires legacy change verdicts too", async () => {
  const { run } = await import("../src/run.ts");
  const cwd = tempRepo([
    { message: "First policy", files: { "AGENTS.md": "- Reject empty values.\n", "a.ts": "export const a = 1;\n" } },
    { message: "Second policy", files: { "AGENTS.md": "- Accept empty values.\n" } },
    { message: "Change", files: { "a.ts": "export const a = 2;\n" } },
  ]);
  try {
    const options = { cwd, rules: [changeRule()], paths: [], commits: { range: "HEAD~1..HEAD" }, cachePath: join(cwd, "cache.json"), client: fakeClient(() => 0.1) };
    await run({ ...options, policyRef: "HEAD~2" });
    assert.equal((await run({ ...options, policyRef: "HEAD~2" })).cachedCount, 1);
    assert.equal((await run({ ...options, policyRef: "HEAD~1" })).cachedCount, 0);
  } finally { rmSync(cwd, { recursive: true, force: true }); }
});
