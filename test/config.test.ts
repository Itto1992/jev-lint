import { strict as assert } from "node:assert";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs, { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, rmSync, mkdirSync, realpathSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { mock } from "node:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyConfig, findConfig, hookShim, initialConfig, initialHook, initialPushHook, loadConfig, precommitRules } from "../src/config.ts";
import { blocks } from "../src/gate.ts";
import { loadRules, shippedRulesPath } from "../src/rules.ts";
import { main } from "../src/cli/main.ts";
import { configurable, hookPackage } from "./builders.ts";
import { test, testAsync } from "./harness.ts";

const writeConfig = (dir: string, body: string): string => {
  const p = join(dir, ".jev-lint.yaml");
  writeFileSync(p, body);
  return p;
};

test("config: explicit models take precedence over credential-based inference", () => {
  const previous = { ...process.env };
  try {
    delete process.env.JEV_LINT_MODEL;
    delete process.env.GEMINI_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    for (const apiKeyEnv of ["GEMINI_API_KEY", "OPENROUTER_API_KEY"]) {
      const explicit = configurable({ model: "jev-1.14.0" });
      applyConfig(explicit, { apiKeyEnv }, new Set(["--model"]));
      assert.equal(explicit.model, "jev-1.14.0");
      const configured = configurable();
      applyConfig(configured, { model: "jev-1.14.0", apiKeyEnv }, new Set());
      assert.equal(configured.model, "jev-1.14.0");
      const overridden = configurable({ model: "jev-1.14.0" });
      applyConfig(overridden, { model: "google:gemini-decision-1", apiKeyEnv }, new Set(["--model"]));
      assert.equal(overridden.model, "jev-1.14.0");
      const inferred = configurable();
      applyConfig(inferred, { apiKeyEnv }, new Set());
      assert.equal(inferred.model, apiKeyEnv === "GEMINI_API_KEY" ? "google:gemini-decision-1" : "openrouter:typesafe/jev-1.14");
    }
  } finally {
    for (const key of ["JEV_LINT_MODEL", "GEMINI_API_KEY", "OPENROUTER_API_KEY"]) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
});

test("config: a valid file parses into every setting it names", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const p = writeConfig(
      dir,
      [
        "files: [src, lib]",
        "exclude: [src/fixtures]",
        "rules:",
        "  fn-name-promises: on",
        "  rust/fn-name-promises: off",
        "  comment-describes-block: { at: 0.7, severity: error }",
        "  my-rule: warning",
        "cache: none",
        "model: jev-1.13.0",
        "baseUrl: https://proxy.example/v1",
        "apiKeyEnv: MY_KEY",
        "group: rule",
        "arm: bare",
        "concurrency: 2",
        "retry: 3",
        "unsureBelow: 0.4",
      ].join("\n"),
    );
    const { config, errors } = loadConfig(p);
    assert.deepEqual(errors, []);
    assert.deepEqual(config.files, ["src", "lib"]);
    assert.deepEqual(config.exclude, ["src/fixtures"]);
    // ESLint's shape: a rule is on, off, a severity, or a mapping of what to
    // override. `on` keeps the rule's own severity and cutoff.
    assert.deepEqual(config.rules, {
      "fn-name-promises": { enabled: true },
      "rust/fn-name-promises": { enabled: false },
      "comment-describes-block": { enabled: true, at: 0.7, severity: "error" },
      "my-rule": { enabled: true, severity: "warning" },
    });
    assert.equal(config.cache, null, "`none` disables the cache");
    const opts = configurable();
    applyConfig(opts, config, new Set());
    assert.equal(opts.baseUrl, "https://proxy.example/v1");
    assert.deepEqual(opts.exclude, ["src/fixtures"]);
    const withFlag = configurable({ exclude: ["other"] });
    applyConfig(withFlag, { exclude: config.exclude }, new Set(["--exclude"]));
    assert.deepEqual(withFlag.exclude, ["other"], "the flag wins over the file");
    assert.equal(config.baseUrl, "https://proxy.example/v1");
    assert.equal(config.group, "rule");
    assert.equal(config.arm, "bare");
    assert.equal(config.retry, 3);
    assert.equal(config.unsureBelow, 0.4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: an API key in the file is an error, not a silently ignored field", () => {
  // A config file belongs in version control and a secret does not. Ignoring
  // the field would leave someone believing the key was picked up.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const { config, errors } = loadConfig(writeConfig(dir, "apiKey: sk-secret\n"));
    assert.equal(errors.length, 1);
    assert.match(errors[0]!, /not supported/);
    assert.match(errors[0]!, /apiKeyEnv/, "and it says what to do instead");
    assert.equal(Object.keys(config).length, 0, "nothing is taken from it");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: an unknown key, a bad value and bad YAML are all reported", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    assert.match(loadConfig(writeConfig(dir, "concurency: 4\n")).errors[0]!, /not a known setting/);
    assert.match(loadConfig(writeConfig(dir, "group: sideways\n")).errors[0]!, /must be one of/);
    assert.match(loadConfig(writeConfig(dir, "retry: 0\n")).errors[0]!, /positive integer/);
    assert.match(loadConfig(writeConfig(dir, "arm: wide\n")).errors[0]!, /must be null or one of/);
    assert.match(loadConfig(writeConfig(dir, "unsureBelow: 2\n")).errors[0]!, /0 to 1/);
    assert.match(loadConfig(writeConfig(dir, "rules: 3\n")).errors[0]!, /mapping of rule id/);
    assert.match(loadConfig(writeConfig(dir, "rules:\n  r: { at: yes }\n")).errors[0]!, /must be a number/);
    assert.match(loadConfig(writeConfig(dir, "- a\n- b\n")).errors[0]!, /not a mapping/);
    assert.match(loadConfig(writeConfig(dir, "a: [unclosed\n")).errors.length ? "ok" : "", /ok/);
    // An empty file is valid and sets nothing.
    assert.deepEqual(loadConfig(writeConfig(dir, "\n")).errors, []);
    assert.deepEqual(loadConfig(writeConfig(dir, "\n")).config, {});
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: hooks.precommit has a checked rule map and explicit inheritance", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const parsed = loadConfig(writeConfig(dir, [
      "rules:",
      "  typescript/fn-name-promises: warning",
      "  git/diff-follows-instructions: off",
      "hooks:",
      "  precommit:",
      "    extends: true",
      "    rules:",
      "      typescript/fn-name-promises: { severity: error, at: 0.8 }",
      "      git/diff-follows-instructions: on",
    ].join("\n")));
    assert.deepEqual(parsed.errors, []);
    assert.deepEqual(precommitRules(parsed.config), {
      "typescript/fn-name-promises": { enabled: true, severity: "error", at: 0.8 },
      "git/diff-follows-instructions": { enabled: true },
    });
    assert.deepEqual(parsed.config.rules?.["typescript/fn-name-promises"], { enabled: true, severity: "warning" }, "ordinary rule settings stay intact");

    const separate = loadConfig(writeConfig(dir, "rules: { typescript/fn-name-promises: on }\nhooks: { precommit: { extends: false, rules: { git/diff-follows-instructions: on } } }\n"));
    assert.deepEqual(separate.errors, []);
    assert.deepEqual(precommitRules(separate.config), { "git/diff-follows-instructions": { enabled: true } });
    assert.deepEqual(precommitRules({ rules: { "typescript/fn-name-promises": { enabled: true } } }), { "typescript/fn-name-promises": { enabled: true } }, "no hook section preserves the old selection");

    const bad = (body: string) => loadConfig(writeConfig(dir, body)).errors.join("\n");
    assert.match(bad("hooks: []\n"), /`hooks`.*mapping/);
    assert.match(bad("hooks: { precommmit: {} }\n"), /precommmit/);
    assert.match(bad("hooks: { precommit: { rules: {} } }\n"), /extends/);
    assert.match(bad("hooks: { precommit: { extends: yes, rules: {} } }\n"), /extends/);
    assert.match(bad("hooks: { precommit: { extends: false, rules: { x: { at: high } } } }\n"), /rules\.x.*number/);
    assert.match(bad("hooks: { precommit: { extends: false, rules: {}, typo: true } }\n"), /typo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: threshold is preferred and at remains a warned alias", () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const preferred = loadConfig(writeConfig(dir, "rules: { typescript/fn-name-promises: { threshold: 0.8 } }\nhooks: { precommit: { extends: true, rules: { git/diff-follows-instructions: { threshold: 0.6 } } } }\n"));
    assert.deepEqual(preferred.errors, []);
    assert.deepEqual(preferred.warnings, []);
    assert.equal(preferred.config.rules?.["typescript/fn-name-promises"]?.at, 0.8);
    assert.equal(preferred.config.hooks?.precommit?.rules["git/diff-follows-instructions"]?.at, 0.6);

    const alias = loadConfig(writeConfig(dir, "rules: { typescript/fn-name-promises: { at: 0.8 } }\n"));
    assert.deepEqual(alias.errors, []);
    assert.match(alias.warnings.join("\n"), /rules\.typescript\/fn-name-promises.*`at`.*`threshold`/);
    assert.equal(alias.config.rules?.["typescript/fn-name-promises"]?.at, 0.8);
    const conflict = loadConfig(writeConfig(dir, "rules: { x: { at: 0.7, threshold: 0.8 } }\n"));
    assert.match(conflict.errors.join("\n"), /both.*`at`.*`threshold`/);
    assert.match(loadConfig(writeConfig(dir, "rules: { x: { threshold: .inf } }\n")).errors.join("\n"), /finite/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: a flag beats the file, and the file beats the default", () => {
  // The precedence that lets a project commit a config and still be overridden
  // for one run. `explicit` is why it works: `concurrency` is already 4 before
  // any file is read, so comparing against the default would let the file win
  // over a flag that happened to match it.
  const config = { concurrency: 2, group: "rule" as const, retry: 5 };

  const fromFile = configurable();
  applyConfig(fromFile, config, new Set());
  assert.equal(fromFile.concurrency, 2, "the file beats the built-in default");
  assert.equal(fromFile.group, "rule");
  assert.equal(fromFile.retry, 5);

  const fromFlag = configurable({ concurrency: 8, retry: 1 });
  applyConfig(fromFlag, config, new Set(["--concurrency", "-r"]));
  assert.equal(fromFlag.concurrency, 8, "a flag beats the file");
  assert.equal(fromFlag.retry, 1, "including its short form");
  assert.equal(fromFlag.group, "rule", "and leaves the settings it did not name");
});

test("config: `languages:` declares a grammar ast-grep does not have built in", () => {
  // ast-grep reads a tree-sitter parser compiled to a dynamic library, named
  // in its own sgconfig.yml. A jev-lint config declares the same thing, and
  // the path is resolved from the config's directory, since that is what a
  // reader of the file means by a relative path.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-cfg-")));
  try {
    const p = writeConfig(dir, ["languages:", "  moonbit:", "    libraryPath: parsers/moonbit.dylib", "    extensions: [mbt, mbti]", "    expandoChar: _"].join("\n"));
    const { config, errors } = loadConfig(p);
    assert.deepEqual(errors, []);
    assert.deepEqual(config.languages, {
      moonbit: { libraryPath: join(dir, "parsers/moonbit.dylib"), extensions: ["mbt", "mbti"], expandoChar: "_" },
    });
    // An absolute path is left alone, and `expandoChar` is optional.
    const abs = loadConfig(writeConfig(dir, `languages:\n  x:\n    libraryPath: /opt/x.so\n    extensions: [x]\n`));
    assert.deepEqual(abs.config.languages, { x: { libraryPath: "/opt/x.so", extensions: ["x"] } });
    // What a declaration cannot be.
    const bad = (body: string): string => loadConfig(writeConfig(dir, body)).errors[0] ?? "";
    assert.match(bad("languages: [moonbit]\n"), /mapping of language name/);
    assert.match(bad("languages:\n  moonbit: {}\n"), /`libraryPath`/);
    assert.match(bad("languages:\n  moonbit: { libraryPath: x.so }\n"), /`extensions`/);
    assert.match(bad("languages:\n  moonbit: { libraryPath: x.so, extensions: [mbt], expandoChar: ab }\n"), /one character/);
    assert.match(bad("languages:\n  Rust: { libraryPath: x.so, extensions: [rs] }\n"), /already a language ast-grep has built in/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: the 0.4 keys are refused with the 0.5 spelling, not read as something else", () => {
  // `paths:` is `files:`; `rules:` no longer names directories but rules;
  // `at:` moved under each rule. Silently ignoring any of these would run
  // every rule over the whole tree at the shipped cutoffs and say nothing.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const { errors } = loadConfig(writeConfig(dir, "paths: [src]\nrules: [my-rules]\nat: { fn-name-promises: 0.8 }\n"));
    assert.equal(errors.length, 3, errors.join("\n"));
    assert.match(errors[0]!, /`paths` is `files` since 0\.5/);
    assert.match(errors[1]!, /`rules` names rules since 0\.5.*\.jev-lint\/rules/);
    assert.match(errors[2]!, /top-level `at` is obsolete.*threshold:/);
    const bad = loadConfig(writeConfig(dir, "rules:\n  x: maybe\n  y: { at: high }\n  z: { severity: loud }\n  w: [1]\n"));
    assert.equal(bad.errors.length, 4, bad.errors.join("\n"));
    assert.match(bad.errors[0]!, /rules\.x/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: `files:` fills the paths only when none were typed, and `rules:` is carried whole", () => {
  const opts = configurable();
  applyConfig(opts, { files: ["src"], rules: { a: { enabled: true } } }, new Set());
  assert.deepEqual(opts.paths, ["src"]);
  assert.deepEqual(opts.ruleSettings, { a: { enabled: true } });
  const typed = configurable({ paths: ["lib"] });
  applyConfig(typed, { files: ["src"] }, new Set());
  assert.deepEqual(typed.paths, ["lib"], "a positional beats the file");
});

test("config: the file is found by walking up, and only names jev-lint's own", () => {
  // Resolved, because `process.cwd()` is: on macOS the temp dir is a symlink
  // under /var and cwd reports the /private/var target.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-cfg-")));
  const here = process.cwd();
  try {
    mkdirSync(join(dir, "a", "b"), { recursive: true });
    process.chdir(join(dir, "a", "b"));
    assert.equal(findConfig(), null, "nothing above a temp dir");
    writeConfig(dir, "concurrency: 2\n");
    assert.equal(findConfig(), join(dir, ".jev-lint.yaml"), "found two levels up");
    // Every spelling is recognised: with or without the dot, with or
    // without the hyphen, .yaml or .yml.
    for (const name of ["jev-lint.yaml", "jevlint.yaml", ".jevlint.yml", "jevlint.yml", ".jev-lint.yml", "jev-lint.yml", ".jevlint.yaml"]) {
      const d = join(dir, "spell", name.replace(/\W/g, "_"));
      mkdirSync(d, { recursive: true });
      writeFileSync(join(d, name), "concurrency: 2\n");
      assert.equal(findConfig(d), join(d, name), name);
    }
    // Two spellings in one directory is a mistake, not a choice: the
    // finder throws naming both, and the CLI stops rather than pick one.
    writeFileSync(join(dir, "jevlint.yaml"), "concurrency: 3\n");
    assert.throws(() => findConfig(), /\.jev-lint\.yaml.*jevlint\.yaml|jevlint\.yaml.*\.jev-lint\.yaml/);
    assert.throws(() => findConfig(), /one config file/);
    rmSync(join(dir, "jevlint.yaml"));
    // But a config nearer than another is not a conflict: the nearest wins,
    // as it always did, and the search stops there.
    writeFileSync(join(dir, "a", "jevlint.yml"), "concurrency: 4\n");
    assert.equal(findConfig(), join(dir, "a", "jevlint.yml"));
  } finally {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("config: the pre-commit hook init writes is a shell script that reviews the staged diff", async () => {
  const { execFileSync } = await import("node:child_process");
  const hook = initialHook();
  assert.ok(hook.startsWith("#!/bin/sh\n"));
  // `sh -n` parses without running: the hook must at least be valid shell.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-hook-"));
  try {
    writeFileSync(join(dir, "pre-commit"), hook);
    execFileSync("sh", ["-n", join(dir, "pre-commit")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(hook, /review --staged/, "it judges what the commit contains, not the working tree");
  assert.match(hook, /commits --staged/, "and also judges the change against the project's own instructions");
  assert.match(hook, /--fail-on error/, "and blocks only on what a rule has earned");
  assert.match(hook, /TYPESAFE_API_KEY/, "and stands aside on a machine without a key");
});

await testAsync("config: the pre-push hook judges the commits about to be pushed, and steps aside without an upstream", async () => {
  const { execFileSync } = await import("node:child_process");
  const hook = initialPushHook();
  assert.ok(hook.startsWith("#!/bin/sh\n"));
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-hook-"));
  try {
    writeFileSync(join(dir, "pre-push"), hook);
    execFileSync("sh", ["-n", join(dir, "pre-push")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.match(hook, /jev-lint commits/, "it judges commits, not files");
  assert.match(hook, /@\{upstream\}/, "what is not yet pushed");
  assert.match(hook, /--fail-on error/, "and blocks only on what a rule has earned");
  assert.match(hook, /TYPESAFE_API_KEY/, "and stands aside on a machine without a key");
});

/** A directory with a stub `npx` on PATH that exits `code`, ignoring every argument. */
function stubNpx(code: number): string {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-stub-npx-"));
  writeFileSync(join(dir, "npx"), `#!/bin/sh\nexit ${code}\n`, { mode: 0o755 });
  return dir;
}

await testAsync("config: ordinary hooks use a Gemini key and never launch npx for a Cloud project alone", async () => {
  const dir = stubNpx(1);
  try {
    writeFileSync(join(dir, "git"), "#!/bin/sh\necho main\n", { mode: 0o755 });
    for (const body of [initialHook(), initialPushHook()]) for (const provider of [
      { GEMINI_API_KEY: randomUUID() }, { JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    ]) {
      const script = join(dir, "hook"); writeFileSync(script, body);
      let status = 0;
      try {
        execFileSync("sh", [script], { cwd: dir, stdio: "pipe", env: { ...process.env,
          PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: "", TYPESAFEAI_API_KEY: "", OPENROUTER_API_KEY: "",
          GEMINI_API_KEY: "", JEV_LINT_GOOGLE_CLOUD_PROJECT: "", ...provider } });
      } catch (error: unknown) { status = (error as { status: number }).status; }
      assert.equal(status, provider.GEMINI_API_KEY ? 1 : 0);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

/** Run a hook body with `sh`, a stub `npx` on PATH, and a key set; the exit code, without throwing. */
function runBody(scriptPath: string, cwd: string, npxDir: string): number {
  try {
    execFileSync("sh", [scriptPath], {
      cwd,
      env: { ...process.env, PATH: `${npxDir}:${process.env.PATH}`, TYPESAFE_API_KEY: "x" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    return 0;
  } catch (err: unknown) {
    return (err as { status: number }).status;
  }
}

/**
 * A directory with a stub `npx` that exits with `codes[call N]` on its Nth
 * invocation -- so the pre-commit body's two `jev-lint` calls (`review`,
 * then `commits --staged`) can be told apart, and each one's own exit-3
 * passthrough exercised independently of the other's.
 */
function stubNpxSequence(codes: number[]): string {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-stub-npx-seq-"));
  const counter = join(dir, "n");
  writeFileSync(counter, "0");
  const cases = codes.map((c, i) => `${i}) exit ${c} ;;`).join("\n");
  writeFileSync(
    join(dir, "npx"),
    `#!/bin/sh\nn=$(cat "${counter}")\necho $((n + 1)) > "${counter}"\ncase "$n" in\n${cases}\n*) exit 0 ;;\nesac\n`,
    { mode: 0o755 },
  );
  return dir;
}

await testAsync("config: the shim locates the tracked body and leaves the review commands there", async () => {
  const shim = hookShim();
  assert.ok(shim.startsWith("#!/bin/sh\n"));
  assert.match(shim, /\.jev-lint\/hooks/);
  assert.match(shim, /\[ -x "\$hook" \] \|\| exit 0/, "a body deleted after the shim was installed must not break committing");
  assert.ok(!/review --staged|jev-lint commits/.test(shim));
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-shim-"));
  try {
    writeFileSync(join(dir, "pre-commit"), shim);
    execFileSync("sh", ["-n", join(dir, "pre-commit")]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("config: the shim runs `basename \"$0\"`, which is what git actually invokes a hook with", async () => {
  // The whole shim turns on this line resolving correctly. Verified against
  // a real `git commit`, not assumed: git invokes a hook with cwd at the
  // work tree's root and $0 as the hook's own (relative) path, so
  // `basename "$0"` is the hook's name and `git rev-parse --show-toplevel`
  // agrees with cwd. The body writes a marker file rather than printing --
  // a hook is git's grandchild here, and this harness does not reliably
  // see a grandchild's stdout, only its side effects.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-shimrun-")));
  const marker = join(dir, "ran.txt");
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "pipe" });
    mkdirSync(join(dir, ".jev-lint", "hooks"), { recursive: true });
    writeFileSync(join(dir, ".jev-lint", "hooks", "pre-commit"), `#!/bin/sh\necho "ran: $(basename "$0")" > "${marker}"\n`, { mode: 0o755 });
    // A real hook script git will find on its own, not one we invoke by hand.
    writeFileSync(join(dir, ".git", "hooks", "pre-commit"), hookShim(), { mode: 0o755 });
    writeFileSync(join(dir, "a.txt"), "1\n");
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "a.txt"], { cwd: dir, stdio: "pipe" });
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "x"], { cwd: dir, stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(readFileSync(marker, "utf8"), "ran: pre-commit\n", "the body ran, found through basename \"$0\"");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: the pre-commit body lets a failed request (exit 3) through, and still blocks on a real finding", () => {
  // Exit 3 from jev-lint means the requests failed, not that the commit is
  // clean -- but git fails a hook on any non-zero exit, so without this the
  // hook blocks every commit while the service is down or a key has
  // expired. A stub `npx` on PATH stands in for the network call, so the
  // branch is actually exercised rather than only pattern-matched.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-hookrun-"));
  const stub3 = stubNpx(3);
  const stub1 = stubNpx(1);
  try {
    const body = join(dir, "pre-commit");
    writeFileSync(body, initialHook(), { mode: 0o755 });
    assert.equal(runBody(body, dir, stub3), 0, "3 is not a verdict about the commit, so it must not block it");
    assert.equal(runBody(body, dir, stub1), 1, "a real finding at --fail-on still blocks -- the passthrough is not a blanket exit 0");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(stub3, { recursive: true, force: true });
    rmSync(stub1, { recursive: true, force: true });
  }
});

test("config: the pre-commit body's second call (`commits --staged`) has its own exit-3 passthrough, not just the first", () => {
  // The body makes two jev-lint calls. A stub that always exits 3 cannot
  // tell them apart, so this pins the second call down on its own: `review`
  // succeeds clean, then `commits --staged` fails outright.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-hookrun2-"));
  const reviewOkCommitsFails = stubNpxSequence([0, 3]);
  const reviewOkCommitsBlocks = stubNpxSequence([0, 1]);
  try {
    const body = join(dir, "pre-commit");
    writeFileSync(body, initialHook(), { mode: 0o755 });
    assert.equal(runBody(body, dir, reviewOkCommitsFails), 0, "the instructions check failing outright must not block either, on its own exit-3 line");
    assert.equal(runBody(body, dir, reviewOkCommitsBlocks), 1, "and a real finding from the second call still blocks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(reviewOkCommitsFails, { recursive: true, force: true });
    rmSync(reviewOkCommitsBlocks, { recursive: true, force: true });
  }
});

test("config: the pre-push body lets exit 3 through the same way", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-pushrun-")));
  const remote = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-pushrun-remote-")));
  const stub3 = stubNpx(3);
  const stub1 = stubNpx(1);
  const git = (args: string[]) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: dir, stdio: "pipe" });
  try {
    execFileSync("git", ["init", "-q", "--bare", remote], { stdio: "pipe" });
    git(["init", "-q", "-b", "main"]);
    writeFileSync(join(dir, "a"), "1\n");
    git(["add", "."]);
    git(["commit", "-q", "-m", "first"]);
    git(["remote", "add", "origin", remote]);
    git(["push", "-q", "-u", "origin", "main"]);
    const body = join(dir, "pre-push-body");
    writeFileSync(body, initialPushHook(), { mode: 0o755 });
    assert.equal(runBody(body, dir, stub3), 0, "3 is not a verdict about the push either");
    assert.equal(runBody(body, dir, stub1), 1, "and a real finding still blocks");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(stub3, { recursive: true, force: true });
    rmSync(stub1, { recursive: true, force: true });
  }
});

function localCli() {
  hookPackage();
  writeFileSync("node_modules/.bin/jev-lint", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
}

/** `init --pre-commit` / `--pre-push` as the terminal runs it, cwd inside a fresh repo. */
async function runInit(argv: string[]): Promise<{ code: number; out: string; log: string }> {
  let out = "";
  let log = "";
  const code = await main(argv, { out: (s) => void (out += `${s}\n`), log: (s) => void (log += `${s}\n`) });
  return { code, out, log };
}

await testAsync("config: init --pre-commit writes the body into the repository and a shim into git's hooks directory", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-init-")));
  const here = process.cwd();
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "pipe" });
    process.chdir(dir);
    const bodyPath = join(dir, ".jev-lint", "hooks", "pre-commit");
    const shimPath = join(dir, ".git", "hooks", "pre-commit");

    const fresh = await runInit(["init", "--pre-commit"]);
    assert.equal(fresh.code, 0, fresh.log);
    assert.ok(existsSync(bodyPath), "the body is written into the repository, where it can be reviewed");
    assert.ok(statSync(bodyPath).mode & 0o111, "and it is executable");
    assert.equal(readFileSync(bodyPath, "utf8"), initialHook());
    assert.equal(readFileSync(shimPath, "utf8"), hookShim());
    assert.ok(!/review --staged/.test(readFileSync(shimPath, "utf8")));
    assert.match(fresh.out, /wrote .*\.jev-lint\/hooks\/pre-commit/);

    // Construct: the body already exists. Without --force, refused and left
    // alone; with --force, overwritten.
    writeFileSync(bodyPath, "#!/bin/sh\necho mine\n");
    const refused = await runInit(["init", "--pre-commit"]);
    assert.equal(refused.code, 2);
    assert.match(refused.log, /already exists; pass --force/);
    assert.equal(readFileSync(bodyPath, "utf8"), "#!/bin/sh\necho mine\n", "left alone without --force");
    const forced = await runInit(["init", "--pre-commit", "--force"]);
    assert.equal(forced.code, 0, forced.log);
    assert.equal(readFileSync(bodyPath, "utf8"), initialHook(), "overwritten with --force");
  } finally {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("config: init --pre-commit fixes a fresh clone -- the body arrived with git, only the shim is missing", async () => {
  // The case the whole feature exists for: a clone has `.jev-lint/hooks/`
  // (tracked, so it came with the clone) but git does not clone its hooks
  // directory, so the shim is missing. Refusing to touch anything just
  // because the body is "already there" would leave the actual job undone.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-clone-")));
  const here = process.cwd();
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "pipe" });
    process.chdir(dir);
    const bodyPath = join(dir, ".jev-lint", "hooks", "pre-commit");
    const shimPath = join(dir, ".git", "hooks", "pre-commit");
    mkdirSync(join(dir, ".jev-lint", "hooks"), { recursive: true });
    writeFileSync(bodyPath, initialHook(), { mode: 0o755 }); // as if this arrived via `git clone`
    assert.ok(!existsSync(shimPath), "the shim is never cloned");

    const run = await runInit(["init", "--pre-commit"]);
    assert.equal(run.code, 0, run.log);
    assert.equal(readFileSync(bodyPath, "utf8"), initialHook(), "the body -- someone's tracked file -- is untouched");
    assert.equal(readFileSync(shimPath, "utf8"), hookShim(), "and the missing shim is the thing that gets installed");
  } finally {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  }
});

for (const shared of ["hooksPath", "linked worktree"]) {
  await testAsync(`config: shared ${shared} keeps Cloud consent local to the checkout and hook`, async () => {
    const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-shared hooks-")));
    const first = join(dir, "first"), second = join(dir, "second");
    const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], {
      cwd, stdio: "pipe", env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    try {
      git(dir, "init", "-q", "-b", "main", first);
      git(first, "commit", "-qm", "Initial", "--allow-empty");
      git(first, "branch", "base");
      if (shared === "hooksPath") {
        git(dir, "clone", "-q", first, second);
        for (const cwd of [first, second]) git(cwd, "config", "core.hooksPath", join(dir, "shared hooks"));
      } else {
        git(first, "worktree", "add", "-q", "-b", "sibling", second);
        git(second, "branch", "--set-upstream-to=base");
      }
      git(first, "branch", "--set-upstream-to=base");
      for (const cwd of [first, second]) {
        hookPackage(cwd);
        writeFileSync(join(cwd, "node_modules/.bin/jev-lint"), "#!/bin/sh\ntouch invoked\n", { mode: 0o755 });
        mkdirSync(join(cwd, ".jev-lint/hooks"), { recursive: true });
        writeFileSync(join(cwd, ".jev-lint/hooks/pre-commit"), initialHook(true), { mode: 0o755 });
        writeFileSync(join(cwd, ".jev-lint/hooks/pre-push"), initialPushHook(true), { mode: 0o755 });
      }
      const install = async (cwd: string, hook: string, ...flags: string[]) => {
        process.chdir(cwd);
        const res = await runInit(["init", "--" + hook, ...flags]);
        assert.equal(res.code, 0, res.log);
      };
      const ran = (cwd: string, hook: string) => {
        const marker = join(cwd, "invoked");
        rmSync(marker, { force: true });
        git(cwd, "hook", "run", hook);
        return existsSync(marker);
      };
      await install(first, "pre-commit", "--cloud-hook");
      assert.ok(ran(first, "pre-commit"));
      const path = (name: string) => git(first, "rev-parse", "--git-path", name).toString().trimEnd();
      writeFileSync(path("jev-lint-cloud-pre-commit"), "");
      rmSync(join(path("hooks"), "pre-commit"));
      await install(first, "pre-commit", "--cloud-hook");
      assert.ok(ran(first, "pre-commit"), "reinstalling the shim must refresh a legacy grant");
      assert.equal(ran(second, "pre-commit"), false, "a tracked hook alone must not grant consent");
      await install(second, "pre-push", "--cloud-hook");
      assert.ok(ran(second, "pre-push"));
      assert.equal(ran(second, "pre-commit"), false);
      assert.equal(ran(first, "pre-push"), false);
      await install(second, "pre-commit", "--cloud-hook");
      assert.ok(ran(second, "pre-commit"));
      await install(first, "pre-commit", "--force");
      assert.ok(ran(second, "pre-commit"), "refreshing a sibling must not disable this checkout");
      writeFileSync(join(first, ".jev-lint/hooks/pre-commit"), initialHook(true));
      assert.equal(ran(first, "pre-commit"), false);
    } finally {
      process.chdir(here);
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

await testAsync("config: a fresh clone only activates a tracked hook in the requested mode", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-mode-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    mkdirSync(".jev-lint/hooks", { recursive: true });
    for (const hook of ["pre-commit", "pre-push"]) {
      const generate = hook === "pre-commit" ? initialHook : initialPushHook;
      const body = join(".jev-lint", "hooks", hook), shim = join(".git", "hooks", hook);
      for (const cloud of [false, true]) {
        const install = (useCloud: boolean) => runInit(["init", "--" + hook, ...(useCloud ? ["--cloud-hook"] : [])]);
        const tracked = generate(cloud);
        writeFileSync(body, tracked, { mode: 0o755 });
        const mismatch = await install(!cloud);
        assert.equal(mismatch.code, 2);
        assert.match(mismatch.log, /--cloud-hook/);
        assert.equal(existsSync(shim), false);
        assert.equal(readFileSync(body, "utf8"), tracked);
        assert.equal((await install(cloud)).code, 0);
        assert.ok(existsSync(shim));
        rmSync(shim);
      }
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a failed hook preflight releases the installation lock for a retry", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-preflight-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const install = () => runInit(["init", "--pre-commit", "--cloud-hook"]);
    mkdirSync(".jev-lint");
    writeFileSync(".jev-lint/hooks", "occupied");
    assert.equal((await install()).code, 2);
    assert.equal(readFileSync(".jev-lint/hooks", "utf8"), "occupied");
    assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
    rmSync(".jev-lint/hooks");
    const retry = await install();
    assert.equal(retry.code, 0, retry.log);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: Cloud approval requires an executable tracked hook", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-permissions-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    mkdirSync(".jev-lint/hooks", { recursive: true });
    for (const name of ["pre-commit", "pre-push"]) {
      const body = `.jev-lint/hooks/${name}`;
      const install = (...flags: string[]) => runInit(["init", "--" + name, "--cloud-hook", ...flags]);
      writeFileSync(body, name === "pre-commit" ? initialHook(true) : initialPushHook(true), { mode: 0o644 });
      const invalid = await install();
      assert.equal(invalid.code, 2);
      assert.match(invalid.log, /--force/);
      assert.equal(existsSync(`.git/jev-lint-cloud-${name}`), false);
      assert.equal(existsSync(`.git/hooks/${name}`), false);
      const shim = `.git/hooks/${name}`;
      writeFileSync(shim, hookShim(), { mode: 0o644 });
      const disabled = await install("--force");
      assert.equal(disabled.code, 2);
      assert.match(disabled.log, /chmod/);
      assert.equal(existsSync(`.git/jev-lint-cloud-${name}`), false);
      fs.chmodSync(shim, 0o755);
      assert.equal((await install("--force")).code, 0);
      fs.accessSync(body, fs.constants.X_OK);
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a clone with the shim but not yet the body can still commit; init fixes that too", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-noshim-")));
  const here = process.cwd();
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "pipe" });
    process.chdir(dir);
    const shimPath = join(dir, ".git", "hooks", "pre-commit");
    writeFileSync(shimPath, hookShim(), { mode: 0o755 });
    const out = execFileSync("sh", [shimPath], { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(out.trim(), "", "a missing body exits 0 and says nothing");

    const run = await runInit(["init", "--pre-commit"]);
    assert.equal(run.code, 0, run.log);
    assert.equal(readFileSync(join(dir, ".jev-lint", "hooks", "pre-commit"), "utf8"), initialHook());
    assert.equal(readFileSync(shimPath, "utf8"), hookShim(), "the shim was already ours, so it is left as is, not reported as someone else's");
    assert.ok(!/add this line/.test(run.out), "an already-correct shim is not nagged about");
  } finally {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  }
});

const readOnlyGitMkdir = `#!/bin/sh
case "$1" in
  */.jev-lint/hooks/*) command -p mkdir "$@" ;;
  *) exit 1 ;;
esac
`;

for (const launcher of ["managed", "custom"]) {
  await testAsync(`config: first Cloud activation cannot replace a ${launcher} API key review`, async () => {
    const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-activation-")));
    try {
      process.chdir(dir);
      localCli();
      execFileSync("git", ["init", "-q"]);
      const path = ".git/hooks/pre-commit";
      if (launcher === "custom") writeFileSync(path, "#!/bin/sh\ntrue\n", { mode: 0o755 });
      const installed = await runInit(["init", "--pre-commit"]);
      assert.equal(installed.code, 0, installed.log);
      if (launcher === "custom") {
        const command = installed.out.split("\n").find(line => line.includes("/.jev-lint/hooks/") && line.startsWith("  "));
        assert.ok(command);
        writeFileSync(path, `#!/bin/sh\n${command}\ntrue\n`);
      }
      writeFileSync("npx", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      const body = ".jev-lint/hooks/pre-commit";
      writeFileSync(body, `#!/bin/sh
if [ ! -e activation ]; then
  "${process.execPath}" --experimental-strip-types "${join(here, "src/cli.ts")}" init --pre-commit --cloud-hook --force >/dev/null
  echo $? > activation
  exec "$0" "$@"
fi
${initialHook()}`);
      const review = () => spawnSync("git", ["hook", "run", "pre-commit"], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: randomUUID() },
      });
      assert.equal(review().status, 1);
      assert.equal(readFileSync("activation", "utf8").trim(), "2");
      rmSync("activation");
      writeFileSync("mkdir", readOnlyGitMkdir, { mode: 0o755 });
      const fallback = review();
      assert.equal(fallback.status, 1, fallback.stderr.toString());
      assert.equal(readFileSync("activation", "utf8").trim(), "2");
      assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook", "--force"])).code, 0);
    } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
  });
}

await testAsync("config: an unregistered review cannot silently accept a concurrent hook replacement", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-unregistered-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    writeFileSync("mkdir", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(".jev-lint/hooks/pre-commit", `#!/bin/sh
"${process.execPath}" --experimental-strip-types "${join(here, "src/cli.ts")}" init --pre-commit --cloud-hook --force >/dev/null || exit 7
exit 0
`);
    const run = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    assert.equal(run.status, 2, run.stderr.toString());
    assert.match(run.stderr.toString(), /changed.*retry/);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a review without markers runs its selected script through a swap and restore", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-swap-")));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    const shim = ".git/hooks/pre-commit";
    const body = ".jev-lint/hooks/pre-commit";
    writeFileSync("mkdir", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    for (const custom of [false, true]) {
      if (custom) writeFileSync(shim, "#!/bin/sh\ntrue\n");
      const installed = await runInit(["init", "--pre-commit", "--force"]);
      assert.equal(installed.code, 0, installed.log);
      if (custom) {
        const command = installed.out.split("\n").find(line => line.includes("/.jev-lint/hooks/") && line.startsWith("  "));
        assert.ok(command);
        writeFileSync(shim, `#!/bin/sh\n${command}\ntrue\n`);
      }
      writeFileSync(body, `#!/bin/sh
if [ -f original ]; then mv original ${body}; exit 1; fi
mv ${body} original
mv replacement ${body}
exec "$0" "$@"
`);
      writeFileSync("replacement", `#!/bin/sh\nmv original ${body}\ntouch swapped\nexit 0\n`, { mode: 0o755 });
      const run = spawnSync("git", ["hook", "run", "pre-commit"], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeout: 10000,
      });
      assert.equal(run.status, 1, run.stderr.toString());
      assert.equal(existsSync("swapped"), false);
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: an unregistered review retries when only its Cloud approval changes", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-approval-")));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    writeFileSync("mkdir", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync(".jev-lint/hooks/pre-commit", '#!/bin/sh\ncp "$0" .git/jev-lint-cloud-pre-commit\n');
    const run = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    assert.equal(run.status, 2, run.stderr.toString());
    assert.match(run.stderr.toString(), /retry/);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a failed run marker permits ordinary review but blocks Cloud dispatch", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-marker-")));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    writeFileSync("mkdir", "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    writeFileSync("npx", '#!/bin/sh\n[ -z "$JEV_LINT_GOOGLE_CLOUD_PROJECT" ] && exit 1\nexit 7\n', { mode: 0o755 });
    hookPackage();
    writeFileSync("node_modules/.bin/jev-lint", "#!/bin/sh\ntouch dispatched\n", { mode: 0o755 });
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: randomUUID(), JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    }).status;
    assert.equal(run(), 1);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook", "--force"])).code, 0);
    assert.equal(run(), 2);
    writeFileSync("mkdir", readOnlyGitMkdir);
    assert.equal(run(), 2);
    assert.equal(existsSync("dispatched"), false);
    writeFileSync(".jev-lint/hooks/pre-commit", initialHook());
    assert.equal(run(), 1);
    writeFileSync("mkdir", "#!/bin/sh\nexit 1\n");
    writeFileSync("npx", "#!/bin/sh\nexit 0\n");
    assert.equal(run(), 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: active hooks block replacement and check for revoked approval before Cloud dispatch", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-active hook-")));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    hookPackage();
    const update = `"${process.execPath}" --experimental-strip-types "${join(here, "src/cli.ts")}" init --pre-commit --force`;
    writeFileSync("cmp", `#!/bin/sh
command -p cmp "$@" || exit 1
${update} > /dev/null
echo $? > revoke
`, { mode: 0o755 });
    writeFileSync("node_modules/.bin/jev-lint", `#!/bin/sh
${update} --cloud-hook > /dev/null
echo $? > refresh
exit 1
`, { mode: 0o755 });
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const reviewed = run();
    assert.equal(readFileSync("revoke", "utf8").trim(), "2");
    assert.equal(readFileSync("refresh", "utf8").trim(), "2");
    assert.equal(reviewed.status, 1);
    for (const path of [".git/jev-lint-cloud-pre-commit", ".jev-lint/hooks/pre-commit"]) {
      fs.appendFileSync(path, "\n");
    }
    writeFileSync("cmp", `#!/bin/sh
${update} --cloud-hook > /dev/null
echo $? > overwrite
command -p cmp "$@"
`);
    const overlapping = run();
    assert.equal(overlapping.status, 1);
    assert.equal(readFileSync("overwrite", "utf8").trim(), "2");
    writeFileSync("cmp", `#!/bin/sh
command -p cmp "$@" || exit 1
"${process.execPath}" --experimental-strip-types "${join(here, "src/cli.ts")}" init --pre-commit --revoke-cloud-hook > /dev/null
`);
    assert.equal(run().status, 0, "a grant withdrawn before dispatch must prevent the review");
    assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
    assert.equal((await runInit(["init", "--pre-commit", "--force"])).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: repairing missing hook files requires consent to revoke Cloud", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-repair-mode-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const shim = ".git/hooks/pre-commit", body = ".jev-lint/hooks/pre-commit";
    rmSync(body);
    rmSync(shim);
    for (const custom of [false, true]) {
      if (custom) writeFileSync(shim, "#!/bin/sh\ntrue\n", { mode: 0o755 });
      const result = await runInit(["init", "--pre-commit"]);
      assert.equal(result.code, 2);
      assert.match(result.log, /--force/);
      assert.ok(existsSync(".git/jev-lint-cloud-pre-commit"));
      assert.equal(existsSync(body), false);
      assert.equal(existsSync(shim), custom);
    }
    assert.equal((await runInit(["init", "--pre-commit", "--force"])).code, 0);
    assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: ordinary repair on read-only Git metadata excludes concurrent Cloud activation", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-readonly-hook-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const shim = ".git/hooks/pre-commit";
    writeFileSync(shim, hookShim(), { mode: 0o755 });
    const create = fs.mkdtempSync;
    const restricted = mock.method(fs, "mkdtempSync", (prefix: string) => {
      if (prefix.startsWith(".git/")) throw Object.assign(new Error("read-only"), { code: "EROFS" });
      return create(prefix);
    });
    try {
      syncBuiltinESMExports();
      const result = await runInit(["init", "--pre-commit"]);
      assert.equal(result.code, 0, result.log);
      assert.equal(readFileSync(".jev-lint/hooks/pre-commit", "utf8"), initialHook());
      writeFileSync(".jev-lint/hooks/pre-commit", "#!/bin/sh\ntouch ran\n");
      writeFileSync("mkdir", readOnlyGitMkdir, { mode: 0o755 });
      const rename = fs.renameSync;
      let activation: number | null | undefined;
      let duringRepair: number | null | undefined;
      let staged: string[] = [];
      const overlap = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === join(process.cwd(), ".jev-lint/hooks/pre-commit")) {
          execFileSync("git", ["add", ".jev-lint/hooks/"]);
          staged = execFileSync("git", ["ls-files", ".jev-lint/hooks/"], { encoding: "utf8" }).trim().split("\n");
          duringRepair = spawnSync("git", ["hook", "run", "pre-commit"], {
            env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
          }).status;
          activation = spawnSync(process.execPath, [
            "--experimental-strip-types", join(here, "src/cli.ts"), "init", "--pre-commit", "--cloud-hook", "--force",
          ]).status;
        }
        rename(from, to);
      });
      try {
        syncBuiltinESMExports();
        const refreshed = await runInit(["init", "--pre-commit", "--force"]);
        assert.equal(refreshed.code, 0, refreshed.log);
        assert.equal(activation, 2);
        assert.equal(duringRepair, 2);
        assert.equal(existsSync("ran"), false);
        assert.deepEqual(staged, [".jev-lint/hooks/pre-commit"]);
        assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
      } finally { overlap.mock.restore(); syncBuiltinESMExports(); }
      assert.equal(readFileSync(".jev-lint/hooks/pre-commit", "utf8"), initialHook());
      assert.equal(readFileSync(shim, "utf8"), hookShim());
    } finally {
      restricted.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook", "--force"])).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: an ordinary replacement for a Cloud hook still runs with read-only Git metadata", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-readonly-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    writeFileSync("npx", '#!/bin/sh\n[ "$JEV_LINT_API_KEY_HOOK" = 1 ] && [ -z "$JEV_LINT_GOOGLE_CLOUD_PROJECT" ] && exit 1\nexit 7\n', { mode: 0o755 });
    fs.chmodSync(".git", 0o555);
    try {
      const skip = spawnSync("git", ["hook", "run", "pre-commit"], {
        env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "" },
      });
      assert.equal(skip.status, 0, skip.stderr.toString());
      writeFileSync(".jev-lint/hooks/pre-commit", initialHook());
      const run = spawnSync("git", ["hook", "run", "pre-commit"], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: randomUUID(), JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
      });
      assert.equal(run.status, 1, run.stderr.toString());
    } finally { fs.chmodSync(".git", 0o755); }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: an edited generated Cloud hook skips without sending the diff to either provider", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-edited-")));
  try {
    process.chdir(dir);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { stdio: "pipe" });
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "Initial");
    git("branch", "base");
    git("branch", "--set-upstream-to=base");
    hookPackage();
    for (const cli of ["npx", "node_modules/.bin/jev-lint"]) {
      writeFileSync(cli, "#!/bin/sh\ntouch sent\nexit 1\n", { mode: 0o755 });
    }
    for (const hook of ["pre-commit", "pre-push"]) {
      const install = () => runInit(["init", "--" + hook, "--cloud-hook", "--force"]);
      const run = () => spawnSync("git", ["hook", "run", hook], {
        env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, TYPESAFE_API_KEY: randomUUID(), JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
      });
      assert.equal((await install()).code, 0);
      fs.appendFileSync(`.jev-lint/hooks/${hook}`, "\n");
      const edited = run();
      assert.equal(edited.status, 0, edited.stderr.toString());
      assert.match(edited.stderr.toString(), /--cloud-hook/);
      assert.equal(existsSync("sent"), false);
      assert.equal((await install()).code, 0);
      assert.equal(run().status, 1);
      rmSync("sent");
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: Cloud revocation works independently of hook repair and active reviews", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-grant-only-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const grant = ".git/jev-lint-cloud-pre-commit";
    const revoke = ["init", "--pre-commit", "--revoke-cloud-hook"];
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    assert.equal((await runInit(["init", "--pre-push", "--cloud-hook"])).code, 0);
    for (const flags of [["--force"], ["--cloud-hook"], ["--pre-push"], ["--dry-run"]]) {
      assert.equal((await runInit([...revoke, ...flags])).code, 2);
    }
    assert.equal((await runInit(["init", "--revoke-cloud-hook"])).code, 2);
    assert.equal((await runInit(["review", "--pre-commit", "--revoke-cloud-hook"])).code, 2);
    assert.ok(existsSync(grant));
    fs.renameSync(".jev-lint", "saved");
    writeFileSync(".jev-lint", "worktree unavailable");
    writeFileSync(grant + ".lock", "installing");
    assert.equal((await runInit(revoke)).code, 2);
    assert.ok(existsSync(grant));
    rmSync(grant + ".lock");
    mkdirSync(grant + ".run.456");
    const result = await runInit([...revoke, "--json"]);
    assert.equal(result.code, 0, result.log);
    assert.deepEqual(JSON.parse(result.out), { hook: "pre-commit", revoked: true });
    assert.equal(existsSync(grant), false);
    assert.ok(existsSync(grant + ".run.456"));
    assert.ok(existsSync(".git/jev-lint-cloud-pre-push"));
    assert.equal(readFileSync(".jev-lint", "utf8"), "worktree unavailable");
    assert.equal((await runInit(revoke)).code, 0);
    rmSync(".jev-lint");
    fs.renameSync("saved", ".jev-lint");
    assert.equal(readFileSync(".jev-lint/hooks/pre-commit", "utf8"), initialHook(true));
    const run = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project", JEV_LINT_CLOUD_HOOK: "1" },
    });
    assert.equal(run.status, 0, run.stderr.toString());
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: worktree markers and unrelated Git metadata cannot block Cloud revocation", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-marker-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const grant = ".git/jev-lint-cloud-pre-commit";
    mkdirSync(grant + ".run.backup");
    mkdirSync(".jev-lint/hooks/pre-commit.run.123");
    writeFileSync(grant + ".run.123", "unrelated");
    const reinstall = () => runInit(["init", "--pre-commit", "--force"]);
    assert.equal((await reinstall()).code, 2);
    assert.equal(readFileSync(".jev-lint/hooks/pre-commit", "utf8"), initialHook(true));
    assert.ok(existsSync(grant));
    mkdirSync(".jev-lint/hooks/.pre-commit.lock");
    const result = await runInit(["init", "--pre-commit", "--revoke-cloud-hook"]);
    assert.equal(result.code, 0, result.log);
    assert.equal(existsSync(grant), false);
    assert.equal(readFileSync(grant + ".run.123", "utf8"), "unrelated");
    assert.ok(existsSync(grant + ".run.backup"));
    assert.ok(existsSync(".jev-lint/hooks/pre-commit.run.123"));
    assert.ok(existsSync(".jev-lint/hooks/.pre-commit.lock"));
    fs.rmdirSync(".jev-lint/hooks/.pre-commit.lock");
    assert.equal((await reinstall()).code, 2);
    fs.rmdirSync(".jev-lint/hooks/pre-commit.run.123");
    assert.equal((await reinstall()).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: replacing a grant after comparison cannot change which Cloud script runs", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-hook-snapshot-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    writeFileSync("replacement", "#!/bin/sh\nexit 2\n");
    writeFileSync("cmp", '#!/bin/sh\ncommand -p cmp "$@" || exit 1\nmv replacement .git/jev-lint-cloud-pre-commit\n', { mode: 0o755 });
    const result = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    assert.equal(existsSync("replacement"), false);
    assert.equal(result.status, 1);
    writeFileSync("cmp", "#!/bin/sh\ntouch .git/jev-lint-cloud-pre-commit.lock\nexit 1\n");
    const updating = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    });
    assert.equal(updating.status, 2);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: failed temporary directory cleanup keeps a published Cloud hook active", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-cleanup-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    localCli();
    const remove = fs.rmSync;
    const failure = mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      if (statSync(target).isDirectory()) throw new Error("cleanup denied");
      remove(target, options);
    });
    try {
      syncBuiltinESMExports();
      const updated = await runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
      assert.equal(updated.code, 0, updated.log);
      assert.match(updated.log, /cleanup denied/);
    } finally {
      failure.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal(spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    }).status, 1);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a failed Cloud grant leaves the previous hook active", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-failure-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    const grant = ".git/jev-lint-cloud-pre-commit";
    mkdirSync(grant);
    const body = ".jev-lint/hooks/pre-commit", previous = readFileSync(body, "utf8");
    const enable = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
    assert.equal((await enable()).code, 2);
    assert.equal(readFileSync(body, "utf8"), previous);
    rmSync(grant, { recursive: true });
    assert.equal((await enable()).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: failed Cloud revocation keeps the approved review active and can be retried", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-revoke-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const grant = ".git/jev-lint-cloud-pre-commit";
    writeFileSync("npx", "#!/bin/sh\ntouch ordinary\nexit 1\n", { mode: 0o755 });
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, PATH: `${process.cwd()}:${process.env.PATH}`, TYPESAFE_API_KEY: randomUUID(), JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    }).status;
    const revoke = () => runInit(["init", "--pre-commit", "--force"]);
    const remove = fs.rmSync;
    const failure = mock.method(fs, "rmSync", (target: fs.PathLike, options?: fs.RmOptions) => {
      if (target === grant) throw new Error("revocation denied");
      remove(target, options);
    });
    try {
      syncBuiltinESMExports();
      const result = await revoke();
      assert.equal(result.code, 2);
      assert.match(result.log, /revocation denied/);
      const only = await runInit(["init", "--pre-commit", "--revoke-cloud-hook"]);
      assert.equal(only.code, 2);
      assert.match(only.log, /revocation denied/);
    } finally { failure.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(run(), 1);
    const rename = fs.renameSync;
    const blocked = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === join(process.cwd(), ".jev-lint/hooks/pre-commit") && !existsSync(grant)) throw new Error("body denied");
      rename(from, to);
    });
    try {
      syncBuiltinESMExports();
      const result = await revoke();
      assert.equal(result.code, 2);
      assert.match(result.log, /body denied/);
    } finally { blocked.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(run(), 1);
    assert.equal(existsSync("ordinary"), false);
    assert.equal((await revoke()).code, 0);
    assert.equal(existsSync(grant), false);
    assert.equal(run(), 1);
    assert.ok(existsSync("ordinary"));
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: failed shim publication restores the tracked body and its prior permission", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-shim-rollback-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const grant = ".git/jev-lint-cloud-pre-commit", body = ".jev-lint/hooks/pre-commit";
    const shim = ".git/hooks/pre-commit";
    const link = fs.linkSync;
    const failure = mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === shim) throw new Error("shim denied");
      link(from, to);
    });
    try {
      syncBuiltinESMExports();
      const enable = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
      assert.equal((await enable()).code, 2);
      assert.equal(existsSync(body), false);
      assert.equal(existsSync(grant), false);
      const edited = "#!/bin/sh\nexit 7\n";
      writeFileSync(body, edited, { mode: 0o644 });
      assert.equal((await enable()).code, 2);
      assert.equal(readFileSync(body, "utf8"), edited);
      assert.equal(statSync(body).mode & 0o111, 0);
      assert.equal(existsSync(grant), false);
      writeFileSync(body, initialHook(true));
      fs.chmodSync(body, 0o755);
      writeFileSync(grant, initialHook(true), { mode: 0o600 });
      const result = await runInit(["init", "--pre-commit", "--force"]);
      assert.equal(result.code, 2);
      assert.match(result.log, /shim denied/);
      assert.equal(readFileSync(body, "utf8"), initialHook(true));
      assert.equal(readFileSync(grant, "utf8"), initialHook(true));
      assert.equal(existsSync(shim), false);
    } finally { failure.mock.restore(); syncBuiltinESMExports(); }
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: an incomplete body rollback restores the grant and blocks later installs", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-rollback-lock-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const shim = ".git/hooks/pre-commit", grant = ".git/jev-lint-cloud-pre-commit";
    const previous = readFileSync(grant);
    rmSync(shim);
    const link = fs.linkSync;
    const publish = mock.method(fs, "linkSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === shim) {
        fs.renameSync(".jev-lint/hooks", ".jev-lint/moved");
        throw new Error("shim denied");
      }
      link(from, to);
    });
    const revoke = () => runInit(["init", "--pre-commit", "--force"]);
    try {
      syncBuiltinESMExports();
      const result = await revoke();
      assert.equal(result.code, 2);
      assert.match(result.log, /hook update incomplete/);
    } finally {
      publish.mock.restore();
      syncBuiltinESMExports();
    }
    fs.renameSync(".jev-lint/moved", ".jev-lint/hooks");
    assert.deepEqual(readFileSync(grant), previous);
    assert.equal((await revoke()).code, 2);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a failed Cloud body replacement keeps the previous approved review active", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-refresh-failure-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const install = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
    assert.equal((await install()).code, 0);
    const body = join(dir, ".jev-lint/hooks/pre-commit");
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    }).status;
    assert.equal(run(), 1);
    const failUpdate = async (keepFailing: boolean) => {
      let failed = false;
      const rename = fs.renameSync;
      const failure = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
        if (to === body || (failed && keepFailing)) {
          failed = true;
          throw new Error("body replacement failed");
        }
        rename(from, to);
      });
      try {
        syncBuiltinESMExports();
        const result = await install();
        assert.equal(result.code, 2);
        assert.match(result.log, /body replacement failed/);
      } finally {
        failure.mock.restore();
        syncBuiltinESMExports();
      }
    };
    await failUpdate(false);
    assert.equal(run(), 1);
    await failUpdate(true);
    assert.equal(run(), 2);
    rmSync(".git/jev-lint-cloud-pre-commit.lock");
    assert.equal((await install()).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a failed PID write does not lock out subsequent installations", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-pid-write-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    const write = fs.writeFileSync;
    const failure = mock.method(fs, "writeFileSync", (...args: Parameters<typeof write>) => {
      write(...args);
      throw new Error("PID write failed");
    });
    try {
      syncBuiltinESMExports();
      const result = await runInit(["init", "--pre-commit"]);
      assert.equal(result.code, 2);
      assert.match(result.log, /PID write failed/);
    } finally {
      failure.mock.restore();
      syncBuiltinESMExports();
    }
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: competing hook updates cannot revoke a pending Cloud installation", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-overlap-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    localCli();
    assert.equal((await runInit(["init", "--pre-commit", "--cloud-hook"])).code, 0);
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    }).status;
    const lock = ".git/jev-lint-cloud-pre-commit.lock";
    writeFileSync(lock, String(process.pid));
    assert.equal((await runInit(["init", "--pre-commit", "--force"])).code, 2);
    assert.equal(run(), 2);
    const body = ".jev-lint/hooks/pre-commit", approved = readFileSync(body);
    rmSync(body);
    assert.equal(run(), 2);
    writeFileSync(body, approved, { mode: 0o755 });
    assert.equal((await runInit(["init", "--pre-push"])).code, 0);
    rmSync(lock);
    assert.equal(run(), 1);
    assert.equal((await runInit(["init", "--pre-commit", "--force"])).code, 0);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: forcing a hook refresh never replaces an existing shared launcher", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-refresh-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const shim = ".git/hooks/pre-commit";
    const previous = hookShim().split("grant=")[0] + '[ -x "$hook" ] || exit 0\nexec "$hook" "$@"\n';
    writeFileSync(shim, previous, { mode: 0o755 });
    assert.equal((await runInit(["init", "--pre-commit"])).code, 0);
    assert.equal((await runInit(["init", "--pre-commit", "--force"])).code, 2);
    assert.equal(readFileSync(shim, "utf8"), previous);
    const enable = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
    const upgrade = await enable();
    assert.equal(upgrade.code, 2);
    assert.match(upgrade.log, /pre-commit/);
    assert.equal(readFileSync(shim, "utf8"), previous);
    assert.equal(readFileSync(".jev-lint/hooks/pre-commit", "utf8"), initialHook());
    assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
    rmSync(shim);
    assert.equal((await enable()).code, 0);
    assert.equal(readFileSync(shim, "utf8"), hookShim());
    assert.ok(statSync(shim).mode & 0o111);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a competing hook manager keeps its launcher during a forced install", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-foreign-shim-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    const shim = ".git/hooks/pre-commit";
    const previous = hookShim().split("grant=")[0] + '[ -x "$hook" ] || exit 0\nexec "$hook" "$@"\n';
    writeFileSync(shim, previous, { mode: 0o755 });
    const read = fs.readFileSync;
    let replaced = false;
    const race = mock.method(fs, "readFileSync", (...args: Parameters<typeof read>) => {
      const contents = read(...args);
      if (args[0] === shim && !replaced) {
        replaced = true;
        writeFileSync(shim, "#!/bin/sh\nexit 7\n");
      }
      return contents;
    });
    try {
      syncBuiltinESMExports();
      await runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
    } finally { race.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(spawnSync("git", ["hook", "run", "pre-commit"]).status, 7);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: an approved first push skips before writing Git metadata", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-first-push-"));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    assert.equal((await runInit(["init", "--pre-push", "--cloud-hook"])).code, 0);
    writeFileSync("mkdir", "#!/bin/sh\ntouch attempted\nexit 1\n", { mode: 0o755 });
    const firstPush = spawnSync("git", ["hook", "run", "pre-push"], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    assert.equal(firstPush.status, 0, firstPush.stderr.toString());
    assert.equal(existsSync("attempted"), false);
    fs.chmodSync(".git", 0o555);
    try {
      const result = spawnSync("git", ["hook", "run", "pre-push"], {
        env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
      });
      assert.equal(result.status, 0, result.stderr.toString());
    } finally { fs.chmodSync(".git", 0o755); }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: failed body installation leaves an unused shared hooks path inactive", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-publish-")));
  try {
    process.chdir(dir);
    localCli();
    execFileSync("git", ["init", "-q"]);
    execFileSync("git", ["config", "core.hooksPath", "shared"]);
    mkdirSync(".jev-lint/hooks", { recursive: true });
    const body = join(dir, ".jev-lint/hooks/pre-commit");
    writeFileSync(body, "#!/bin/sh\ntouch invoked\n", { mode: 0o755 });
    const rename = fs.renameSync;
    const fail = mock.method(fs, "renameSync", (from: fs.PathLike, to: fs.PathLike) => {
      if (to === body) throw new Error("body denied");
      rename(from, to);
    });
    try {
      syncBuiltinESMExports();
      const result = await runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
      assert.equal(result.code, 2);
      assert.match(result.log, /body denied/);
    } finally { fail.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(existsSync("shared/pre-commit"), false);
    assert.equal(existsSync(".git/jev-lint-cloud-pre-commit"), false);
    execFileSync("git", ["hook", "run", "--ignore-missing", "pre-commit"]);
    assert.equal(existsSync("invoked"), false);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a custom ordinary launcher isolates restored bodies from Cloud settings", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-hook-manager-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    const path = ".git/hooks/pre-commit";
    writeFileSync(path, "#!/bin/sh\ntrue\n", { mode: 0o755 });
    const installed = await runInit(["init", "--pre-commit"]);
    const command = installed.out.split("\n").find(line => line.includes("/.jev-lint/hooks/") && line.startsWith("  "));
    assert.ok(command);
    writeFileSync(path, `#!/bin/sh\n${command}\ntrue\n`);
    writeFileSync(".jev-lint/hooks/pre-commit", '#!/bin/sh\n[ -z "$JEV_LINT_GOOGLE_CLOUD_PROJECT$JEV_LINT_GOOGLE_ACCESS_TOKEN$JEV_LINT_CLOUD_HOOK" ] || exit 7\nexit 1\n');
    const run = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project", JEV_LINT_GOOGLE_ACCESS_TOKEN: randomUUID(), JEV_LINT_CLOUD_HOOK: "1" },
    });
    assert.equal(run.status, 1);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: Cloud approval requires a lockfile at the checkout root", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-lockfile-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    localCli();
    rmSync("package-lock.json");
    writeFileSync("node_modules/.package-lock.json", "{}");
    const init = () => runInit(["init", "--pre-commit", "--cloud-hook"]);
    const result = await init();
    assert.equal(result.code, 2);
    assert.match(result.log, /lockfile/);
    assert.ok(!existsSync(".git/jev-lint-cloud-pre-commit"));
    writeFileSync("pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    assert.equal((await init()).code, 0);
    rmSync("pnpm-lock.yaml");
    const run = spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    assert.equal(run.status, 2);
    assert.match(run.stderr.toString(), /--cloud-hook/);
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

for (const file of ["package.json", "dist/cli.js"]) {
  await testAsync(`config: Cloud hooks reject a missing jev-lint/${file} even with a working launcher`, async () => {
    const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-incomplete-"));
    try {
      process.chdir(dir);
      execFileSync("git", ["init", "-q"]);
      localCli();
      const approve = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
      const path = join("node_modules/jev-lint", file);
      const contents = readFileSync(path);
      rmSync(path);
      assert.equal((await approve()).code, 2);
      assert.ok(!existsSync(".git/jev-lint-cloud-pre-commit"));
      writeFileSync(path, contents, { mode: file.endsWith(".js") ? 0o755 : 0o644 });
      assert.equal((await approve()).code, 0);
      rmSync(path);
      const run = spawnSync("git", ["hook", "run", "pre-commit"], {
        env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
      });
      assert.equal(run.status, 2);
      assert.match(run.stderr.toString(), /--cloud-hook/);
      assert.equal((await approve()).code, 2);
    } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
  });
}

test("config: Cloud approval verifies the GNU ast-grep runtime and rejects its musl fallback", () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev-native-"));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    localCli();
    const wrapper = "node_modules/jev-lint/node_modules/@ast-grep/cli";
    const target = "@ast-grep/cli-linux-x64-gnu";
    const platform = join("node_modules", target), libc = "node_modules/detect-libc";
    const native = join(platform, "ast-grep");
    const resolver = join(libc, "index.js");
    mkdirSync(platform, { recursive: true });
    mkdirSync(libc, { recursive: true });
    writeFileSync(join(wrapper, "ast-grep"), '#!/usr/bin/env node\nrequire("./postinstall")\n');
    writeFileSync(join(wrapper, "postinstall.js"), 'throw new Error("do not run the resolver during verification")');
    writeFileSync(join(platform, "package.json"), JSON.stringify({ name: target }));
    writeFileSync(join(libc, "package.json"), '{"name":"detect-libc","main":"index.js"}');
    writeFileSync(resolver, 'throw new Error("do not load dependencies during verification")');
    writeFileSync(native, "first", { mode: 0o755 });
    writeFileSync("linux.cjs", `
Object.defineProperty(process, "platform", { value: "linux" });
Object.defineProperty(process, "arch", { value: "x64" });
process.report.getReport = () => ({ header: process.env.TEST_LIBC === "glibc" ? { glibcVersionRuntime: "2.36" } : {} });
`);
    const env = (libc: string) => ({ ...process.env, NODE_OPTIONS: "--require=./linux.cjs", TEST_LIBC: libc,
      JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" });
    const approve = (family = "glibc") => spawnSync(process.execPath, ["--experimental-strip-types", join(here, "src/cli.ts"),
      "init", "--pre-commit", "--cloud-hook", "--force"], { env: env(family) }).status;
    const hook = (family = "glibc") => spawnSync("git", ["hook", "run", "pre-commit"], { env: env(family) }).status;
    for (const file of [native, resolver]) {
      assert.equal(approve(), 0);
      assert.equal(hook(), 1);
      writeFileSync(file, "changed");
      assert.equal(hook(), 2);
      rmSync(file);
      assert.equal(approve(), 2);
      writeFileSync(file, "restored", { mode: 0o755 });
    }
    const fallback = join(wrapper, "../target/release");
    mkdirSync(fallback, { recursive: true });
    writeFileSync(join(fallback, "ast-grep"), "fallback", { mode: 0o755 });
    assert.equal(approve(), 0);
    assert.equal(hook(), 1);
    assert.equal(hook("musl"), 2, "an approved GNU launcher must not start a musl fallback");
    assert.equal(approve("musl"), 2, "the GNU package cannot authorize a musl fallback");
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: Cloud approval expires when the local CLI or its installed code changes", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-cli-approval-")));
  try {
    process.chdir(dir);
    execFileSync("git", ["init", "-q"]);
    const cli = "node_modules/.bin/jev-lint";
    const main = "node_modules/jev-lint/dist/cli.js";
    const implementation = "node_modules/jev-lint/dist/main.js";
    hookPackage();
    writeFileSync(implementation, "first");
    const yaml = "node_modules/yaml/dist/index.js", astGrep = "node_modules/jev-lint/node_modules/@ast-grep/cli/ast-grep";
    writeFileSync(main, "#!/bin/sh\ntouch invoked\nexit 1\n", { mode: 0o755 });
    fs.symlinkSync("../jev-lint/dist/cli.js", cli);
    const approve = () => runInit(["init", "--pre-commit", "--cloud-hook", "--force"]);
    const run = () => spawnSync("git", ["hook", "run", "pre-commit"], {
      env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project" },
    });
    const accepts = () => {
      const result = run();
      assert.equal(result.status, 1, result.stderr.toString());
      assert.ok(existsSync("invoked"));
      rmSync("invoked");
    };
    const blocks = () => {
      const result = run();
      assert.equal(result.status, 2, result.stderr.toString());
      assert.match(result.stderr.toString(), /--cloud-hook/);
      assert.equal(existsSync("invoked"), false);
    };
    assert.equal((await approve()).code, 0);
    accepts();
    writeFileSync(main, "#!/bin/sh\ntouch invoked\nexit 1\n\n");
    blocks();
    assert.equal((await approve()).code, 0);
    accepts();
    writeFileSync(implementation, "second");
    blocks();
    assert.equal((await approve()).code, 0);
    accepts();
    rmSync(cli);
    writeFileSync(cli, readFileSync(main), { mode: 0o755 });
    blocks();
    assert.equal((await approve()).code, 0);
    writeFileSync("package-lock.json", '{"lockfileVersion":3}');
    blocks();
    for (const file of [yaml, astGrep, "node_modules/jev-lint/rules/typescript/example/rule.yml"]) {
      assert.equal((await approve()).code, 0);
      accepts();
      writeFileSync(file, "second");
      blocks();
    }
    assert.equal((await approve()).code, 0);
    accepts();
    fs.chmodSync(cli, 0o644);
    blocks();
    assert.equal((await approve()).code, 2);
    fs.chmodSync(cli, 0o755);
    writeFileSync(cli, `#!/bin/sh
if [ "$1" = review ]; then
  printf '#!/bin/sh\\ntouch invoked\\n' > "$0"
  exit 0
fi
exit 1
`);
    assert.equal((await approve()).code, 0);
    blocks();
    rmSync(cli);
    assert.equal((await approve()).code, 2);
    blocks();
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a shared custom line preserves both checkouts' independent review modes", async () => {
  const here = process.cwd(), dir = realpathSync(mkdtempSync(join(tmpdir(), "jev custom shared ")));
  try {
    const first = join(dir, "first"), second = join(dir, "second"), hooks = join(dir, "shared hooks");
    mkdirSync(hooks);
    for (const cwd of [first, second]) {
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { cwd, stdio: "pipe" });
      execFileSync("git", ["init", "-q", cwd]);
      git("commit", "--allow-empty", "-qm", "Initial");
      git("branch", "base");
      git("branch", "--set-upstream-to=base");
      git("config", "core.hooksPath", hooks);
    }
    hookPackage(first);
    writeFileSync(join(first, "node_modules/.bin/jev-lint"), '#!/bin/sh\n[ "$JEV_LINT_CLOUD_HOOK" = 1 ] || exit 2\nexit 1\n', { mode: 0o755 });
    writeFileSync(join(dir, "npx"), '#!/bin/sh\n[ -z "$JEV_LINT_GOOGLE_CLOUD_PROJECT$JEV_LINT_CLOUD_HOOK" ] || exit 2\nexit 1\n', { mode: 0o755 });
    for (const hook of ["pre-commit", "pre-push"]) {
      const path = join(hooks, hook);
      writeFileSync(path, "#!/bin/sh\ntrue\n", { mode: 0o755 });
      const install = async (cwd: string, ...flags: string[]) => {
        process.chdir(cwd);
        const result = await runInit(["init", "--" + hook, ...flags]);
        assert.equal(result.code, 0, result.log);
        const line = result.out.split("\n").find(line => line.includes("/.jev-lint/hooks/") && line.startsWith("  "));
        assert.ok(line);
        return line;
      };
      const ordinary = await install(second);
      const cloud = await install(first, "--cloud-hook");
      const run = (cwd: string) => spawnSync("git", ["hook", "run", hook], {
        cwd, env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project", TYPESAFE_API_KEY: randomUUID() },
      }).status;
      for (const line of [cloud, ordinary]) {
        writeFileSync(path, `#!/bin/sh\n${line}\ntrue\n`);
        assert.equal(run(second), 1, "a sibling's ordinary finding must still block Git");
        assert.equal(run(first), 1, "the local approval must enable the Cloud finding");
      }
      const body = join(first, ".jev-lint/hooks", hook);
      const approved = readFileSync(body);
      writeFileSync(body, readFileSync(join(second, ".jev-lint/hooks", hook)));
      assert.equal(run(first), 1, "a restored ordinary body must run without Cloud credentials");
      const grant = join(first, ".git", "jev-lint-cloud-" + hook);
      const savedGrant = readFileSync(grant);
      for (const oldGrant of ["", "legacy"]) {
        writeFileSync(grant, oldGrant);
        assert.equal(run(first), 1, "a legacy grant must not suppress ordinary review");
      }
      writeFileSync(grant, savedGrant);
      writeFileSync(body, approved);
      assert.equal((await runInit(["init", "--" + hook, "--revoke-cloud-hook"])).code, 0);
      assert.equal(run(first), 0);
      assert.equal(run(second), 1);
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: a custom hook propagates findings only while the Cloud hook is authorized", async () => {
  const here = process.cwd(), dir = mkdtempSync(join(tmpdir(), "jev custom hook "));
  try {
    process.chdir(dir);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.org", ...args], { stdio: "pipe" });
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "Initial");
    git("branch", "base");
    git("branch", "--set-upstream-to=base");
    hookPackage();
    writeFileSync("node_modules/.bin/jev-lint", '#!/bin/sh\n[ "$JEV_LINT_API_KEY_HOOK" = 1 ] && exit 2\nexit 1\n', { mode: 0o755 });
    for (const hook of ["pre-commit", "pre-push"]) {
      const path = `.git/hooks/${hook}`;
      writeFileSync(path, "#!/bin/sh\ntrue\n", { mode: 0o755 });
      const result = await runInit(["init", "--" + hook, "--cloud-hook"]);
      assert.equal(result.code, 0, result.log);
      const command = result.out.split("\n").find(line => line.includes("/.jev-lint/hooks/") && line.startsWith("  "));
      assert.ok(command);
      writeFileSync(path, `#!/bin/sh\n${command}\ntouch continued\n`);
      const run = () => spawnSync("git", ["hook", "run", hook], {
        env: { ...process.env, JEV_LINT_GOOGLE_CLOUD_PROJECT: "lint-project", JEV_LINT_API_KEY_HOOK: "1" },
      }).status;
      rmSync("continued", { force: true });
      assert.equal(run(), 1);
      assert.equal(existsSync("continued"), false);
      const lock = `.git/jev-lint-cloud-${hook}.lock`;
      writeFileSync(lock, "updating");
      assert.equal(run(), 2);
      assert.equal(existsSync("continued"), false);
      rmSync(lock);
      const body = `.jev-lint/hooks/${hook}`, original = readFileSync(body);
      fs.appendFileSync(body, "\nexit 2\n");
      assert.equal(run(), 0);
      assert.ok(existsSync("continued"));
      writeFileSync(body, original);
      assert.equal((await runInit(["init", "--" + hook, "--force"])).code, 0);
      assert.equal(run(), 0);
    }
  } finally { process.chdir(here); rmSync(dir, { recursive: true, force: true }); }
});

await testAsync("config: init --pre-commit leaves a foreign hook alone and prints the one line to add", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "jev-lint-foreign-")));
  const here = process.cwd();
  try {
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir, stdio: "pipe" });
    process.chdir(dir);
    const shimPath = join(dir, ".git", "hooks", "pre-commit");
    writeFileSync(shimPath, "#!/bin/sh\nexec husky-run pre-commit\n", { mode: 0o755 });

    const run = await runInit(["init", "--pre-commit"]);
    assert.equal(run.code, 0, run.log);
    assert.equal(readFileSync(shimPath, "utf8"), "#!/bin/sh\nexec husky-run pre-commit\n", "not this tool's file to overwrite silently");
    assert.match(run.out, /already exists and was left alone; add this line to it/);
    assert.match(run.out, /\.jev-lint\/hooks\/pre-commit/);

    const forced = await runInit(["init", "--pre-commit", "--force"]);
    assert.equal(forced.code, 0, forced.log);
    assert.equal(readFileSync(shimPath, "utf8"), "#!/bin/sh\nexec husky-run pre-commit\n", "still theirs");
    assert.match(forced.out, /already exists and was left alone; add this line to it/);
  } finally {
    process.chdir(here);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("config: the file init writes is valid, names the files and every shipped rule, and nothing else is set", () => {
  // A starter config that errors, or that silently changes behaviour, is worse
  // than none. Since 0.5 a config selects its rules, so the starter lists
  // every shipped language/id turned on -- a reader deletes what they do not want --
  // and every other setting commented with its default.
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-cfg-"));
  try {
    const text = initialConfig(["typescript/fn-name-promises", "rust/fn-name-promises", "typescript/comment-describes-block"]);
    const { config, errors } = loadConfig(writeConfig(dir, text));
    assert.deepEqual(errors, [], "the shipped starter config must parse clean");
    assert.deepEqual(config, { files: ["src"], rules: { "typescript/fn-name-promises": { enabled: true }, "rust/fn-name-promises": { enabled: true }, "typescript/comment-describes-block": { enabled: true } } });
    assert.match(text, /apiKeyEnv/, "and it must say where the key goes");
    assert.ok(!/^\s*apiKey:/m.test(text), "and never suggest putting the key in it");
    assert.match(text, /\.jev-lint\/rules/, "and says where a rule of one's own goes");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync("config: init writes a language-qualified key for every shipped rule", async () => {
  const dir = mkdtempSync(join(tmpdir(), "jev-lint-init-"));
  try {
    const path = join(dir, ".jev-lint.yaml");
    assert.equal(await main(["init", "--config", path], { out: () => {}, log: () => {} }), 0);
    const { config, errors } = loadConfig(path);
    assert.deepEqual(errors, []);
    const names = Object.keys(config.rules ?? {}).sort();
    const shipped = shippedRulesPath();
    assert.ok(shipped);
    const expected = loadRules([shipped!]).rules.map((rule) => `${rule.languageDir}/${rule.id}`).sort();
    assert.deepEqual(names, expected, "init must list every shipped rule separately");
    assert.ok(names.every((name) => name.includes("/")), "a bare id would enable several languages at once");
    assert.ok(names.includes("moonbit/fn-name-promises"));
    assert.ok(names.includes("typescript/fn-name-promises"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
