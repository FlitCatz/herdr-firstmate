const GIT_TIMEOUT_MS = 3000;
const FETCH_TIMEOUT_MS = 10000;
const EMPTY_COUNTS = { ahead: null, behind: null, dirty: null };

// Keep Git rooted at the chosen checkout even if Herdr was started from a worktree.
const GIT_ENV = [
  "-u", "GIT_COMMON_DIR", "-u", "GIT_INDEX_FILE", "-u", "GIT_OBJECT_DIRECTORY",
  "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "-u", "GIT_NAMESPACE",
  "-u", "GIT_CONFIG", "-u", "GIT_CONFIG_PARAMETERS", "-u", "GIT_QUARANTINE_PATH",
  "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1",
  "GIT_NO_REPLACE_OBJECTS=1", "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/usr/bin/false",
  "GIT_SSH_COMMAND=ssh -o BatchMode=yes -o StrictHostKeyChecking=yes",
  "GIT_ALLOW_PROTOCOL=file:git:http:https:ssh",
];

async function checkedOutput(exec, command, args, options) {
  const result = await exec(command, args, options).catch(() => null);
  return result?.code === 0 ? result.stdout : null;
}

async function physicalPath(exec, path) {
  const output = await checkedOutput(exec, "/bin/pwd", ["-P"], { cwd: path, timeout: GIT_TIMEOUT_MS });
  return output?.replace(/\r?\n$/, "") ?? null;
}

function dirtyFiles(records) {
  let count = 0;
  for (let i = 0; i < records.length; i++) {
    if (!/^[12u?] /.test(records[i])) continue;
    count++;
    if (records[i].startsWith("2 ")) i++; // A rename has one additional NUL-delimited path.
  }
  return count;
}

async function checkWorkingCopy(exec, path, expectedOrigin) {
  const git = (args, timeout = GIT_TIMEOUT_MS) => checkedOutput(exec, "/usr/bin/env", [
    ...GIT_ENV, "git", "-C", path, "--git-dir=.git", "--work-tree=.",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "credential.interactive=false", ...args,
  ], { timeout });

  const origin = await git(["remote", "get-url", "--all", "origin"]);
  if (origin?.replace(/\r?\n$/, "") !== expectedOrigin) {
    return { ...EMPTY_COUNTS, detail: origin ? "Origin does not match the mapping" : "Origin unavailable" };
  }
  const status = await git(["status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind",
    "--untracked-files=all", "--ignore-submodules=none"]);
  if (status === null) return { ...EMPTY_COUNTS, detail: "Working copy status unavailable" };
  const records = status.split("\0");
  const local = { ...EMPTY_COUNTS, dirty: dirtyFiles(records) };
  const head = records.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  const branch = records.find((line) => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
  if (!/^[\da-f]{40}(?:[\da-f]{24})?$/.test(head ?? "") || !branch || branch === "(detached)") {
    return { ...local, detail: "No current branch with an origin upstream" };
  }
  const branchRef = `refs/heads/${branch}`;
  const upstream = await git(["for-each-ref", "--count=1", "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)", "--", branchRef]);
  const [ref, remote, upstreamRef] = (upstream ?? "").trimEnd().split("\0");
  if (ref !== branchRef || remote !== "origin" || !upstreamRef?.startsWith("refs/heads/")) {
    return { ...local, detail: "No current branch with an origin upstream" };
  }
  if ((await git(["rev-parse", "--is-shallow-repository"]))?.trim() !== "false") {
    return { ...local, detail: "Complete commit history unavailable" };
  }

  // Use a private ref and override configured refmaps. Even an unusual origin
  // refspec must not update local branches, tags, or the user's tracking refs.
  const fetched = `refs/fm-board/origin/${upstreamRef.slice("refs/heads/".length)}`;
  const fetch = await git([
    "fetch", "--refmap=", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
    "--no-auto-maintenance", "--no-write-commit-graph", "--no-write-fetch-head",
    "--upload-pack=git-upload-pack", "--", "origin", `+${upstreamRef}:${fetched}`,
  ], FETCH_TIMEOUT_MS);
  if (fetch === null) return { ...local, detail: "Origin fetch failed" };
  const counts = (await git(["rev-list", "--left-right", "--count", `${head}...${fetched}`, "--"]))?.trim().match(/^(\d+)\s+(\d+)$/);
  if (!counts) return { ...local, detail: "Upstream comparison unavailable" };
  return { ahead: Number(counts[1]), behind: Number(counts[2]), dirty: local.dirty };
}

// data/projects.md owns project names. This file supplies each opted-in row's
// expected origin and the one working copy to check for it.
export async function readProjectGit(exec, readTextFile, home, names, projectRoot = `${home}/projects`) {
  let mapping;
  try { mapping = JSON.parse(await readTextFile(`${home}/config/board-project-git.json`)); }
  catch { return new Map(); }
  const result = new Map();
  if (!mapping || typeof mapping !== "object" || Array.isArray(mapping)) return result;
  const mapped = names.filter((name) => Object.hasOwn(mapping, name));
  if (!mapped.length) return result;
  const cloneRoots = new Set([projectRoot, `${home}/projects`]);
  for (const root of [...cloneRoots]) cloneRoots.add(await physicalPath(exec, root));

  // One checkout at a time so a slow origin never starts a batch of network jobs.
  for (const name of mapped) {
    const { path, origin } = mapping[name] ?? {};
    if (typeof path !== "string" || !path.startsWith("/") || /[\0\r\n]/.test(path) ||
        typeof origin !== "string" || !origin || /[\0\r\n]/.test(origin)) {
      result.set(name, { ...EMPTY_COUNTS, detail: "Invalid working copy mapping" });
      continue;
    }
    const directory = await physicalPath(exec, path);
    if (!directory) result.set(name, { ...EMPTY_COUNTS, detail: "Working copy unavailable" });
    else if ([...cloneRoots].some((root) => root && (directory === root || directory.startsWith(`${root}/`)))) {
      result.set(name, { ...EMPTY_COUNTS, detail: "Mapping points to a Firstmate clone" });
    } else result.set(name, await checkWorkingCopy(exec, directory, origin));
  }
  return result;
}
