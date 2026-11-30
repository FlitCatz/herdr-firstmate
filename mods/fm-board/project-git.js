const GIT_TIMEOUT_MS = 3000;
const LOOKUP_TIMEOUT_MS = 10000;
const LOOKUP_CLEANUP_GRACE_MS = 2000;
const EMPTY_COUNTS = { ahead: null, behind: null, dirty: null };
const COMMIT_ID = /^(?:[\da-f]{40}|[\da-f]{64})$/;
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];

// Herdr's exec timeout stops only its direct child. Give the lookup its own
// process group so Git transport helpers cannot hold its pipes open.
const LOOKUP_WITH_DEADLINE = `
import os
import signal
import subprocess
import sys
import time

child_changed = False
interrupted = 0

def note_signal(signum, _frame):
    global child_changed, interrupted
    if signum == signal.SIGCHLD:
        child_changed = True
    else:
        interrupted = signum

for signum in (signal.SIGCHLD, signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(signum, note_signal)

deadline = time.monotonic() + int(sys.argv[1]) / 1000
child = subprocess.Popen(sys.argv[2:], stdin=subprocess.DEVNULL, start_new_session=True)
timed_out = False
try:
    while not child_changed and not interrupted:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            timed_out = True
            break
        time.sleep(min(remaining, 0.05))
finally:
    # Keep the leader unreaped until after signaling its group, so its PID
    # cannot be reused for an unrelated group during cleanup.
    try:
        os.killpg(child.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    except PermissionError:
        # macOS can return EPERM when the group contains only the exited leader.
        if sys.platform != "darwin" or not child_changed:
            raise
    code = child.wait()

if interrupted:
    sys.exit(128 + interrupted)
if timed_out:
    sys.exit(124)
sys.exit(code if code >= 0 else 128 - code)
`;

// Keep Git rooted at the chosen checkout even if Herdr was started from a worktree.
const GIT_ENV = [
  "-u", "GIT_COMMON_DIR", "-u", "GIT_INDEX_FILE", "-u", "GIT_OBJECT_DIRECTORY",
  "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "-u", "GIT_NAMESPACE",
  "-u", "GIT_CONFIG", "-u", "GIT_CONFIG_PARAMETERS", "-u", "GIT_QUARANTINE_PATH",
  "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0",
  "GIT_NO_REPLACE_OBJECTS=1", "GIT_TERMINAL_PROMPT=0", "GIT_ASKPASS=/usr/bin/false",
  `GIT_SSH_COMMAND=ssh ${SSH_OPTIONS.join(" ")}`,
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

function isInside(roots, directory) {
  return [...roots].some((root) => root && (directory === root || directory.startsWith(`${root}/`)));
}

// Accepts only identity files and IdentitiesOnly=yes. Anything else returns null.
async function sshIdentityArgs(exec, value) {
  const [program, ...words] = value.split(/[ \t]+/);
  if (program !== "ssh" && program !== "/usr/bin/ssh") return null;
  const args = [];
  for (let i = 0; i < words.length; i += 2) {
    let setting = words[i + 1] ?? "";
    if (words[i] === "-i" && /^~?\/[A-Za-z0-9_@+=:,./-]+$/.test(setting)) {
      if (setting.startsWith("~")) {
        const userHome = (await checkedOutput(exec, "/usr/bin/printenv", ["HOME"], { timeout: GIT_TIMEOUT_MS }))?.replace(/\r?\n$/, "");
        // ssh would expand % and $ inside an identity path.
        if (!userHome || !/^\/[^%$\r\n]*$/.test(userHome)) return null;
        setting = userHome + setting.slice(1);
      }
    } else if (words[i] !== "-o" || setting !== "IdentitiesOnly=yes") return null;
    args.push(words[i], setting);
  }
  return args.includes("-i") ? args : null;
}

// Git runs GIT_SSH_COMMAND and core.sshCommand through a shell. Its ext transport
// instead starts a program from an argument list, so a chosen identity goes through that.
function sshTransport(origin, identityArgs) {
  const target = /^ssh:\/\/((?:\w[\w.+-]*@)?\w[\w.-]*)(?::(\d+))?(\/[^%]+)$/.exec(origin);
  const short = /^((?:\w[\w.+-]*@)?\w[\w.-]*):(?!\/\/)([^-].*)$/.exec(origin);
  if (!target && !short) return null;
  const destination = target ? target[1] : short[1];
  const path = target ? target[3].replace(/^\/~/, "~") : short[2];
  const port = target?.[2] ? ["-p", target[2]] : [];
  const args = ["/usr/bin/ssh", ...SSH_OPTIONS, ...identityArgs, ...port, destination,
    `git-upload-pack '${path.replace(/['!]/g, "'\\$&'")}'`];
  return `ext::${args.map((arg) => arg.replace(/[% ]/g, "%$&")).join(" ")}`;
}

function dirtyStatus(records) {
  let count = 0;
  let allStaged = true;
  for (let i = 0; i < records.length; i++) {
    const record = records[i];
    if (!/^[12u?] /.test(record)) continue;
    count++;
    if (!((record.startsWith("1 ") || record.startsWith("2 ")) && record[2] !== "." && record[3] === ".")) {
      allStaged = false;
    }
    if (record.startsWith("2 ")) i++; // A rename has one additional NUL-delimited path.
  }
  return { count, stagedOnly: count > 0 && allStaged };
}

async function checkWorkingCopy(exec, path, expectedOrigin, cloneRoots) {
  const gitArgs = [
    "git", "--no-lazy-fetch", "-C", path, "--git-dir=.git", "--work-tree=.",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "credential.interactive=false",
  ];
  const gitResult = (args) => exec("/usr/bin/env", [
    ...GIT_ENV, ...gitArgs, ...args,
  ], { timeout: GIT_TIMEOUT_MS }).catch(() => null);
  const git = async (args) => {
    const result = await gitResult(args);
    return result?.code === 0 ? result.stdout : null;
  };

  const storage = (await git(["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"]))
    ?.replace(/\r?\n$/, "").split("\n");
  if (storage?.length !== 2) return { ...EMPTY_COUNTS, detail: "Git storage unavailable" };
  for (const directory of storage) {
    const resolved = await physicalPath(exec, directory);
    if (!resolved) return { ...EMPTY_COUNTS, detail: "Git storage unavailable" };
    if (isInside(cloneRoots, resolved)) return { ...EMPTY_COUNTS, detail: "Mapping points to a Firstmate clone" };
  }

  const origin = await git(["remote", "get-url", "--all", "origin"]);
  if (origin?.replace(/\r?\n$/, "") !== expectedOrigin) {
    return { ...EMPTY_COUNTS, detail: origin ? "Origin does not match the mapping" : "Origin unavailable" };
  }
  const status = await git(["-c", "status.renameLimit=1000", "status", "--porcelain=v2", "-z", "--branch", "--no-ahead-behind",
    "--find-renames", "--untracked-files=all", "--ignore-submodules=none"]);
  if (status === null) return { ...EMPTY_COUNTS, detail: "Working copy status unavailable" };
  const records = status.split("\0");
  const { count: dirty, stagedOnly } = dirtyStatus(records);
  const local = { ...EMPTY_COUNTS, dirty, ...(stagedOnly ? { stagedOnly: true } : {}) };
  const head = records.find((line) => line.startsWith("# branch.oid "))?.slice("# branch.oid ".length);
  const branch = records.find((line) => line.startsWith("# branch.head "))?.slice("# branch.head ".length);
  if (!COMMIT_ID.test(head ?? "") || !branch || branch === "(detached)") {
    return { ...local, detail: "No current branch with an origin upstream" };
  }
  const branchRef = `refs/heads/${branch}`;
  const upstream = await git(["for-each-ref", "--count=1",
    "--format=%(refname)%00%(upstream:remotename)%00%(upstream:remoteref)%00%(upstream)", "--", branchRef]);
  const [ref, remote, upstreamRef, trackingRef] = (upstream ?? "").trimEnd().split("\0");
  if (ref !== branchRef || remote !== "origin" || !upstreamRef?.startsWith("refs/heads/")) {
    return { ...local, detail: "No current branch with an origin upstream" };
  }
  if ((await git(["rev-parse", "--is-shallow-repository"]))?.trim() !== "false") {
    return { ...local, detail: "Complete commit history unavailable" };
  }

  const compare = async (tip) => {
    const counts = (await git(["rev-list", "--left-right", "--count", `${head}...${tip}`, "--"]))?.trim().match(/^(\d+)\s+(\d+)$/);
    return counts ? { ...local, ahead: Number(counts[1]), behind: Number(counts[2]) } : null;
  };
  const withTrackingAhead = async (detail, missingRemoteTip = null) => {
    const tip = trackingRef
      ? (await git(["rev-parse", "--verify", "--quiet", "--end-of-options", trackingRef]))?.trim()
      : null;
    const counts = COMMIT_ID.test(tip ?? "") ? await compare(tip) : null;
    const fallback = { ...local, ahead: counts?.ahead ?? null };
    if (missingRemoteTip && missingRemoteTip !== tip) {
      return { ...fallback, remoteChanged: true, detail: "Fetch needed to determine the pull count" };
    }
    return { ...fallback, detail };
  };

  // Repository format is always set, so an empty or failed read never looks like an unset SSH command.
  const settings = await git(["config", "--null", "--get-regexp", "^core\\.(repositoryformatversion|sshcommand)$"]);
  if (!settings) return withTrackingAhead("SSH settings unavailable");
  const sshCommand = settings.split("\0").filter((line) => /^core\.sshcommand(?:\n|$)/.test(line)).at(-1);
  let source = "origin", lookupEnv = [];
  if (sshCommand !== undefined) {
    const identityArgs = await sshIdentityArgs(exec, sshCommand.slice("core.sshcommand\n".length));
    if (!identityArgs) return withTrackingAhead("Unsupported core.sshCommand");
    const transport = sshTransport(expectedOrigin, identityArgs);
    // Without a transport the origin must not use SSH, which would pick another identity.
    lookupEnv = [`GIT_ALLOW_PROTOCOL=${transport ? "ext" : "file:git:http:https"}`];
    if (transport) {
      source = transport;
      // A configured URL rewrite must not replace the SSH program.
      const resolved = await git(["ls-remote", "--get-url", "--", transport]);
      if (resolved?.replace(/\r?\n$/, "") !== transport) return withTrackingAhead("Origin URL rewrite unsupported");
    }
  }

  const lookup = await checkedOutput(exec, "/usr/bin/env", [
    ...GIT_ENV, ...lookupEnv, "python3", "-I", "-S", "-c", LOOKUP_WITH_DEADLINE,
    String(LOOKUP_TIMEOUT_MS), ...gitArgs,
    "ls-remote", "--refs", "--upload-pack=git-upload-pack", "--", source, upstreamRef,
  ], { timeout: LOOKUP_TIMEOUT_MS + LOOKUP_CLEANUP_GRACE_MS });
  if (lookup === null) return withTrackingAhead("Origin lookup failed");

  // ls-remote patterns may also match the tail of a different ref name.
  const matches = lookup.trimEnd().split("\n").map((line) => line.split("\t"))
    .filter((record) => record.length === 2 && record[1] === upstreamRef);
  const remoteTip = matches.length === 1 ? matches[0][0] : "";
  if (!COMMIT_ID.test(remoteTip) || remoteTip.length !== head.length || /^0+$/.test(remoteTip)) {
    return withTrackingAhead("Origin upstream unavailable");
  }
  const known = await gitResult(["rev-parse", "--verify", "--quiet", "--end-of-options", `${remoteTip}^{commit}`]);
  if (known?.code === 1 && !known.stderr) return withTrackingAhead("Upstream comparison unavailable", remoteTip);
  if (known?.code === 0 && known.stdout.trim() === remoteTip) {
    const counts = await compare(remoteTip);
    if (counts) return counts;
  }
  return withTrackingAhead("Upstream comparison unavailable");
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
  const resolvedProjectRoot = await physicalPath(exec, projectRoot);
  if (!resolvedProjectRoot) {
    for (const name of mapped) result.set(name, { ...EMPTY_COUNTS, detail: "Firstmate projects folder unavailable" });
    return result;
  }
  cloneRoots.add(resolvedProjectRoot).add(await physicalPath(exec, `${home}/projects`));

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
    else if (isInside(cloneRoots, directory)) {
      result.set(name, { ...EMPTY_COUNTS, detail: "Mapping points to a Firstmate clone" });
    } else result.set(name, await checkWorkingCopy(exec, directory, origin, cloneRoots));
  }
  return result;
}
