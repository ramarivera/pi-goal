// Run in the consumer's checkout. See docs/openspec-check.md.
// Only the repository's runner decides what a CHECK may execute. Never shell-eval Markdown.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import { parseArgs } from "node:util";

type Requirement = { title: string; checks: string[]; errors: string[] };
type Runner = (command: string) => true;

function git(...args: string[]) {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 32 * 1024 * 1024 });
}
const paths = (list: string) => list.split("\0").filter(Boolean);
const changes = "openspec/changes/";
const archive = changes + "archive/";
const slug = /^[a-z0-9][a-z0-9-]*$/;

// Ignore example tasks and commands inside fenced code.
function prose(source: string) {
  let fence = "";
  return source.split(/\r?\n/).filter((line) => {
    if (fence) {
      if (line.trim().startsWith(fence) && !line.trim().slice(fence.length).replaceAll(fence[0]!, "")) fence = "";
      return false;
    }
    fence = /^\s*(`{3,}|~{3,})/.exec(line)?.[1] ?? "";
    return !fence;
  });
}

function requirements(source: string): Requirement[] {
  const result: Requirement[] = [];
  let current: Requirement | undefined;
  let scenario = "";
  let count = 0;
  const finish = () => {
    if (current && scenario && !count) current.errors.push(`no CHECK for scenario "${scenario}"`);
    scenario = "";
    count = 0;
  };
  for (const raw of prose(source)) {
    const line = raw.trim();
    if (/^#{1,4}\s/.test(line)) finish();
    if (/^#{1,3}\s/.test(line)) {
      const title = /^###\s+Requirement:\s*(.+)$/i.exec(line)?.[1];
      current = title ? { title, checks: [], errors: [] } : undefined;
      if (current) result.push(current);
    }
    if (!current) continue;
    const name = /^####\s+Scenario:\s*(.+)$/i.exec(line)?.[1];
    if (name) scenario = name;
    if (!/^-\s+\*\*CHECK\*\*/i.test(line)) continue;
    if (!scenario || !/^-\s+\*\*CHECK\*\*\s+`[^`]+`(?: and `[^`]+`)*$/.test(line)) {
      current.errors.push("malformed CHECK or missing scenario");
    } else {
      for (const match of line.matchAll(/`([^`]+)`/g)) current.checks.push(match[1]!.trim());
      count++;
    }
  }
  finish();
  return result;
}

function tasks(source: string) {
  return prose(source).flatMap((line) => {
    const match = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(line);
    if (!match) return [];
    const text = match[2]!.trim();
    const refs = [...text.matchAll(/\[covers:\s*([^\]]+)\]/gi)].map((m) => m[1]!.trim());
    return [{ done: match[1] !== " ", text, refs }];
  });
}

// The test runner must identify what actually passed. A successful empty process is insufficient.
export function runCheck(command: string): true {
  const accept = /^pnpm test:(accept|arch|infra) ([\w][\w./-]*)$/.exec(command);
  const node = /^node --test ([\w][\w./-]*\.test\.[cm]?[jt]s)$/.exec(command);
  if (!accept && !node) throw new Error("unsupported CHECK, register a runner for this command");
  const file = node && posix.normalize(node[1]!);
  if (file?.startsWith("../")) throw new Error("test outside the repository");
  const result = accept
    ? spawnSync("pnpm", [`test:${accept[1]}`, accept[2]!], { encoding: "utf8" })
    : spawnSync(process.execPath, ["--test", "--test-reporter=tap", file!], { encoding: "utf8" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`exit ${result.status ?? result.signal}`);
  if (accept) {
    const id = (accept[1] === "accept" ? "" : accept[1] + "/") + accept[2];
    if (!result.stdout.split(/\r?\n/).includes("PASS " + id)) throw new Error(`no PASS ${id} from runner`);
  } else if (
    // Node records the file itself as a passing subtest when it defines no tests.
    result.stdout.replaceAll("\\", "/").split(/\r?\n/).includes("ok 1 - " + file) ||
    !/^# pass [1-9]\d*\r?$/m.test(result.stdout) ||
    /^# (?:skipped|todo) [1-9]/m.test(result.stdout)
  ) {
    throw new Error("no passing tests or skipped tests");
  }
  return true;
}

// Inspect the actual published branch, never a possibly stale tracking ref.
// The caller supplies a trusted origin and fetches its history before verification.
function published(head: string, ref: string) {
  if (!/^refs\/heads\/[\w./-]+$/.test(ref)) throw new Error("expected a full branch ref");
  git("check-ref-format", ref);
  const remote = git("ls-remote", "--refs", "origin", ref).trim().split("\t");
  if (remote[1] !== ref || !remote[0]) throw new Error(head + " not published on " + ref);
  if (remote[0] === head) return;
  try { git("merge-base", "--is-ancestor", head, remote[0]); }
  catch { throw new Error(head + " not published or remote history missing, fetch " + ref); }
  const drift = paths(git("diff", "--no-renames", "--name-only", "-z", head, remote[0]));
  if (drift.some((f) => !/^docs\/.+\.md$/.test(f))) throw new Error("release inputs changed on " + ref);
}

// One independently discoverable entry point per file. A consumer with routes
// or multiple actions per file supplies its own trusted scanner instead.
function inventory(head: string, folder: string): readonly string[] {
  if (!/^[\w.-]+(?:\/[\w.-]+)*$/.test(folder) || folder.split("/").includes(".."))
    throw new Error("expected a repository-relative inventory directory");
  folder = folder.split("/").filter((part) => part !== ".").join("/");
  if (!folder) throw new Error("expected an inventory directory below the repository root");
  return paths(git("ls-tree", "-rz", "--name-only", head, "--", folder + "/"))
    .map((file) => file.slice(folder.length + 1).replace(/\.[^.]+$/, ""));
}

export function check(args: string[], run: Runner = runCheck, discover = inventory) {
  const { values } = parseArgs({ args, options: {
    delivery: { type: "string" }, inventory: { type: "string" }, published: { type: "string" },
    base: { type: "string" }, archive: { type: "string" }, worktree: { type: "boolean" },
  } });
  if (git("rev-parse", "--show-prefix").trim()) throw new Error("run at the repository root");
  if (Boolean(values.base) === Boolean(values.archive) || (values.archive && !slug.test(values.archive))) {
    throw new Error("expected --base <commit> [--worktree] or --archive <change>");
  }
  const delivery = values.delivery;
  if ([delivery, values.inventory, values.published].some((v) => v !== undefined) &&
      (!delivery || !slug.test(delivery) || !values.inventory || !values.published || !values.base || values.worktree || values.archive))
    throw new Error("delivery needs --base, --delivery, --inventory and --published in a clean checkout");
  const head = git("rev-parse", "HEAD").trim();
  const base = values.base && git("rev-parse", "--verify", "--end-of-options", values.base + "^{commit}").trim();
  function clean() {
    if (values.worktree || values.archive) return;
    if (delivery) published(head, values.published!);
    if (git("rev-parse", "HEAD").trim() !== head || git("status", "--porcelain", "--untracked-files=normal")) {
      throw new Error("commit check needs a clean checkout at " + head);
    }
  }
  clean();
  const files = paths(git("ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", changes)).filter((file) => existsSync(file));
  const pending = new Map<string, Set<string>>();
  const errors = new Set<string>();
  const cache = new Map<string, Requirement[]>();
  function specs(dir: string) {
    if (!cache.has(dir)) cache.set(dir, files
      .filter((file) => file.startsWith(dir + "/specs/") && file.endsWith("/spec.md"))
      .flatMap((file) => requirements(readFileSync(file, "utf8"))));
    return cache.get(dir)!;
  }
  // Keep the base scenarios independent of edits to tasks and delta specs.
  const originals = new Map<string, Requirement[]>();
  function priorSpecs(dir: string) {
    if (!base) return [];
    if (!originals.has(dir)) {
      const atBase = (path: string) => paths(git("ls-tree", "-rz", "--name-only", base, "--", path + "/specs/"));
      let list = atBase(dir);
      if (!list.length && dir.startsWith(archive)) {
        list = atBase(changes + dir.slice(archive.length).replace(/^\d{4}-\d{2}-\d{2}-/, ""));
      }
      originals.set(dir, list.filter((f) => f.endsWith("/spec.md")).flatMap((f) => requirements(git("show", base + ":" + f))));
    }
    return originals.get(dir)!;
  }
  function requireProof(dir: string, title: string) {
    const label = `${dir.slice(changes.length)} / ${title}`;
    const matches = specs(dir).filter((one) => one.title === title);
    const req = matches[0];
    if (!req || matches.length !== 1) return errors.add(`${label}: missing or ambiguous requirement`);
    if (!req.checks.length) errors.add(`${label}: missing CHECK`);
    for (const problem of req.errors) errors.add(`${label}: ${problem}`);
    const previous = priorSpecs(dir).filter((one) => one.title === title);
    for (const command of [...req.checks, ...previous.flatMap((one) => one.checks)]) {
      if (!pending.has(command)) pending.set(command, new Set());
      pending.get(command)!.add(label);
    }
  }
  function linkedChange(id: string) {
    const active = changes + id;
    if (files.some((file) => file.startsWith(active + "/"))) return active;
    const matches = new Set(files.filter((file) => file.startsWith(archive))
      .map((file) => file.slice(archive.length).split("/")[0]!)
      .filter((name) => name.replace(/^\d{4}-\d{2}-\d{2}-/, "") === id));
    if (matches.size !== 1) throw new Error(`${id}: missing or ambiguous archived change`);
    return archive + [...matches][0];
  }
  function links(dir: string, task: ReturnType<typeof tasks>[number]) {
    for (const ref of task.refs) {
      const other = /^([a-z0-9-]+)#(.+)$/.exec(ref);
      requireProof(other ? linkedChange(other[1]!) : dir, other?.[2] ?? ref);
    }
  }
  function whole(dir: string) {
    if (!specs(dir).length) errors.add(dir + ": no requirements to verify");
    for (const req of specs(dir)) requireProof(dir, req.title);
    const file = dir + "/tasks.md";
    if (!files.includes(file)) errors.add(file + ": missing tasks");
    else for (const task of tasks(readFileSync(file, "utf8"))) links(dir, task);
  }
  if (delivery) {
    const dir = linkedChange(delivery);
    const required = discover(head, values.inventory!);
    if (!required.length || new Set(required).size !== required.length || required.some((name) => !name.trim()))
      throw new Error("empty or ambiguous capability inventory");
    git("merge-base", "--is-ancestor", base!, head);
    const previous = discover(base!, values.inventory!);
    for (const title of previous) {
      if (!required.includes(title)) errors.add("capability removed since base: " + title);
    }
    whole(dir);
    const file = dir + "/tasks.md";
    const checklist = files.includes(file) ? tasks(readFileSync(file, "utf8")) : [];
    if (!checklist.length || checklist.some((task) => !task.done || !task.refs.length))
      errors.add(file + ": delivery requires completed tasks with coverage");
    for (const title of required) requireProof(dir, title);
  }
  if (values.archive) whole(changes + values.archive);
  if (base) {
    const old = new Set(paths(git("ls-tree", "-rz", "--name-only", base, "--", changes)));
    const changed = new Set([
      ...paths(git("diff", "--no-renames", "--name-only", "-z", base, "--", changes)),
      ...files.filter((file) => !old.has(file)),
    ]);
    const archived = new Set<string>();
    for (const file of changed) {
      if (file.startsWith(archive) && !old.has(file)) {
        archived.add(archive + file.slice(archive.length).split("/")[0]);
        continue;
      }
      if (!/^openspec\/changes\/[^/]+\/tasks\.md$/.test(file)) continue;
      if (!files.includes(file)) {
        const target = files.find((name) => name.startsWith(archive) && !old.has(name) && name.endsWith("-" + file.slice(changes.length)));
        if (!target) {
          errors.add(file + ": removed without a verifiable archive");
        } else {
          const dir = target.slice(0, -"/tasks.md".length);
          for (const prior of tasks(git("show", base + ":" + file))) links(dir, prior);
          const prefix = file.slice(0, -"tasks.md".length) + "specs/";
          for (const original of old) {
            if (!original.startsWith(prefix) || !original.endsWith("/spec.md")) continue;
            for (const req of requirements(git("show", base + ":" + original))) requireProof(dir, req.title);
          }
        }
        continue;
      }
      const dir = file.slice(0, -"/tasks.md".length);
      const original = old.has(file) ? tasks(git("show", base + ":" + file)) : [];
      const before = original.filter((t) => t.done);
      for (const task of tasks(readFileSync(file, "utf8"))) {
        if (!task.done) continue;
        const index = before.findIndex((t) => t.text === task.text);
        if (index >= 0) { before.splice(index, 1); continue; }
        if (!task.refs.length) errors.add(`${file}: ${task.text} needs [covers: Requirement title]`);
        // Preserve the requirements already linked to this numbered task in the base.
        const id = /^\d+(?:\.\d+)*[a-z]?\b/i.exec(task.text)?.[0];
        const prior = id && original.find((t) => t.text.split(/\s+/)[0] === id);
        if (prior) links(dir, prior);
        const description = (line: string) => line.replace(/^\d+(?:\.\d+)*[a-z]?\s+/i, "")
          .replace(/\[covers:[^\]]+\]/gi, "").trim();
        for (const oldTask of original) {
          if (description(oldTask.text) === description(task.text)) links(dir, oldTask);
        }
        links(dir, task);
      }
    }
    for (const dir of archived) whole(dir);
  }
  for (const [command, labels] of pending) {
    try { if (run(command) !== true) throw new Error("runner did not confirm a pass"); }
    catch (error) { errors.add(`${[...labels].join(", ")}: ${command}: ${String(error)}`); }
  }
  if (errors.size) throw new Error([...errors].join("\n"));
  clean();
  console.log(`OpenSpec: ${pending.size} CHECKs passed on ${values.worktree || values.archive ? "working tree" : head}`);
}

if (import.meta.main) {
  try { check(process.argv.slice(2)); }
  catch (error) { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; }
}
