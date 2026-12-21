/**
 * `jev-lint replay`: re-score a recorded run under other cutoffs, free.
 */
import { readFileSync } from "node:fs";
import { gapReport } from "../calibrate.ts";
import { decide, collect, blocks } from "../gate.ts";
import { isUsableAnswer, validInstructionScores } from "../questions.ts";
import { selectInstructionVerdict } from "../cache.ts";
import { scaleOf } from "../rules.ts";
import { formatPretty, formatJson, formatGithub, formatGaps } from "../report.ts";
import { COMPETING_RUN_SCHEMA, INSTRUCTION_RUN_SCHEMA, type Answer, type Finding, type InstructionVerdict, type Rule, type Subject } from "../types.ts";
import type { Options, Log } from "./args.ts";
import { emitFits, mergeRuns } from "./cmd-calibrate.ts";
import { formatSarif } from "../sarif.ts";

function replayVerdict(row: Record<string, unknown>, answer: Answer, rule: Rule, cutoff: number): InstructionVerdict | undefined {
  const alternatives = row.instructionAlternatives;
  if (!Array.isArray(alternatives) || alternatives.length + 1 !== row.instructionVerdictCount
    || answer.kind !== rule.kind || !validInstructionScores(row.instructionScores)) return;
  const candidates: InstructionVerdict[] = [
    { value: answer.value, confidence: answer.confidence, instructionScores: row.instructionScores }, ...alternatives,
  ];
  if (!candidates.every(candidate => candidate && validInstructionScores(candidate.instructionScores)
    && candidate.instructionScores.length === row.instructionCount
    && isUsableAnswer({ ...candidate, kind: rule.kind }, rule.kind, scaleOf(rule)))
    || new Set(candidates.map(v => v.value)).size !== candidates.length) return;
  return selectInstructionVerdict(candidates, cutoff);
}

export function cmdReplay(opts: Options, out: Log, log: Log): number {
  const path = opts.paths[0];
  if (!path) {
    log("replay needs a record path");
    return 2;
  }
  let record: any;
  try {
    record = JSON.parse(readFileSync(path, "utf8"));
  } catch (err: unknown) {
    log(`could not read ${path}: ${String(err).slice(0, 160)}`);
    return 2;
  }
  const competing = record?.schema === COMPETING_RUN_SCHEMA;
  const withInstructions = competing || record?.schema === INSTRUCTION_RUN_SCHEMA;
  if (!withInstructions && record?.schema !== "jev-lint-run-1") {
    log(`${path}: unexpected schema ${record?.schema}`);
    return 2;
  }
  if (!Array.isArray(record.rules) || !Array.isArray(record.answers)
    || record.rules.some((rule: any) => !rule || typeof rule.id !== "string"
      || (rule.category !== undefined && rule.category !== "advisory")
      || (rule.nextCheck !== undefined && (typeof rule.nextCheck !== "string" || !rule.nextCheck.trim())))) {
    log(`${path}: invalid rules or answers in run record`);
    return 2;
  }

  // Replay uses the RECORDED rule drafts, not whatever is on disk now. A
  // recorded answer answered the question as it was worded then, and scoring it
  // against a rewritten sentence would silently mix two questions.
  const rules: Rule[] = record.rules.map((r: any) => ({
    ...r,
    matcher: r.subject === "commit" || r.subject === "block" ? null : {},
    criteria: null,
    unsureBelow: null,
    message: null,
    docs: null,
  }));
  const byKey = new Map<string, Rule>(rules.map((r) => [r.languageDir ? `${r.languageDir}/${r.id}` : r.id, r]));
  const byId = new Map<string, Rule[]>();
  for (const rule of rules) byId.set(rule.id, [...(byId.get(rule.id) ?? []), rule]);
  for (const answer of record.answers) {
    const candidates = byId.get(answer.rule) ?? [];
    if (!answer.ruleKey && candidates.length !== 1) {
      log(`${path}: ambiguous recorded rule ${answer.rule}; record again to retain its language namespace`);
      return 2;
    }
    if (answer.ruleKey && !byKey.has(answer.ruleKey)) {
      log(`${path}: unknown recorded rule ${answer.ruleKey}`);
      return 2;
    }
  }
  const results: { subject: Subject; answer: Answer | null }[] = record.answers.map((a: any) => ({
    subject: {
      rule: (a.ruleKey ? byKey.get(a.ruleKey) : byId.get(a.rule)?.[0]) as Rule,
      file: a.file,
      line: a.line,
      endLine: a.endLine,
      text: "",
      arm: a.arm,
    },
    answer: typeof a.value === "number" ? { value: a.value, confidence: a.confidence ?? null, kind: a.kind } : null,
  }));

  const cutoffs = { ...(record.cutoffs ?? {}), ...opts.at };
  const options = { cutoffs, unsureBelow: opts.unsureBelow ?? record.unsureBelow, loose: opts.loose };
  const recorded = results.map(({ subject, answer }) => decide(subject, answer, options));
  const all = recorded.map((original, i): Finding => {
    const { subject, answer } = results[i];
    if (subject.rule.subject !== "change" || !answer) return original;
    const row = record.answers[i];
    let finding = original;
    let scores = row.instructionScores;
    if (competing &&
      !(row.instructionVerdictCount === 1 && Array.isArray(row.instructionAlternatives) && !row.instructionAlternatives.length)) {
      const selected = replayVerdict(row, answer, subject.rule, original.at);
      if (!selected) return decide(subject, null, options);
      finding = decide(subject, { value: selected.value, confidence: selected.confidence, kind: answer.kind }, options);
      scores = selected.instructionScores;
    }
    if (!finding.reported || (!withInstructions && scores === undefined)) return finding;
    if (!validInstructionScores(scores) || (withInstructions && scores.length !== row.instructionCount)) {
      return decide(subject, null, options);
    }
    if (!scores.some(value => value !== null && value >= finding.at)) {
      if (scores.includes(null)) return decide(subject, null, options);
      const review: Finding = { ...finding, reported: false, messageId: "review" };
      delete review.nextCheck;
      return review;
    }
    return finding;
  });
  const gated = collect(all, options);
  const exit = blocks(gated.findings, opts.failOn) ? 1 : gated.stats.missing > 0 ? 3 : 0;
  const result = {
    ...gated,
    rules,
    subjects: results.map(r => ({ rule: r.subject.rule })) as Subject[],
    spent: record.spent,
    cachedCount: 0,
  };

  // A `calibrate --repeat n` record carries every pass, and its top-level
  // `answers` is only the last one. The gap and fit tables average the passes,
  // exactly as calibrate did when it printed them -- scoring one pass here
  // would make a replayed table disagree with the one the cutoff came from.
  const passes: Finding[][] = Array.isArray(record.passes) ? record.passes : [];
  const analysed = passes.length > 0 ? mergeRuns(passes) : recorded;
  const gaps = gapReport(analysed, rules, { cutoffs });
  const trailer = [
    `replayed ${record.answers.length} recorded answer(s) from ${record.recorded} (model ${record.model ?? "unknown"}), 0 requests`,
    ...(passes.length > 1 ? [`gap and fit tables are the mean of ${passes.length} recorded pass(es)`] : []),
    ...(Object.keys(opts.at).length > 0 ? [`cutoffs overridden: ${Object.keys(opts.at).join(", ")}`] : []),
  ];

  if (opts.format === "sarif") { try { out(formatSarif(result)); for (const line of trailer) log(line); return exit; } catch (error) { log(`sarif: ${(error as Error).message}`); return 2; } }
  if (opts.format === "json") {
    // One document on stdout, and nothing after it: the gap rows are in
    // it, and what a reader would want said goes to stderr. The tables
    // used to follow the JSON, and a consumer parsing it got two documents.
    out(JSON.stringify({ ...JSON.parse(formatJson(result)), gaps }, null, 2));
    emitFits(opts.labels, analysed, rules, log, log);
    for (const line of trailer) log(line);
    return exit;
  }
  if (opts.format === "github") out(formatGithub(result));
  else out(formatPretty(result, { color: opts.color, showMissing: opts.showMissing, summary: opts.summary }));
  out("");
  out(formatGaps(gaps, { color: opts.color }));
  out("");
  emitFits(opts.labels, analysed, rules, out, log);
  for (const line of trailer) out(line);
  return exit;
}
