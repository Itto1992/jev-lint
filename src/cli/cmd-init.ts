/**
 * `jev-lint init`: a starter config, or a git hook.
 */
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { CONFIG_NAMES, cloudCliIdentity, cloudGrant, customHookCommand, hookShim, initialConfig, initialHook, initialPushHook, isLegacyShim } from "../config.ts";
import { API_KEY_VARS, fromEnv } from "../jev.ts";
import { loadRules, shippedRulesPath } from "../rules.ts";
import type { Options, Log } from "./args.ts";

/**
 * `jev-lint init`: write a config to start from.
 *
 * Refuses to overwrite without `--force`, because the file it would replace is
 * the one holding someone's calibrated cutoffs.
 */
export function cmdInit(opts: Options, out: Log, log: Log): number {
  if (opts.preCommit) return cmdInitHook(opts, out, log, "pre-commit");
  if (opts.prePush) return cmdInitHook(opts, out, log, "pre-push");
  const target = opts.config && opts.config !== "none" ? opts.config : CONFIG_NAMES[0];
  if (existsSync(target) && !opts.force) {
    log(`${target} already exists; pass --force to overwrite it`);
    return 2;
  }
  // The starter lists every shipped rule, on: the catalogue, to prune.
  const shippedDir = shippedRulesPath();
  const keys = shippedDir ? loadRules([shippedDir]).rules.map((r) => r.languageDir ? `${r.languageDir}/${r.id}` : r.id).sort() : [];
  try {
    writeFileSync(target, initialConfig(keys));
  } catch (err: unknown) {
    log(`could not write ${target}: ${String(err).slice(0, 160)}`);
    return 2;
  }

  const keyVariable = ["OPENROUTER_API_KEY", ...API_KEY_VARS].find((name) => fromEnv([name]));
  if (opts.format === "json") {
    out(JSON.stringify({ wrote: target, keySet: !!keyVariable }, null, 2));
    return 0;
  }
  out(`wrote ${target}`);
  out("");
  if (keyVariable) {
    out(`${keyVariable} is set. Next:`);
  } else {
    out(`Set your API key, then run:`);
    out(`  export ${API_KEY_VARS[0]}=...`);
  }
  out(`  npx jev-lint check src --dry-run   # what it would ask, and the price`);
  out(`  npx jev-lint check src             # ask it`);
  out("");
  out("Every shipped rule is enabled in the file; remove or turn off those you do not want.");
  out("The shipped rules' cutoffs were fitted to this");
  out("package's own corpus -- see `jev-lint gaps` and `jev-lint calibrate`");
  out("before trusting them on your code.");
  return 0;
}

type HookChange = { path: string; dir: string; previous: string | null };

class IncompleteHookRollback extends Error {}

function cleanHookDirectory(dir: string, log: Log) {
  try { rmSync(dir, { recursive: true, force: true }); }
  catch (error) { log(`could not remove temporary directory ${dir}: ${String(error).slice(0, 160)}`); }
}

function rollbackHookFiles(pending: HookChange[], log: Log) {
  const failed: string[] = [];
  for (const { previous, path, dir } of pending.reverse()) {
    try {
      if (previous) renameSync(previous, path);
      else rmSync(path, { force: true });
      cleanHookDirectory(dir, log);
    } catch (error) {
      log(`could not restore ${path} from ${dir}: ${String(error).slice(0, 160)}`);
      failed.push(path);
    }
  }
  if (failed.length) throw new IncompleteHookRollback(`could not restore ${failed.join(", ")}`);
}

function installHookFile(path: string, contents: string | null, mode: number, replace: boolean, log: Log, pending?: HookChange[]) {
  const dir = mkdtempSync(join(dirname(path), `.${basename(path)}.init-${process.pid}-`));
  const previous = pending && replace ? join(dir, "previous") : null;
  try {
    if (mode & 0o111) writeFileSync(join(dir, ".gitignore"), "*\n", { flag: "wx" });
    if (previous) linkSync(path, previous);
    if (contents === null) rmSync(path);
    else {
      const temp = join(dir, "hook");
      writeFileSync(temp, contents, { mode, flag: "wx" });
      if (mode & 0o111) accessSync(temp, constants.X_OK);
      if (replace) renameSync(temp, path);
      else linkSync(temp, path);
    }
  } catch (error) {
    cleanHookDirectory(dir, log);
    throw error;
  }
  if (pending) pending.push({ path, dir, previous });
  else cleanHookDirectory(dir, log);
}

/**
 * `init --pre-commit` / `init --pre-push`: write the hook's body into the
 * repository and a shim into git's own hooks directory.
 *
 * Both paths are asked of git rather than assumed (`.git/hooks` for the
 * shim, the working tree's root for the body), because a worktree's hooks
 * live in the main repository and `core.hooksPath` can move them anywhere.
 */
export function cmdInitHook(opts: Options, out: Log, log: Log, which: "pre-commit" | "pre-push"): number {
  let hooksDir: string;
  let grant: string;
  let root: string;
  try {
    // git's own "not a git repository" is caught and reworded below.
    const gitPath = (...args: string[]) => execFileSync("git", ["rev-parse", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trimEnd();
    hooksDir = gitPath("--git-path", "hooks");
    grant = gitPath("--git-path", cloudGrant(which));
    root = gitPath("--show-toplevel");
  } catch {
    log(`not inside a git repository, so there is nowhere to put a ${which} hook`);
    return 2;
  }
  const grantLock = `${grant}.lock`;
  const repairLock = join(root, ".jev-lint", "hooks", `.${which}.lock`);
  let lock = grantLock;
  try {
    try { installHookFile(grantLock, `${process.pid}\n`, 0o600, false, log); }
    catch (error) {
      if (opts.cloudHook || opts.revokeCloudHook || !["EACCES", "EPERM", "EROFS"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      lock = repairLock;
      mkdirSync(dirname(lock), { recursive: true });
      mkdirSync(lock, { mode: 0o700 });
    }
  } catch (error) {
    log(`could not lock ${which} at ${lock}: ${String(error).slice(0, 160)}`);
    return 2;
  }
  const readOnly = lock === repairLock;
  let result = 2;
  try {
    const granted = !!lstatSync(grant, { throwIfNoEntry: false });
    if (opts.revokeCloudHook) {
      if (granted) rmSync(grant);
      result = 0;
    } else {
      const otherLock = readOnly ? grantLock : repairLock;
      if (lstatSync(otherLock, { throwIfNoEntry: false })) log(`Cannot update ${which} while ${otherLock} exists.`);
      else result = installHook(opts, out, log, which, { root, hooksDir, grant, granted, readOnly });
    }
  } catch (error) {
    if (error instanceof IncompleteHookRollback) {
      log(`hook update incomplete, check ${lock} before reinstalling: ${error.message}`);
      return 2;
    }
    const operation = opts.revokeCloudHook ? "revoke Cloud approval for" : "install";
    log(`could not ${operation} ${which}: ${String(error).slice(0, 160)}`);
  }
  try {
    if (readOnly) rmdirSync(lock);
    else rmSync(lock, { force: true });
  } catch (error) {
    log(`could not release ${lock}: ${String(error).slice(0, 160)}`);
    return 2;
  }
  if (opts.revokeCloudHook && result === 0) {
    if (opts.format === "json") out(JSON.stringify({ hook: which, revoked: true }));
    else out(`Cloud approval removed for future ${which} runs. Reviews already in progress can finish.`);
  }
  return result;
}

function activeHookRun(path: string): string | undefined {
  const dir = dirname(path);
  if (!existsSync(dir)) return undefined;
  const prefix = basename(path) + ".run.";
  const active = readdirSync(dir, { withFileTypes: true }).find(entry =>
    entry.isDirectory() && entry.name.startsWith(prefix) && /^[1-9]\d*$/.test(entry.name.slice(prefix.length)));
  return active && join(dir, active.name);
}

function installHook(opts: Options, out: Log, log: Log, which: "pre-commit" | "pre-push",
  { root, hooksDir, grant, granted, readOnly }: { root: string; hooksDir: string; grant: string; granted: boolean; readOnly: boolean }): number {
  const bodyDir = join(root, ".jev-lint", "hooks");
  const body = join(bodyDir, which);
  const shimPath = join(hooksDir, which);
  const relBody = `.jev-lint/hooks/${which}`;

  const bodyExists = existsSync(body);
  const shim = hookShim();
  let installed: string | undefined;
  try {
    const file = lstatSync(shimPath, { throwIfNoEntry: false });
    if (file) installed = file.isFile() ? readFileSync(shimPath, "utf8") : "";
  } catch { installed = ""; }
  const legacy = installed !== undefined && isLegacyShim(installed);
  const shimIsOurs = installed === shim || legacy;
  const writeBody = !bodyExists || opts.force;
  const writeShim = installed === undefined;

  if (readOnly && (writeShim || granted)) {
    log(`cannot update ${which} with read-only Git metadata`);
    return 2;
  }
  if (legacy && (opts.force || opts.cloudHook || granted)) {
    log(`Stop older ${which} hooks and their reviews in all shared checkouts. Inspect and move ${shimPath} aside, then repeat init.`);
    return 2;
  }
  if (!opts.force && granted && !opts.cloudHook) {
    log(`Review ${relBody} and repeat init with --force to refresh the hook and its local mode.`);
    return 2;
  }

  if (!writeBody && !writeShim && (!opts.cloudHook || granted)) {
    log(`${body} already exists; pass --force to overwrite it`);
    return 2;
  }

  const pending: HookChange[] = [];
  try {
    if (opts.cloudHook || writeBody) {
      const active = activeHookRun(grant) ?? activeHookRun(body);
      if (active) {
        log(`Cannot update ${which} while a hook is active. After an interruption, verify that the hook and its reviews have stopped before removing ${active}.`);
        return 2;
      }
    }
    const generate = which === "pre-commit" ? initialHook : initialPushHook;
    if (writeBody) mkdirSync(bodyDir, { recursive: true });
    else {
      const tracked = readFileSync(body, "utf8");
      if (opts.cloudHook ? tracked !== generate(true) : tracked.includes("--cloud-hook")) {
        log(`${relBody} does not match the requested --cloud-hook setting. Review the file and repeat init with the matching mode or --force to replace it.`);
        return 2;
      }
    }
    if (opts.cloudHook) {
      if (shimIsOurs) {
        try { accessSync(shimPath, constants.X_OK); }
        catch {
          log(`Restore execute permission with chmod +x on ${shimPath} before enabling Cloud.`);
          return 2;
        }
      }
      if (!writeBody) {
        try { accessSync(body, constants.X_OK); }
        catch {
          log(`${relBody} needs execute permission. Run chmod +x ${relBody} or repeat init with --force.`);
          return 2;
        }
      }
    }
    if (writeShim) mkdirSync(hooksDir, { recursive: true });
    if (opts.cloudHook || granted) {
      if (granted && !lstatSync(grant).isFile()) throw new Error(`expected a regular file at ${grant}`);
      let approval: string | null = null;
      if (opts.cloudHook) {
        try {
          const identity = execFileSync(process.execPath, ["--input-type=commonjs", "-e", cloudCliIdentity],
            { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
          approval = `${identity}\n${generate(true)}`;
        } catch {
          log("Verify the root lockfile, installed dependencies and executable ./node_modules/.bin/jev-lint before using --cloud-hook.");
          return 2;
        }
      }
      installHookFile(grant, approval, 0o600, granted, log, pending);
    }
    if (writeBody) installHookFile(body, generate(opts.cloudHook), 0o755, bodyExists, log, writeShim ? pending : undefined);
    if (writeShim) installHookFile(shimPath, shim, 0o755, false, log);
  } catch (err: unknown) {
    log(`could not install ${which}: ${String(err).slice(0, 160)}`);
    rollbackHookFiles(pending, log);
    return 2;
  }
  for (const { dir } of pending) cleanHookDirectory(dir, log);

  if (opts.format === "json") {
    out(JSON.stringify({ wrote: writeBody ? body : null, shim: writeShim ? shimPath : null, hook: which }, null, 2));
    return 0;
  }
  if (writeBody) {
    out(`wrote ${body}`);
  } else {
    out(`${body} already exists; left as is (pass --force to overwrite it)`);
  }
  if (writeShim) {
    out(writeBody ? `and ${shimPath}, which finds and runs it` : `wrote ${shimPath}, which finds and runs it`);
  } else if (shimIsOurs) {
    out(`${shimPath} already points at it`);
  } else {
    out(`${shimPath} already exists and was left alone; add this line to it:`);
    out(`  ${customHookCommand(which)}`);
  }
  out("");
  out("The hook itself is tracked in the repository, so it is reviewed like");
  out("any other file; git's own copy is a shim that finds it and exits 0");
  out("silently when it is not there -- a clone that has the shim before it");
  out("has the body can still commit.");
  out("");
  if (!writeBody) return 0;
  if (opts.cloudHook) {
    out("The hook uses ./node_modules/.bin/jev-lint when JEV_LINT_GOOGLE_CLOUD_PROJECT");
    out("is set and a Google Cloud model is selected.");
    return 0;
  }
  if (which === "pre-commit") {
    out("It reviews the staged diff and judges it against AGENTS.md (CLAUDE.md fallback)");
    out("on every commit, prints what it finds, and blocks only on a rule with");
    out("`severity: error` -- no shipped rule has it. With no API key in the");
    out("environment, or a request that fails outright, it steps aside. Skip it");
    out("once with `git commit --no-verify`; remove it by deleting the body.");
  } else {
    out("It judges the commits not yet on the upstream -- does each message");
    out("describe its diff -- prints what it finds, and blocks only on a rule");
    out("with `severity: error`. With no API key, no upstream yet, or a");
    out("request that fails outright, it steps aside. Skip it once with");
    out("`git push --no-verify`; remove it by deleting the body.");
  }
  return 0;
}
