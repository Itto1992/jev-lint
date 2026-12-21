import { strict as assert } from "node:assert";
import fs, { mkdtempSync, writeFileSync, rmSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Cache, CACHE_SCHEMA, CLOUD_CACHE_SCHEMA, readCacheEntry, verdictKey, contextKey } from "../src/cache.ts";
import { Ledger, LEDGER_SCHEMA } from "../src/ledger.ts";
import type { Answer, StateArm } from "../src/types.ts";
import { scoreRule, subjectOf, answer, fakeClient } from "./builders.ts";
import { test, testAsync } from "./harness.ts";

function writeVersion(dir: string, file: string, at: string, value: number, generation: number, scores: (number | null)[], digest = "context"): void {
  const entry = { value, kind: "noul", confidence: null, at, instructionGeneration: generation,
    attribution: { digest, values: scores } };
  const header = { schema: LEDGER_SCHEMA, namespace: CACHE_SCHEMA };
  writeFileSync(join(dir, `${file}.jsonl`), [header, { key: "item", at, value: entry }].map(v => JSON.stringify(v)).join("\n") + "\n");
}

test("cache: instruction answers retain their own order across partial compactions", () => {
  for (const [a, b, c] of ["abc", "acb", "bac", "bca", "cab", "cba"]) {
    const dir = mkdtempSync(join(tmpdir(), "jev-order-"));
    try {
      const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
      const check = () => assert.deepEqual(Cache.load(dir).getAttribution("item", "context", 2), [0.1, 0.9]);
      writeVersion(dir, a!, "2026-10-01T00:00:01Z", 0.9, 1, [0.9, null]);
      writeVersion(dir, b!, "2026-10-01T00:00:03Z", 0.9, 1, [null, 0.9]);
      const partial = load();
      writeVersion(dir, c!, "2026-10-01T01:00:02+01:00", 0.9, 1, [0.1, null]);
      check();
      partial.compact();
      check();
      load().compact();
      check();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cache: a resumed check preserves the age of the score and verdict it reused", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-resume-"));
  try {
    writeVersion(dir, "a", "2020-01-01T00:00:01Z", 0.1, 1, [0.1, null]);
    const delayed = Cache.load(dir);
    writeVersion(dir, "b", "2020-01-01T00:00:02Z", 0.9, 1, [0.9, null]);
    const partial = delayed.getAttribution("item", "context", 2)!;
    delayed.setAttribution("item", "context", [partial[0]!, 0.2]);
    assert.ok(delayed.save());
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.9);
    assert.deepEqual(cache.getAttribution("item", "context", 2), [0.9, 0.2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: an older generation cannot advance a newer verdict's ordering metadata", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-generation-"));
  try {
    writeVersion(dir, "a", "2026-10-01T00:00:02Z", 0.1, 1, [0.1]);
    writeVersion(dir, "b", "2026-10-01T00:00:04Z", 0.1, 0, [0.1]);
    const snapshot = Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    assert.equal(snapshot.entries()[0]!.at, "2026-10-01T00:00:02Z");
    snapshot.compact();
    writeVersion(dir, "c", "2026-10-01T00:00:03Z", 0.9, 1, [0.9]);
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.9);
    assert.deepEqual(cache.getAttribution("item", "context", 1), [0.9]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: adding instruction scores after save keeps the original verdict time", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-original-"));
  try {
    const cache = Cache.load(dir);
    const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    cache.set("item", { value: 0.1, kind: "noul", confidence: null });
    assert.ok(cache.save());
    const at = load().entries()[0]!.at;
    cache.setAttribution("item", "context", [0.9, null]);
    assert.ok(cache.save());
    load().compact();
    assert.equal(load().entries()[0]!.at, at);
    assert.deepEqual(Cache.load(dir).getAttribution("item", "context", 2), [0.9, null]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: adding scores to a loaded verdict cannot displace a newer verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-original-"));
  try {
    const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    const ledger = load();
    const at = "2020-01-01T00:00:01Z";
    ledger.put("item", { value: 0.1, kind: "noul", confidence: null, at }, at);
    ledger.flush();
    const older = Cache.load(dir);
    writeVersion(dir, "new", "2020-01-01T00:00:02Z", 0.9, 0, [null, 0.8]);
    older.setAttribution("item", "context", [0.9, null]);
    assert.ok(older.save());
    load().compact();
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.9);
    assert.deepEqual(cache.getAttribution("item", "context", 2), [0.9, 0.8]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("cache: a fresh checkout continues Cloud refreshes after the last stored verdict", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-resume-checkout-"));
  try {
    writeVersion(dir, "stored", "2099-10-01T00:00:01Z", 0.9, 15, [0.9]);
    const check = Cache.load(dir);
    const refresh = await check.startInstructionRefresh();
    check.set("item", { value: 0.1, kind: "noul", confidence: null }, refresh);
    assert.ok(check.save());
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.1);
    assert.equal(cache.getAttribution("item", "context", 1), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("cache: an interrupted first refresh recovers without losing a later reservation", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-interrupted-refresh-"));
  try {
    writeVersion(dir, "stored", "2099-10-01T00:00:01Z", 0.9, 15, [0.9]);
    mkdirSync(join(dir, ".jev-lint-refresh"));
    const first = Cache.load(dir), second = Cache.load(dir);
    const delayed = await first.startInstructionRefresh();
    const fresh = await second.startInstructionRefresh();
    second.set("item", { value: 0.1, kind: "noul", confidence: null }, fresh);
    assert.ok(second.save());
    first.set("item", { value: 0.8, kind: "noul", confidence: null }, delayed);
    assert.ok(first.save());
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const recovered = Cache.load(dir);
    assert.equal(recovered.get("item", "noul")?.value, 0.1);
    assert.equal(recovered.getAttribution("item", "context", 1), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: an ordinary retry cannot displace a reserved Cloud verdict in either save order", () => {
  for (const forcedFirst of [true, false]) {
    const dir = mkdtempSync(join(tmpdir(), "jev-forced-first-"));
    try {
      const save = (forced: boolean) => {
        const cache = Cache.load(dir);
        const value = forced ? 0.9 : 0.1;
        const origin = forced ? { instructionGeneration: 1, instructionRefresh: "reserved" } : { instructionGeneration: 0 };
        cache.set("item", { value, confidence: null, kind: "noul" }, origin);
        cache.setAttribution("item", "context", [value]);
        assert.ok(cache.save());
        return cache;
      };
      const check = (cache: Cache) => {
        assert.equal(cache.get("item", "noul")?.value, 0.9);
        assert.deepEqual(cache.getAttribution("item", "context", 1), [0.9]);
      };
      save(forcedFirst);
      check(save(!forcedFirst));
      check(Cache.load(dir));
      Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
      check(Cache.load(dir));
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cache: loading a later snapshot cannot promote an earlier Cloud refresh", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-reservation-"));
  try {
    const delayed = { instructionGeneration: 1, instructionRefresh: "first" };
    const newest = { instructionGeneration: 2, instructionRefresh: "second" };
    const store = (value: number, refresh: typeof delayed) => {
      const cache = Cache.load(dir);
      cache.set("item", { value, kind: "noul", confidence: null }, refresh);
      cache.setAttribution("item", "context", [value]);
      assert.ok(cache.save());
    };
    store(0.9, newest);
    store(0.1, delayed);
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.9);
    assert.deepEqual(cache.getAttribution("item", "context", 1), [0.9]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: instruction evidence survives interleaved question sets and compactions", () => {
  for (const [a, b, c] of ["abc", "acb", "bac", "bca", "cab", "cba"]) {
    const dir = mkdtempSync(join(tmpdir(), "jev-questions-"));
    try {
      const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
      writeVersion(dir, a!, "2026-10-01T00:00:01Z", 0.5, 0, [0.5], "first");
      writeVersion(dir, b!, "2026-10-01T00:00:02Z", 0.5, 0, [0.1], "second");
      const partial = load();
      writeVersion(dir, c!, "2026-10-01T00:00:03Z", 0.5, 0, [null], "first");
      const check = () => {
        const cache = Cache.load(dir);
        assert.deepEqual(cache.getAttribution("item", "first", 1), [0.5]);
        assert.deepEqual(cache.getAttribution("item", "second", 1), [0.1]);
        assert.equal(cache.getAttribution("item", "third", 1), null);
      };
      check();
      partial.compact();
      check();
      load().compact();
      check();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cache: resuming a question set preserves the other answers for that verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-resume-questions-"));
  try {
    const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    writeVersion(dir, "a", "2020-01-01T00:00:01Z", 0.9, 0, [0.8, null], "second");
    writeVersion(dir, "b", "2020-01-01T00:00:02Z", 0.9, 0, [0.1, 0.1], "first");
    writeVersion(dir, "c", "2020-01-01T00:00:03Z", 0.9, 0, [0.6], "second");
    load().compact();
    const cache = Cache.load(dir);
    const partial = cache.getAttribution("item", "second", 2)!;
    cache.setAttribution("item", "second", [partial[0]!, 0.7]);
    cache.setAttribution("item", "third", [0.3]);
    assert.ok(cache.save());
    writeVersion(dir, "d", "2020-01-01T00:00:04Z", 0.9, 0, [0.3, null], "second");
    load().compact();
    const updated = Cache.load(dir);
    assert.deepEqual(updated.getAttribution("item", "first", 2), [0.1, 0.1]);
    assert.deepEqual(updated.getAttribution("item", "second", 1), [0.6]);
    assert.deepEqual(updated.getAttribution("item", "second", 2), [0.3, 0.7]);
    assert.deepEqual(updated.getAttribution("item", "third", 1), [0.3]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: competing verdicts use only evidence for the active instruction questions", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-select-"));
  try {
    writeVersion(dir, "a", "2020-01-01T00:00:01Z", 0.95, 0, [0.95], "older");
    writeVersion(dir, "b", "2020-01-01T00:00:02Z", 0.95, 0, [null], "current");
    writeVersion(dir, "c", "2020-01-01T00:00:03Z", 0.7, 0, [0.7], "current");
    const check = (cutoff: number) => () => ({ digest: "current", count: 1, cutoff });
    const cache = Cache.load(dir);
    const confirmed = cache.get("item", "noul", check(0.6));
    assert.equal(confirmed?.value, 0.7);
    const pending = cache.get("item", "noul", check(0.8));
    assert.equal(pending?.value, 0.95);
    assert.deepEqual(cache.getAttribution("item", "current", 1, pending!.value), [null]);
    cache.setAttribution("item", "current", [0.1], pending!.value);
    assert.ok(cache.save());
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const updated = Cache.load(dir);
    assert.equal(updated.get("item", "noul", check(0.8))?.value, 0.7);
    assert.deepEqual(updated.getAttribution("item", "current", 1, 0.95), [0.1]);
    assert.deepEqual(updated.getAttribution("item", "older", 1, 0.95), [0.95]);
    assert.deepEqual(updated.getAttribution("item", "current", 1, 0.7), [0.7]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: updates for competing scores in one save remain attached to each verdict", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-scores-"));
  try {
    writeVersion(dir, "a", "2020-01-01T00:00:01Z", 0.95, 0, [0.1, null]);
    writeVersion(dir, "b", "2020-01-01T00:00:02Z", 0.7, 0, [null, 0.2]);
    const cache = Cache.load(dir);
    cache.setAttribution("item", "context", [0.1, 0.9], 0.95);
    cache.setAttribution("item", "context", [0.6, 0.2], 0.7);
    assert.ok(cache.save());
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    const updated = Cache.load(dir);
    assert.deepEqual(updated.getAttribution("item", "context", 2, 0.95), [0.1, 0.9]);
    assert.deepEqual(updated.getAttribution("item", "context", 2, 0.7), [0.6, 0.2]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: compaction keeps overlapping evidence for each distinct cold verdict", () => {
  for (const [a, b, c] of ["abc", "acb", "bac", "bca", "cab", "cba"]) {
    const dir = mkdtempSync(join(tmpdir(), "jev-cold-"));
    try {
      const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
      writeVersion(dir, a!, "2026-10-01T00:00:01Z", 0.9, 0, [0.9, null]);
      writeVersion(dir, b!, "2026-10-01T00:00:02Z", 0.8, 0, [0.1, 0.8]);
      const partial = load();
      writeVersion(dir, c!, "2026-10-01T00:00:03Z", 0.9, 0, [0.1, 0.1]);
      const check = () => {
        const cache = Cache.load(dir);
        assert.equal(cache.get("item", "noul")?.value, 0.8);
        assert.deepEqual(cache.getAttribution("item", "context", 2), [0.1, 0.8]);
      };
      check();
      partial.compact();
      check();
      load().compact();
      check();
    } finally { rmSync(dir, { recursive: true, force: true }); }
  }
});

test("cache: malformed ordering metadata cannot invalidate the verdict during compaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-order-invalid-"));
  try {
    const ledger = Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    ledger.put("item", { value: 0.9, confidence: null, kind: "noul", instructionGeneration: 0,
      verdictOrder: { at: "1", file: "x" }, attribution: { digest: "context", values: [0.9] } });
    ledger.flush();
    ledger.compact();
    const cache = Cache.load(dir);
    assert.equal(cache.get("item", "noul")?.value, 0.9);
    assert.deepEqual(cache.getAttribution("item", "context", 1), [0.9]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: a tie between concurrent instruction answers survives compaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-tie-"));
  try {
    const at = "2026-10-01T00:00:01Z";
    writeVersion(dir, "01", at, 0.1, 1, [0.1]);
    const partial = Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    writeVersion(dir, "02", at, 0.9, 1, [0.9]);
    const check = () => {
      const cache = Cache.load(dir);
      assert.equal(cache.get("item", "noul")?.value, 0.9);
      assert.deepEqual(cache.getAttribution("item", "context", 1), [0.9]);
    };
    check();
    partial.compact();
    check();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: overlapping instruction checks keep each completed answer across compaction", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-overlap-"));
  try {
    const initial = Cache.load(dir);
    const verdict = { value: 0.95, confidence: null, kind: "noul" as const };
    initial.set("same", verdict);
    assert.ok(initial.save());
    const first = Cache.load(dir), second = Cache.load(dir);
    first.setAttribution("same", "context", [0.9, null, null]);
    second.setAttribution("same", "context", [null, 0.1, null]);
    assert.ok(first.save());
    assert.ok(second.save());
    const joined = () => Cache.load(dir).getAttribution("same", "context", 3);
    assert.deepEqual(joined(), [0.9, 0.1, null]);
    Ledger.load(dir, CACHE_SCHEMA, readCacheEntry).compact();
    assert.deepEqual(joined(), [0.9, 0.1, null]);
    const delayed = Cache.load(dir);
    const refreshed = Cache.load(dir);
    refreshed.set("same", verdict);
    refreshed.setAttribution("same", "context", [null, 0.2, null]);
    assert.ok(refreshed.save());
    assert.deepEqual(joined(), [null, 0.2, null]);
    delayed.setAttribution("same", "context", [0.9, 0.1, 0.6]);
    assert.ok(delayed.save());
    assert.deepEqual(joined(), [null, 0.2, null]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: a reader keeps instruction checks when compaction replaces the listed files", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-compact-"));
  try {
    const cache = Cache.load(dir);
    cache.set("same", { value: 0.9, confidence: null, kind: "noul" });
    cache.setAttribution("same", "context", [0.9, null]);
    assert.ok(cache.save());
    const ledger = Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    const list = fs.readdirSync;
    let compact = true;
    const overlapping = mock.method(fs, "readdirSync", (path: string) => {
      const names = list(path);
      if (path === dir && compact) { compact = false; ledger.compact(); }
      return names;
    });
    try {
      syncBuiltinESMExports();
      const snapshot = Cache.load(dir);
      assert.deepEqual(snapshot.getAttribution("same", "context", 2), [0.9, null]);
      assert.equal(snapshot.loadError, null);
    } finally { overlapping.mock.restore(); syncBuiltinESMExports(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("cache: repeated Cloud compaction prevents judging or saving from a partial ledger", async () => {
  const { run } = await import("../src/run.ts");
  const dir = mkdtempSync(join(tmpdir(), "jev-unstable-"));
  try {
    const client = fakeClient(() => 0.1);
    client.model = "google-cloud:gemini-decision-2@lint-project";
    const path = join(dir, "cache");
    const initial = Cache.load(path, client.model);
    initial.set("stored", { value: 0.9, confidence: null, kind: "noul" });
    assert.ok(initial.save());
    const ledger = Ledger.load(path, CLOUD_CACHE_SCHEMA, readCacheEntry);
    writeFileSync(join(dir, "a.ts"), "export function f() { return 1; }\n");
    const list = fs.readdirSync;
    let remaining = 10;
    const overlapping = mock.method(fs, "readdirSync", (file: string, ...args: unknown[]) => {
      const names = Reflect.apply(list, fs, [file, ...args]);
      if (file === path && remaining-- > 0) ledger.compact();
      return names;
    });
    try {
      syncBuiltinESMExports();
      const snapshot = Cache.load(path, client.model);
      assert.match(snapshot.loadError ?? "", /retry/i);
      snapshot.set("extra", { value: 0.2, confidence: null, kind: "noul" });
      assert.equal(snapshot.save(), false);
      const rules = [scoreRule({ rule: { kind: "function_declaration" } })];
      await assert.rejects(run({ rules, paths: ["a.ts"], cwd: dir, cachePath: path, client }), /retry/i);
      assert.equal(client.spent.calls, 0);
    } finally { overlapping.mock.restore(); syncBuiltinESMExports(); }
    const recovered = Cache.load(path, client.model);
    assert.equal(recovered.get("stored", "noul")?.value, 0.9);
    assert.equal(recovered.get("extra", "noul"), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: stale compaction cannot hide newer instruction evidence after a clock rollback", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-stale-"));
  try {
    const load = () => Ledger.load(dir, CACHE_SCHEMA, readCacheEntry);
    const initial = load();
    const at = "2099-01-01T00:00:00.000Z";
    initial.put("item", { value: 0.93, confidence: null, kind: "noul", at }, at);
    initial.flush();
    for (const values of [[0.9, null], [0.9, 0.1]]) {
      const stale = load();
      const cache = Cache.load(dir);
      cache.setAttribution("item", "context", values);
      assert.ok(cache.save());
      stale.compact();
      assert.deepEqual(Cache.load(dir).getAttribution("item", "context", 2), values);
    }
    const fresh = Cache.load(dir);
    fresh.set("item", { value: 0.1, confidence: null, kind: "noul" });
    assert.ok(fresh.save());
    const updated = Cache.load(dir);
    assert.equal(updated.get("item", "noul")?.value, 0.1);
    assert.equal(updated.getAttribution("item", "context", 2), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("cache: on an arm that shows context, identical text in different contexts is two questions", () => {
  // Found by two candidate rules at once: a `logger.info("cache hit")` in
  // the miss branch answered exactly what its twin in the hit branch did,
  // 0.05, because keyed on the text alone the second was never asked. On
  // `bare` the text is all the model sees and one question is right; on
  // `local` the enclosing function is the evidence, and on the file-bearing
  // arms the file is, so those go into the key.
  const r = scoreRule();
  for (const arm of ["local", "located", "graph", "full", "paired"] as StateArm[]) {
    assert.notEqual(verdictKey(r, arm, "T", "file", null, "ctx-a"), verdictKey(r, arm, "T", "file", null, "ctx-b"), `${arm}: two contexts, two questions`);
    assert.equal(verdictKey(r, arm, "T", "file", null, "ctx-a"), verdictKey(r, arm, "T", "file", null, "ctx-a"), `${arm}: same context, one question`);
  }
  // What the runner uses as the context: the enclosing code on local, the
  // file and the container on the file-bearing arms, nothing on bare.
  const inA = subjectOf({ context: "function a() { x() }", contextName: "a", file: "src/a.ts", enclosing: { name: "a", role: "function" } });
  const inB = subjectOf({ context: "function b() { x() }", contextName: "b", file: "src/a.ts", enclosing: { name: "b", role: "function" } });
  assert.notEqual(contextKey(inA, "local"), contextKey(inB, "local"));
  assert.notEqual(contextKey(inA, "located"), contextKey(inB, "located"), "same file, different container");
  assert.notEqual(contextKey(inA, "located"), contextKey({ ...inA, file: "src/b.ts" }, "located"), "different file");
  assert.equal(contextKey(inA, "bare"), contextKey(inB, "bare"));
  assert.equal(contextKey(inA, "bare"), null);
  // A promoted subject's question names the match's line inside the
  // container, so two identical throws in one function -- one per `if` --
  // are two questions on every arm, keyed by where in the function the
  // match sits (an offset, so edits elsewhere in the file keep the verdict).
  const first = subjectOf({ promoted: true, matchText: 'throw new Error("x")', text: "function f() {...}", line: 12, subjectLine: 10 });
  const second = { ...first, line: 20 };
  assert.notEqual(contextKey(first, "bare"), contextKey(second, "bare"));
  assert.equal(contextKey(first, "bare"), contextKey({ ...first, line: 112, subjectLine: 110 }, "bare"), "the same offset after the file grew above it");
  // A test's suites are in its question on every arm, so they are in the key
  // on every arm: one title under two describes is two questions, and a
  // test with no describe above it keys as before.
  const under = subjectOf({ file: "src/a.test.ts", enclosing: { name: "cart", role: "suite", path: ["cart"] } });
  const deeper = subjectOf({ file: "src/a.test.ts", enclosing: { name: "removeItem", role: "suite", path: ["cart", "removeItem"] } });
  const top = subjectOf({ file: "src/a.test.ts", enclosing: null });
  for (const arm of ["bare", "local", "located"] as StateArm[]) {
    assert.notEqual(contextKey(under, arm), contextKey(deeper, arm), `${arm}: two paths, two questions`);
  }
  assert.equal(contextKey(top, "bare"), null);
  assert.equal(contextKey({ ...under, enclosing: { name: "cart", role: "suite" } }, "bare"), null, "no path, nothing on bare");
  // On `paired` the tests shown are the evidence: a better excerpt of the
  // same test file is a new question. Keyed without it, every verdict on
  // the arm survived the excerpt being fixed and reported the old reading.
  const fn = subjectOf({ file: "src/a.ts", enclosing: null });
  assert.notEqual(contextKey(fn, "paired", "it('a throws')"), contextKey(fn, "paired", "it('a throws', () => expect(a).toThrow())"));
  assert.equal(contextKey(fn, "located", "x"), contextKey(fn, "located", "y"), "the other arms do not show tests");
});

test("cache: a key covers the draft, the arm and the axis, but not the threshold", () => {
  const r = scoreRule();
  const k = verdictKey(r, "located", "TEXT");
  assert.equal(k, verdictKey(scoreRule({ at: 2.9 }), "located", "TEXT"));
  assert.notEqual(k, verdictKey(scoreRule({ ask: "other" }), "located", "TEXT"));
  assert.notEqual(k, verdictKey(r, "bare", "TEXT"));
  assert.notEqual(k, verdictKey(r, "located", "OTHER"));
  // The axis was in the key and untested, because every call here used the
  // default. It has to be in it: the same subject at the same arm sits beside
  // its own file's matches under file grouping and beside unrelated ones under
  // rule grouping, and those are different questions.
  assert.notEqual(k, verdictKey(r, "located", "TEXT", "rule"));
  assert.equal(k, verdictKey(r, "located", "TEXT", "file"));

  // And the arm in the key has to be the arm the question was ASKED at, not
  // the one the rule asked for. A batch over the state budget steps down, so a
  // `located` rule can be answered at `local`; filing that answer under the
  // `located` key served it, later, as the answer to a question nobody asked.
  // Distinct keys are what make that a miss instead.
  assert.notEqual(verdictKey(r, "located", "TEXT"), verdictKey(r, "local", "TEXT"));
  // What the matcher captured is in the question by name -- for a comment
  // rule the comment IS the claim -- so it is in the key. Found by running
  // the tool on itself: a comment rewritten to be true kept its old verdict
  // at the same 0.73 through two runs, because the declaration under it
  // had not changed.
  assert.notEqual(
    verdictKey(r, "located", "TEXT", "file", null, null, { DOC: "// returns null" }),
    verdictKey(r, "located", "TEXT", "file", null, null, { DOC: "// throws" }),
  );
  assert.equal(
    verdictKey(r, "located", "TEXT", "file", null, null, { DOC: "// throws" }),
    verdictKey(r, "located", "TEXT", "file", null, null, { DOC: "// throws" }),
  );

  // A promoted subject (`subject: enclosing`) has the enclosing function as
  // its text and the match as `matchText`, and the question carries BOTH. Two
  // `catch` clauses in one function are two questions; keyed on the text
  // alone they were one, and the second was never asked -- it was handed the
  // first one's verdict as a twin. Found by the family-C candidate rules:
  // every same-function pair had byte-identical scores over three passes,
  // one of them a labelled defect nobody had been asked about.
  assert.notEqual(
    verdictKey(r, "located", "function f() { … }", "file", "catch (a) { return null }"),
    verdictKey(r, "located", "function f() { … }", "file", "catch (b) { throw b }"),
  );
  // And an unpromoted subject, with no match of its own, keys as before, so
  // duplicated code across files still costs one question.
  assert.equal(verdictKey(r, "located", "TEXT", "file", null), verdictKey(r, "located", "TEXT"));
});

test("cache: a missing, malformed or legacy store means no verdict, never a throw", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-test-"));
  try {
    const fromMissing = Cache.load(join(dir, "nope"));
    assert.equal(fromMissing.get("k", "score"), null);
    assert.equal(fromMissing.loadError, null, "a ledger not yet written is empty, not an error");

    mkdirSync(join(dir, "broken"));
    writeFileSync(join(dir, "broken", "20260101T000000000Z-00000000.jsonl"), "{not json\n");
    const fromMalformed = Cache.load(join(dir, "broken"));
    assert.equal(fromMalformed.get("k", "score"), null);
    assert.ok(fromMalformed.loadError);

    // A 0.9 single-file cache handed to the ledger is named, not read: the
    // CLI migrates it before this point, so reaching here means it did not.
    writeFileSync(join(dir, "baseline.json"), JSON.stringify({ schema: "jev-lint-cache-4", entries: { k: { value: 3, kind: "score" } } }));
    const fromLegacy = Cache.load(join(dir, "baseline.json"));
    assert.equal(fromLegacy.get("k", "score"), null);
    assert.match(fromLegacy.loadError ?? "", /ledger migrate/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: an entry of the wrong kind is a miss, not a wrong answer", () => {
  const c = new Cache(null);
  c.set("k", { value: 0.8, confidence: null, kind: "noul" });
  assert.equal(c.get("k", "score"), null);
  assert.deepEqual(c.get("k", "noul"), { value: 0.8, confidence: null, kind: "noul" });
});

test("cache: a round trip through the ledger preserves verdicts, and prune drops orphans", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-test-"));
  try {
    const path = join(dir, "verdicts");
    const c = new Cache(path);
    c.set("keep", { value: 2.5, confidence: 0.7, kind: "score" }, { rule: "r" });
    c.set("drop", { value: 1.0, confidence: 0.4, kind: "score" }, { rule: "r" });
    assert.equal(c.save({ model: "jev-test" }), true);

    const back = Cache.load(path);
    assert.equal(back.loadError, null);
    assert.deepEqual(back.get("keep", "score"), { value: 2.5, confidence: 0.7, kind: "score" });
    assert.equal(back.prune(["keep"]), 1);
    assert.equal(back.entries.size, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: a warm run writes nothing, and a run that learns writes only what it learned", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-test-"));
  try {
    const path = join(dir, "verdicts");
    const first = new Cache(path);
    first.set("a", { value: 1, confidence: null, kind: "score" });
    first.save();
    const warm = Cache.load(path);
    assert.ok(warm.get("a", "score"));
    assert.equal(warm.save(), true);
    assert.equal(readdirSync(path).length, 1, "answering from the ledger adds no file");
    const learning = Cache.load(path);
    learning.set("b", { value: 2, confidence: null, kind: "score" });
    learning.save();
    const added = readdirSync(path).sort().map((n) => readFileSync(join(path, n), "utf8"));
    assert.equal(added.length, 2);
    assert.ok(!added[1].includes('"a"') && added[1].includes('"b"'), "the new file holds only the new verdict");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cache: a non-numeric verdict is never stored", () => {
  const c = new Cache(null);
  // Deliberately the wrong type for `value`: the point is that a non-numeric
  // verdict is never stored, and the type says it cannot happen.
  c.set("k", { value: "2", kind: "score" } as unknown as Answer);
  c.set("k2", null);
  assert.equal(c.entries.size, 0);
});
