/**
 * The verdict cache, and why it is not only a speed optimisation.
 *
 * The model is not deterministic: the same subject can come back with a
 * different probability on a different day. The cache is what makes two runs of
 * this linter agree with each other -- without it, a reviewer and an author
 * looking at the same commit can see different findings, which would make the
 * tool useless for exactly the argument it is meant to settle.
 *
 * Keys are content-addressed over everything the model was shown:
 *
 *     sha256(schema, rule draft, arm, grouping, subject text)
 *
 * so editing a rule's sentence or its matcher invalidates that rule's verdicts
 * and nothing else, moving a function between files keeps its verdict on the
 * `bare` arm -- on the arms that show more, the context shown is in the key,
 * see `contextKey` -- and --
 * deliberately -- changing a THRESHOLD invalidates nothing at all.
 * Recalibration must be free, or it will not be done.
 *
 * What is NOT in the key is the rest of the file, even though the file is in
 * the state on the `located` and `full` arms -- nor the related tests the
 * `paired` arm carries, so a test added later does not retire a verdict that
 * said no test reached a path. That is a known and accepted imprecision:
 * keying on whole-file content would invalidate every verdict in a file on
 * every keystroke, which is not a cache. `jev-lint check --force` is the
 * escape hatch.
 *
 * Three properties the rest of the tool relies on:
 *
 *   - **Reads tolerate misses.** Missing, unreadable, malformed, wrong schema: all of
 *     them mean "no verdict" and the run continues. A review tool that can
 *     break the build is worse than no review tool.
 *   - **An incomplete entry is a miss, not a zero.** An entry without the
 *     fields the current rule kind needs is treated as absent rather than
 *     scored as nothing found.
 *   - **It is trusted input.** Anything that can edit this file can silence a
 *     rule or invent a finding. It belongs next to the rule files in review,
 *     not in a build-artifact directory.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readdirSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { Ledger, compareOrder, isLedgerTime, type Resolved } from "./ledger.ts";
import { ruleTextHash } from "./rules.ts";
import { isCloudModel } from "./jev.ts";
import { isUsableAnswer, validInstructionScores } from "./questions.ts";
import type { Answer, Batch, CachedAttribution, CachedVerdict, CacheEntry, Grouping, InstructionScores, InstructionVerdict, LedgerOrder, Question, Rule, RuleKind, StateArm, Subject } from "./types.ts";

export interface StrictCacheScope { namespace: string; repository: string; endpoint: string; model: string; policyDigest?: string }

export function strictVerdictKey(batch: Batch, subject: Subject, scope: StrictCacheScope): string {
  return createHash("sha256").update(JSON.stringify({ schema: "jev-lint-strict-1", questions: "jev-lint-questions-1", scope,
    state: batch.state, payload: batch.questions, subject: subject.id })).digest("hex");
}

export function attributionDigest(model: string, verdict: string, questions: Question[]): string {
  const checks = questions.map(({ instructions: { subject, ...instructions }, ...question }) => ({ ...question, instructions }));
  return createHash("sha256").update(JSON.stringify(["jev-lint-instructions-2", model, verdict, checks])).digest("hex");
}

export const DEFAULT_CACHE_PATH = ".jev-lint/verdicts";
/** Where 0.4 kept it; found, it is named and not read. */
export const OLD_CACHE_PATH = ".jev-lint-cache.json";

/**
 * The cache's own schema: what a key is made of. Separate from the rule
 * draft's `SCHEMA` because the two change for different reasons. Bumped
 * when the key changes shape -- 0.3.1 added the context the arm shows --
 * so a cache from before loads as "written for an older schema, ignored"
 * and is rebuilt, instead of every entry silently missing and the file
 * carrying its dead weight forever.
 */
export const CACHE_SCHEMA = "jev-lint-cache-4";
export const CLOUD_CACHE_SCHEMA = "jev-lint-google-cloud-cache-1";

export function cacheNamespace(model?: string | null): string {
  return isCloudModel(model) ? CLOUD_CACHE_SCHEMA : CACHE_SCHEMA;
}

/**
 * What a subject's question shows beyond its text, at this arm: the part of
 * the key that keeps two identical nodes in different surroundings apart.
 * On `bare` that is only what the question carries without the file -- a
 * promoted match's offset in its container, a test's suites -- and null
 * when there is none of that, where the text is all there is.
 */
export function contextKey(
  subject: Pick<Subject, "file" | "context" | "enclosing" | "promoted" | "line" | "subjectLine">,
  arm: StateArm,
  /** `paired` only: the related-test excerpts the state carries, which are the evidence. */
  evidence: string | null = null,
): string | null {
  // A promoted subject's question says "the code in `matched` at line N", so
  // where in the container the match sits is part of the question: two
  // identical throws in one function, one per branch, were one question.
  // The offset from the container's first line, not the line itself, so an
  // edit elsewhere in the file does not retire the verdict.
  const where = subject.promoted ? `@${subject.line - (subject.subjectLine ?? subject.line)}` : "";
  // The suites around a test are in the question on every arm, the file
  // included or not, so two tests of one title under different describes
  // are two questions.
  const path = subject.enclosing?.path ? `<${subject.enclosing.path.join(">")}` : "";
  if (arm === "bare") return where + path || null;
  const around = arm === "local" ? subject.context ?? `${subject.file}\u0000${subject.enclosing?.name ?? ""}` : `${subject.file}\u0000${subject.enclosing?.name ?? ""}`;
  // The tests shown on `paired` are what the answer is about; a different
  // excerpt of them is a different question, however the code stayed.
  const shown = arm === "paired" && evidence !== null ? `\u0000${evidence}` : "";
  return around + where + path + shown;
}

export function verdictKey(
  rule: Rule,
  arm: StateArm,
  subjectText: string,
  group: Grouping = "file",
  matchText: string | null = null,
  context: string | null = null,
  captured: Record<string, string> | null = null,
  cloudModel: string | null = null,
): string {
  // `group` is in the key because it changes what the model saw. The same
  // subject at the same arm sits next to its own file's other matches under
  // file grouping and next to unrelated matches from other files under rule
  // grouping, and those are not the same question.
  //
  // `matchText` is in it for a promoted subject (`subject: enclosing`), whose
  // text is the enclosing function and whose question also names the match
  // inside it. Two matches in one function share the text and are two
  // questions; keyed on the text alone, the second was never asked and took
  // the first one's verdict as a twin. Null for an unpromoted subject.
  //
  // `context` is what the arm shows beyond the text: nothing on `bare`, so
  // duplicated code across files costs one question there; on `local` the
  // enclosing function, on the file-bearing arms the file and the container.
  // Two textually identical nodes in different functions were one question
  // at every arm, and a `logger.info("cache hit")` pasted into the miss
  // branch answered exactly what its twin in the hit branch did. `contextKey`
  // decides it per arm; it only ever matters where the model can see it.
  //
  // `captured` is what the matcher picked out by name, which the question
  // carries beside the code: `$DOC` for a comment rule, `$TITLE` for a test
  // rule. A comment rewritten above an unchanged declaration is a new
  // question -- the comment is the claim -- and keyed on the declaration's
  // text alone it kept the old verdict through every run.
  const captures = captured ? Object.keys(captured).sort().map((k) => `${k}=${captured[k]}`).join("\u0000") : "";
  const schema = cloudModel ? JSON.stringify([CLOUD_CACHE_SCHEMA, cloudModel]) : CACHE_SCHEMA;
  return createHash("sha256")
    .update([schema, rule.id, ruleTextHash(rule), arm, group, subjectText, matchText ?? "", context ?? "", captures].join("\n"))
    .digest("hex")
    .slice(0, 24);
}

export function readCacheEntry(raw: unknown): CacheEntry | null {
  const e = raw as Partial<CacheEntry> | null;
  return e && typeof e === "object" && typeof e.value === "number" && Number.isFinite(e.value) && typeof e.kind === "string" ? (e as CacheEntry) : null;
}

function generation(entry: CacheEntry): number {
  const n = entry.instructionGeneration;
  return typeof n === "number" && Number.isSafeInteger(n) && n > 0 ? n : 0;
}

function orderOf(order: LedgerOrder | null | undefined, fallback: LedgerOrder): LedgerOrder {
  if (!order || !isLedgerTime(order.at) || typeof order.file !== "string") return fallback;
  return order.file ? order : { at: order.at, file: fallback.file };
}

function proofs(entry: CachedVerdict): CachedAttribution[] {
  const others = Array.isArray(entry.otherAttributions) ? entry.otherAttributions : [];
  return [entry.attribution, ...others].filter((p): p is CachedAttribution =>
    typeof p?.digest === "string" && validInstructionScores(p.values));
}

function proofFor(entry: CachedVerdict, digest: string, count: number): CachedAttribution | undefined {
  return proofs(entry).find(p => p.digest === digest && p.values.length === count);
}

function orderedVerdict(value: CachedVerdict, source: LedgerOrder) {
  const verdictOrder = orderOf(value.verdictOrder, source);
  const [attribution, ...others] = proofs(value).map(proof => ({
    ...proof, orders: proof.values.map((score, i) => score === null ? null : orderOf(proof.orders?.[i], source)),
  }));
  return { ...verdictFields(value), verdictOrder, attribution, otherAttributions: others.length ? others : undefined };
}

function withOrder(row: Resolved<CacheEntry>): Resolved<CacheEntry> {
  const { value, at, file } = row;
  if (!value.attribution && !value.otherAttributions && value.instructionGeneration === undefined) return row;
  const primary = orderedVerdict(value, { at, file });
  const entry: CacheEntry = { ...value, ...primary, at: primary.verdictOrder.at };
  if (value.instructionGeneration === 0 && Array.isArray(value.otherColdVerdicts)) {
    entry.otherColdVerdicts = value.otherColdVerdicts.filter(v => readCacheEntry(v) && v.kind === entry.kind)
      .map(v => orderedVerdict(v, { at, file }));
  } else delete entry.otherColdVerdicts;
  return { ...primary.verdictOrder, value: entry };
}

function confirmedThrough(value: number, scores: InstructionScores | undefined): number {
  let highest = -1;
  for (const score of scores ?? []) {
    if (score !== null) highest = Math.max(highest, score);
  }
  return Math.min(value, highest);
}

export interface InstructionCheck { digest: string; count: number; cutoff: number; maxScore?: number }

export function selectInstructionVerdict(candidates: InstructionVerdict[], cutoff: number): InstructionVerdict | undefined {
  const ranked = candidates.map(verdict => {
    const support = confirmedThrough(verdict.value, verdict.instructionScores);
    const pending = verdict.value >= cutoff && verdict.instructionScores.includes(null);
    return { verdict, support, pending };
  });
  const confirmed = ranked.some(r => r.support >= cutoff);
  const unfinished = ranked.filter(r => r.pending);
  if (!confirmed && unfinished.length) {
    return unfinished.sort((a, b) => b.verdict.value - a.verdict.value)[0].verdict;
  }
  return ranked.sort((a, b) => b.support - a.support || b.verdict.value - a.verdict.value)[0]?.verdict;
}

readCacheEntry.merge = (latest: Resolved<CacheEntry>, earlier?: Resolved<CacheEntry>): Resolved<CacheEntry> => {
  const a = withOrder(latest);
  if (!earlier) return a;
  const b = withOrder(earlier);
  const difference = generation(a.value) - generation(b.value);
  if (difference !== 0) return difference > 0 ? a : b;
  const left = typeof a.value.instructionRefresh === "string" ? a.value.instructionRefresh : "";
  const right = typeof b.value.instructionRefresh === "string" ? b.value.instructionRefresh : "";
  if (left !== right) return left > right ? a : b;
  if (a.value.instructionGeneration === 0 && b.value.instructionGeneration === 0) return mergeColdVerdicts(a, b);
  return mergeAnswers(a, b);
};

function verdictFields({ value, confidence, kind, verdictOrder, attribution, otherAttributions }: CachedVerdict): CachedVerdict {
  return { value, confidence, kind, verdictOrder, attribution, otherAttributions };
}

function mergeColdVerdicts(a: Resolved<CacheEntry>, b: Resolved<CacheEntry>): Resolved<CacheEntry> {
  const byScore = new Map<number, Resolved<CacheEntry>>();
  for (const row of [a, b]) {
    const { otherColdVerdicts, ...primary } = row.value;
    const alternatives = Array.isArray(otherColdVerdicts) ? otherColdVerdicts : [];
    for (const candidate of [primary, ...alternatives]) {
      if (!readCacheEntry(candidate) || candidate.kind !== primary.kind) continue;
      const next = withOrder({ ...row, value: { ...primary, ...verdictFields(candidate) } });
      const prior = byScore.get(candidate.value);
      byScore.set(candidate.value, prior ? mergeAnswers(next, prior) : next);
    }
  }
  const [winner, ...rest] = [...byScore.values()].sort((x, y) =>
    confirmedThrough(y.value.value, y.value.attribution?.values) - confirmedThrough(x.value.value, x.value.attribution?.values) || y.value.value - x.value.value);
  if (rest.length) winner.value.otherColdVerdicts = rest.map(row => verdictFields(row.value));
  return winner;
}

function mergeAnswers(a: Resolved<CacheEntry>, b: Resolved<CacheEntry>): Resolved<CacheEntry> {
  const winner = compareOrder(a, b) >= 0 ? a : b;
  if (!a.value.attribution && !b.value.attribution) return winner;
  const grouped = new Map<string, CachedAttribution>();
  for (const proof of [...proofs(a.value), ...proofs(b.value)]) {
    const key = JSON.stringify([proof.digest, proof.values.length]);
    const prior = grouped.get(key);
    grouped.set(key, prior ? mergeScores(prior, proof) : proof);
  }
  const [attribution, ...others] = [...grouped.values()].sort((x, y) =>
    x.digest < y.digest ? -1 : x.digest > y.digest ? 1 : x.values.length - y.values.length);
  return { ...winner, value: { ...winner.value, attribution, otherAttributions: others.length ? others : undefined } };
}

function mergeScores(base: CachedAttribution, previous: CachedAttribution): CachedAttribution {
  const values = [...base.values], orders = [...base.orders!];
  for (const [i, order] of previous.orders!.entries()) {
    if (order && (!orders[i] || compareOrder(order, orders[i]!) > 0)) {
      values[i] = previous.values[i]!;
      orders[i] = order;
    }
  }
  return { digest: base.digest, values, orders };
}

function initializeRefreshCounter(counter: string): void {
  const existing = lstatSync(counter, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isDirectory()) throw new Error("invalid counter directory");
    try {
      if (readdirSync(counter).length) return;
      rmdirSync(counter);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "ENOTEMPTY" || code === "EEXIST") return;
      if (code !== "ENOENT") throw err;
    }
  }

  const staging = `${counter}-${randomUUID()}`;
  mkdirSync(staging);
  try {
    mkdirSync(join(staging, "0"));
    renameSync(staging, counter);
  } catch (err) {
    rmSync(staging, { recursive: true, force: true });
    if (!lstatSync(counter, { throwIfNoEntry: false })?.isDirectory()) throw err;
  }
}

/**
 * The verdict cache over a {@link Ledger} directory. Since 0.10 the cache is a
 * directory of append-only files rather than one file rewritten whole: a run
 * that answers from it writes nothing. Each save appends only what it learned,
 * so branches merge without conflicts.
 */
export class Cache {
  /** null disables persistence entirely; the cache then only dedupes in memory. */
  path: string | null;
  entries: Map<string, CacheEntry>;
  hits: number;
  misses: number;
  writes: number;
  loadError: string | null;
  unstable = false;
  private ledger: Ledger<CacheEntry> | null;

  constructor(path: string | null = DEFAULT_CACHE_PATH) {
    this.path = path;
    this.entries = new Map();
    this.hits = 0;
    this.misses = 0;
    this.writes = 0;
    this.loadError = null;
    this.ledger = null;
  }

  static load(path: string = DEFAULT_CACHE_PATH, model?: string | null): Cache {
    const cache = new Cache(path);
    try {
      if (statSync(path).isFile()) {
        cache.loadError = `cache at ${path} is a single file, the form before 0.10; it is not read. Run \`jev-lint ledger migrate ${path}\` to carry its verdicts into a ledger directory`;
        cache.path = null;
        return cache;
      }
    } catch { /* missing: an empty ledger */ }
    const namespace = cacheNamespace(model);
    let ledger = Ledger.load(path, namespace, readCacheEntry);
    for (let attempt = 1; attempt < 3 && ledger.changedDuringLoad; attempt++) {
      ledger = Ledger.load(path, namespace, readCacheEntry);
    }
    if (ledger.changedDuringLoad) {
      cache.unstable = true;
      cache.loadError = "Verdict cache changed repeatedly while reading. Retry after compaction finishes.";
      cache.path = null;
      return cache;
    }
    cache.ledger = ledger;
    for (const e of ledger.entries()) cache.entries.set(e.key, e.value);
    if (ledger.loadErrors.length) cache.loadError = ledger.loadErrors.slice(0, 3).join("; ");
    return cache;
  }

  async startInstructionRefresh(): Promise<Partial<CacheEntry>> {
    if (!this.path) return {};
    let floor = 0;
    for (const entry of this.entries.values()) floor = Math.max(floor, generation(entry));
    const counter = join(this.path, ".jev-lint-refresh");
    try {
      mkdirSync(this.path, { recursive: true });
      initializeRefreshCounter(counter);
      for (let attempt = 0; attempt < 12; attempt++) {
        if (attempt) await wait(5);
        const markers = readdirSync(counter, { withFileTypes: true });
        if (!markers.length) continue;
        const [marker] = markers;
        if (markers.length !== 1 || !marker.isDirectory() || !/^\d+$/.test(marker.name)) throw new Error("invalid counter");
        const next = Math.max(floor, Number(marker.name)) + 1;
        if (!Number.isSafeInteger(next)) throw new Error("counter exhausted");
        const source = join(counter, marker.name);
        try {
          if (readdirSync(source).length) throw new Error("invalid counter contents");
          renameSync(source, join(counter, String(next)));
          return { instructionGeneration: next, instructionRefresh: randomUUID() };
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
        }
      }
      throw new Error("counter busy");
    } catch (cause) {
      throw new Error(`Cannot reserve a Cloud refresh in ${counter} (${(cause as Error).message}). Check the counter directory and retry.`, { cause });
    }
  }

  get(key: string, kind: RuleKind, check?: () => InstructionCheck): Answer | null {
    const e = this.entries.get(key);
    if (!e) {
      this.misses += 1;
      return null;
    }
    // Kind mismatch means the rule changed shape under the same text hash,
    // which should not happen -- but scoring a noul as a score would be a
    // silent wrong answer, so it is a miss.
    if (e.kind !== kind) {
      this.misses += 1;
      return null;
    }
    this.hits += 1;
    if (check && Array.isArray(e.otherColdVerdicts) && e.otherColdVerdicts.length) {
      const context = check();
      const chosen = selectInstructionVerdict(this.instructionVerdicts(key, context), context.cutoff);
      if (chosen) return { value: chosen.value, confidence: chosen.confidence, kind };
    }
    return { value: e.value, confidence: e.confidence ?? null, kind };
  }

  instructionVerdicts(key: string, { digest, count, maxScore }: Omit<InstructionCheck, "cutoff">): InstructionVerdict[] {
    const entry = this.entries.get(key);
    if (!entry) return [];
    const others = Array.isArray(entry.otherColdVerdicts) ? entry.otherColdVerdicts : [];
    return [entry, ...others].filter(v => isUsableAnswer(v, entry.kind, maxScore)).map(v => ({
      value: v.value, confidence: v.confidence,
      instructionScores: proofFor(v, digest, count)?.values.slice() ?? Array(count).fill(null),
    }));
  }

  set(key: string, answer: Answer | null, provenance: Partial<CacheEntry> = {}): void {
    if (!answer || typeof answer.value !== "number") return;
    const at = new Date().toISOString();
    const entry: CacheEntry = {
      value: answer.value,
      confidence: answer.confidence ?? null,
      kind: answer.kind,
      ...provenance,
      at,
    };
    delete entry.verdictOrder;
    delete entry.otherColdVerdicts;
    delete entry.otherAttributions;
    const previous = this.entries.get(key);
    if (entry.instructionGeneration === undefined && (previous?.attribution || previous?.instructionGeneration !== undefined)) {
      entry.instructionGeneration = generation(previous) + 1;
    }
    this.stage(key, entry);
  }

  private stage(key: string, entry: CacheEntry): void {
    this.entries.set(key, entry);
    this.pending.set(key, entry);
    this.writes += 1;
  }

  private verdict(key: string, score?: number): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (!entry || score === undefined || entry.value === score) return entry;
    if (!Array.isArray(entry.otherColdVerdicts)) return;
    const selected = entry.otherColdVerdicts.find(v => v?.kind === entry.kind && v.value === score);
    if (selected) return { ...entry, ...verdictFields(selected), at: selected.verdictOrder?.at,
      otherColdVerdicts: [verdictFields(entry), ...entry.otherColdVerdicts.filter(v => v !== selected)] };
  }

  getAttribution(key: string, digest: string, count: number, score?: number): InstructionScores | null {
    const entry = this.verdict(key, score);
    return entry ? proofFor(entry, digest, count)?.values ?? null : null;
  }

  setAttribution(key: string, digest: string, values: InstructionScores, score?: number): void {
    const entry = this.verdict(key, score);
    if (!entry) return;
    const previous = proofFor(entry, digest, values.length);
    const checked = { at: new Date().toISOString(), file: "" };
    const orders = values.map((score, i) => {
      if (score === null) return null;
      return previous?.values[i] === score ? previous.orders?.[i] ?? checked : checked;
    });
    const others = proofs(entry).filter(proof => proof !== previous);
    const updated = { attribution: { digest, values, orders }, otherAttributions: others.length ? others : undefined };
    if (this.pending.get(key) === entry) Object.assign(entry, updated);
    else {
      const verdictOrder = entry.verdictOrder ?? this.ledger?.storedOrder(key);
      this.stage(key, { ...entry, ...updated, verdictOrder, at: verdictOrder?.at ?? entry.at });
    }
  }

  private readonly pending = new Map<string, CacheEntry>();

  get hasPendingWrites(): boolean { return this.pending.size > 0; }

  /** Append what this run learned as one ledger file. True when nothing failed, including when there was nothing to write. */
  save({ model = null }: { model?: string | null } = {}): boolean {
    if (!this.path) return false;
    try {
      const ledger = this.ledger ?? Ledger.load(this.path, cacheNamespace(model), readCacheEntry);
      this.ledger = ledger;
      // A key the ledger cannot hold is one lost verdict, not a lost save.
      for (const [key, entry] of this.pending) {
        const previous = ledger.get(key);
        if (!entry.verdictOrder && typeof previous?.at === "string" && entry.at && (entry.attribution || previous.attribution)) {
          const last = Date.parse(previous.at);
          if (Date.parse(entry.at) <= last) entry.at = new Date(last + 1).toISOString();
        }
        try { ledger.put(key, entry, entry.at); } catch { /* skipped */ }
      }
      ledger.flush({ model });
      for (const [key, entry] of this.pending) {
        if (entry.attribution || entry.instructionGeneration !== undefined) this.entries.set(key, ledger.get(key) ?? entry);
      }
      this.pending.clear();
      return true;
    } catch (err: unknown) {
      this.loadError = `could not write cache to ${this.path} (${String(err).slice(0, 120)})`;
      return false;
    }
  }

  /** Drop entries no live key refers to, in memory. Returns how many went. `jev-lint ledger compact` prunes on disk. */
  prune(liveKeys: Iterable<string>): number {
    const live = new Set(liveKeys);
    let dropped = 0;
    for (const k of [...this.entries.keys()]) {
      if (!live.has(k)) {
        this.entries.delete(k);
        this.pending.delete(k);
        dropped += 1;
      }
    }
    return dropped;
  }
}
