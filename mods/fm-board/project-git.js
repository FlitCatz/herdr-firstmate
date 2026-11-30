const GIT_TIMEOUT_MS = 3000;
const FETCH_TIMEOUT_MS = 10000;
const FETCH_CLEANUP_GRACE_MS = 2000;
const EMPTY_COUNTS = { ahead: null, behind: null, dirty: null };
const FETCHED_REF = "refs/fm-board/upstream";
const SSH_OPTIONS = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];

// Herdr's exec timeout stops only its direct child. Give each fetch command its own
// process group so Git transport helpers cannot hold its pipes open. Git's fetch can
// write refs and temporary files as well as objects, so all of it runs in a scratch Git
// directory that borrows the checkout's objects and uses its effective configuration.
const FETCH_IN_SCRATCH = `
import os
import shutil
import signal
import subprocess
import sys
import tempfile
import time

timeout_ms, path, git_dir, common_dir, head, *fetch = sys.argv[1:]
git = fetch[:fetch.index("fetch")]
deadline = time.monotonic() + int(timeout_ms) / 1000
child_changed = False
interrupted = 0
group_gone = True

def note_signal(signum, _frame):
    global child_changed, interrupted
    if signum == signal.SIGCHLD:
        child_changed = True
    else:
        interrupted = signum

for signum in (signal.SIGCHLD, signal.SIGHUP, signal.SIGINT, signal.SIGTERM):
    signal.signal(signum, note_signal)

def wait_for_group_exit(group):
    limit = time.monotonic() + 1
    while time.monotonic() < limit:
        try:
            os.killpg(group, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            pass
        time.sleep(0.01)
    return False

def run(command, env):
    global child_changed, group_gone
    child_changed = False
    timed_out = False
    with open(os.path.join(scratch, "output"), "w+b") as output:
        child = subprocess.Popen(command, env=env, stdin=subprocess.DEVNULL, stdout=output, start_new_session=True)
        group_gone = False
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
            group_gone = wait_for_group_exit(child.pid)
        if not group_gone:
            sys.exit("Git processes did not stop")
        if interrupted:
            sys.exit(128 + interrupted)
        if timed_out:
            sys.exit(124)
        output.seek(0)
        return code, os.fsdecode(output.read())

def checked(command, env):
    code, output = run(command, env)
    if code:
        sys.exit(code if code > 0 else 128 - code)
    return output

def config_entries(env):
    return checked([*git, "config", "--null", "--list"], env).split("\\0")[:-1]

parent = os.path.realpath(os.environ.get("TMPDIR") or "/tmp")
for directory in (path, git_dir, common_dir):
    if os.path.commonpath([parent, os.path.realpath(directory)]) == os.path.realpath(directory):
        sys.exit("Temporary folder is inside the working copy")

scratch = tempfile.mkdtemp(prefix="fm-board-git-", dir=parent)
try:
    private = os.path.join(scratch, "git")
    os.makedirs(os.path.join(private, "objects", "info"))
    os.makedirs(os.path.join(private, "refs", "fm-board"))
    object_format = "sha256" if len(head) == 64 else "sha1"
    for name, content in (
        ("HEAD", "ref: refs/fm-board/head\\n"),
        ("refs/fm-board/head", head + "\\n"),
        ("config", f"[core]\\nrepositoryformatversion = 1\\nbare = false\\n[extensions]\\nobjectformat = {object_format}\\n"),
        ("objects/info/alternates", os.path.join(common_dir, "objects") + "\\n"),
    ):
        with open(os.path.join(private, name), "wb") as file:
            file.write(os.fsencode(content))

    env = {**os.environ, "GIT_DIR": private}
    shared = config_entries(env)
    settings = []
    for entry in config_entries({**os.environ, "GIT_DIR": ".git"}):
        if entry in shared:
            shared.remove(entry)
        elif not entry.startswith(("include.", "includeif.")):
            settings.append(entry)
    env["GIT_CONFIG_COUNT"] = str(len(settings))
    for i, entry in enumerate(settings):
        key, separator, value = entry.partition("\\n")
        env[f"GIT_CONFIG_KEY_{i}"] = key
        env[f"GIT_CONFIG_VALUE_{i}"] = value if separator else "true"

    checked(fetch, env)
    code, counts = run([*git, "rev-list", "--left-right", "--count", f"{head}...${FETCHED_REF}", "--"], env)
    if code == 0:
        sys.stdout.write(counts)
finally:
    if group_gone:
        shutil.rmtree(scratch)
`;

// Keep Git rooted at the chosen checkout even if Herdr was started from a worktree.
const GIT_ENV = [
  "-u", "GIT_COMMON_DIR", "-u", "GIT_INDEX_FILE", "-u", "GIT_OBJECT_DIRECTORY",
  "-u", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "-u", "GIT_NAMESPACE",
  "-u", "GIT_CONFIG", "-u", "GIT_CONFIG_PARAMETERS", "-u", "GIT_QUARANTINE_PATH",
  "GIT_CONFIG_COUNT=0", "GIT_OPTIONAL_LOCKS=0", "GIT_NO_LAZY_FETCH=1",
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

function dirtyFiles(records) {
  let count = 0;
  for (let i = 0; i < records.length; i++) {
    if (!/^[12u?] /.test(records[i])) continue;
    count++;
    if (records[i].startsWith("2 ")) i++; // A rename has one additional NUL-delimited path.
  }
  return count;
}

async function checkWorkingCopy(exec, path, expectedOrigin, cloneRoots) {
  const gitArgs = [
    "git", "-C", path, "--work-tree=.",
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", "credential.interactive=false",
  ];
  const git = (args) => checkedOutput(exec, "/usr/bin/env", [
    ...GIT_ENV, ...gitArgs, "--git-dir=.git", ...args,
  ], { timeout: GIT_TIMEOUT_MS });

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

  // Repository format is always set, so an empty or failed read never looks like an unset SSH command.
  const settings = await git(["config", "--null", "--get-regexp", "^core\\.(repositoryformatversion|sshcommand)$"]);
  if (!settings) return { ...local, detail: "SSH settings unavailable" };
  const sshCommand = settings.split("\0").filter((line) => /^core\.sshcommand(?:\n|$)/.test(line)).at(-1);
  let source = "origin", fetchEnv = [];
  if (sshCommand !== undefined) {
    const identityArgs = await sshIdentityArgs(exec, sshCommand.slice("core.sshcommand\n".length));
    if (!identityArgs) return { ...local, detail: "Unsupported core.sshCommand" };
    const transport = sshTransport(expectedOrigin, identityArgs);
    // Without a transport the origin must not use SSH, which would pick another identity.
    fetchEnv = [`GIT_ALLOW_PROTOCOL=${transport ? "ext" : "file:git:http:https"}`];
    if (transport) {
      source = transport;
      // A configured URL rewrite must not replace the SSH program.
      const resolved = await git(["ls-remote", "--get-url", "--", transport]);
      if (resolved?.replace(/\r?\n$/, "") !== transport) return { ...local, detail: "Origin URL rewrite unsupported" };
    }
  }

  // Override configured refmaps, so an unusual origin refspec cannot add other refs.
  const compared = await checkedOutput(exec, "/usr/bin/env", [
    ...GIT_ENV, ...fetchEnv, "python3", "-I", "-S", "-c", FETCH_IN_SCRATCH,
    String(FETCH_TIMEOUT_MS), path, ...storage, head, ...gitArgs,
    "fetch", "--quiet", "--refmap=", "--no-tags", "--no-prune", "--no-prune-tags", "--no-recurse-submodules",
    "--no-auto-maintenance", "--no-write-commit-graph", "--no-write-fetch-head",
    "--upload-pack=git-upload-pack", "--", source, `+${upstreamRef}:${FETCHED_REF}`,
  ], { timeout: FETCH_TIMEOUT_MS + FETCH_CLEANUP_GRACE_MS });
  if (compared === null) return { ...local, detail: "Origin fetch failed" };
  const counts = compared.trim().match(/^(\d+)\s+(\d+)$/);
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
