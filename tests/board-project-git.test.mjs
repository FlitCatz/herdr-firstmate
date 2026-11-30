import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readProjectGit } from "../mods/fm-board/project-git.js";

const runFile = promisify(execFile);

async function gitBytes(path) {
  const entries = await readdir(path, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  return Promise.all(entries.map((entry) => {
    const child = join(path, entry.name);
    return (entry.isDirectory() ? gitBytes(child) : readFile(child)).then((content) => [entry.name, content]);
  }));
}

// Fictional repositories with one commit on main: a bare origin, a clone that pushes to it, and an empty Firstmate home.
async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), "board-project-git-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = await realpath(tmp);
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = async (...args) => (await runFile("git", args, { cwd: root, env })).stdout.trim();
  const home = join(root, "firstmate");
  await mkdir(join(home, "config"), { recursive: true });
  await mkdir(join(home, "projects"));
  const remote = join(root, "woodland.git");
  const seed = join(root, "seed");
  await git("init", "--bare", "--initial-branch=main", remote);
  await git("clone", remote, seed);
  await writeFile(join(seed, "old name"), "original\n");
  await git("-C", seed, "add", "old name");
  await git("-C", seed, "commit", "-m", "Initial");
  await git("-C", seed, "push", "-u", "origin", "main");
  const exec = async (command, args, { timeout, cwd } = {}) => {
    try { return { code: 0, ...(await runFile(command, args, { timeout, cwd, env })) }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
  };
  const read = async (mapping, run = exec, projectRoot = undefined) => {
    await writeFile(join(home, "config", "board-project-git.json"), JSON.stringify(mapping));
    return readProjectGit(run, (path) => readFile(path, "utf8"), home, Object.keys(mapping), projectRoot);
  };
  return { root, env, git, home, remote, seed, exec, read };
}

test("Projects reads only mapped checkouts and refreshes real upstream divergence without changing branches or files", async (t) => {
  const { root, git, home, remote, seed, exec: run } = await fixture(t);
  const working = join(root, "working copy");
  const firstmateCopy = join(home, "projects", "woodland");
  const alias = join(root, "alias to firstmate copy");
  await git("clone", remote, working);
  await git("clone", remote, firstmateCopy);
  await symlink(firstmateCopy, alias);
  const nested = join(working, "nested");
  await mkdir(nested);
  const mapping = {
    woodland: { origin: remote, path: working },
    mismatch: { origin: join(root, "different.git"), path: working },
    internal: { origin: remote, path: alias },
    nested: { origin: remote, path: nested },
    unregistered: { origin: remote, path: join(root, "unregistered") },
  };
  await writeFile(join(home, "config", "board-project-git.json"), JSON.stringify(mapping));
  const calls = [];
  const exec = (command, args, options) => {
    calls.push([command, args, options?.cwd]);
    return run(command, args, options);
  };
  const projects = ["woodland", "mismatch", "internal", "nested", "unmapped"];
  const read = () => readProjectGit(exec, (path) => readFile(path, "utf8"), home, projects);
  const meadow = async () => {
    const { ahead, behind, dirty } = (await read()).get("woodland");
    return { ahead, behind, dirty };
  };

  const clean = await read();
  assert.deepEqual(clean.get("woodland"), { ahead: 0, behind: 0, dirty: 0 });
  for (const name of ["mismatch", "internal", "nested"]) {
    assert.equal(clean.get(name).ahead, null, name);
    assert.equal(clean.get(name).dirty, null, name);
  }
  assert.equal(clean.has("unmapped"), false);
  assert.equal(clean.has("unregistered"), false);
  assert.equal(calls.filter(([, args]) => args.includes("ls-remote")).length, 1);
  assert.ok(calls.every(([, args, cwd]) => !args.includes(firstmateCopy) && cwd !== join(root, "unregistered")));

  await git("-C", working, "commit", "--allow-empty", "-m", "Only in working copy");
  assert.deepEqual(await meadow(), { ahead: 1, behind: 0, dirty: 0 });

  await git("-C", seed, "commit", "--allow-empty", "-m", "Only in origin");
  await git("-C", seed, "push");
  await git("-C", working, "mv", "old name", "new name");
  await writeFile(join(working, "untracked\nname"), "draft\n");
  const storage = join(working, ".git");
  const beforeUnknown = await gitBytes(storage);
  const beforeRemote = await git("--git-dir", remote, "show-ref");
  assert.deepEqual((await read()).get("woodland"), {
    ahead: 1, behind: null, dirty: 2, remoteChanged: true, detail: "Fetch needed to determine the pull count",
  });
  assert.deepEqual(await gitBytes(storage), beforeUnknown);

  // Make the tip locally known without moving its tracking ref.
  const bundle = join(root, "woodland.bundle");
  await git("-C", seed, "bundle", "create", bundle, "main");
  await git("-C", working, "bundle", "unbundle", bundle);
  const beforeKnown = await gitBytes(storage);
  assert.deepEqual(await meadow(), { ahead: 1, behind: 1, dirty: 2 });
  assert.deepEqual(await gitBytes(storage), beforeKnown);
  assert.equal(await readFile(join(working, "new name"), "utf8"), "original\n");
  assert.equal(await readFile(join(working, "untracked\nname"), "utf8"), "draft\n");
  assert.equal(await git("--git-dir", remote, "show-ref"), beforeRemote);

  await git("-C", working, "switch", "-c", "behind", "--track", "origin/main");
  assert.deepEqual(await meadow(), { ahead: 0, behind: 1, dirty: 2 });
  await git("-C", working, "branch", "--unset-upstream");
  assert.deepEqual(await meadow(), { ahead: null, behind: null, dirty: 2 });
  await git("-C", working, "branch", "--set-upstream-to=origin/main");
  await rename(remote, join(root, "offline.git"));
  const beforeFailure = await gitBytes(storage);
  const offline = (await read()).get("woodland");
  assert.deepEqual(offline, { ahead: 0, behind: null, dirty: 2, detail: "Origin lookup failed" });
  assert.deepEqual(await gitBytes(storage), beforeFailure);
});

test("Repeated stalled lookups leave Git storage untouched and close their transport connections", async (t) => {
  const { root, env, git, remote, exec, read } = await fixture(t);
  const healthy = join(root, "healthy");
  const stalled = join(root, "stalled");
  await git("clone", remote, healthy);
  await git("clone", remote, stalled);
  await writeFile(join(stalled, "draft"), "unfinished\n");
  await git("-C", healthy, "commit", "--allow-empty", "-m", "Only in healthy checkout");

  const connections = [];
  const server = createServer((socket) => {
    const closed = once(socket, "close");
    connections.push({ socket, closed });
    socket.resume(); // Accept the HTTP request and keep the connection silent.
  });
  t.after(async () => {
    for (const { socket } of connections) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}/woodland.git`;
  await git("-C", stalled, "remote", "set-url", "origin", origin);
  const mapping = { stalled: { origin, path: stalled }, healthy: { origin: remote, path: healthy } };
  const storage = join(stalled, ".git");
  const before = await gitBytes(storage);

  const run = async (command, args, options) => {
    if (!args.includes("ls-remote") || !args.includes(stalled)) return exec(command, args, options);
    // Model Herdr killing the direct child and waiting for its output pipes to close.
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume();
    child.stderr.resume();
    const directDeadline = setTimeout(() => child.kill("SIGKILL"), options.timeout);
    let boardDeadline;
    try {
      return await Promise.race([
        once(child, "close").then(([code]) => ({ code, stdout: "" })),
        new Promise((resolve) => {
          boardDeadline = setTimeout(() => resolve({ code: 124 }), options.timeout + 100);
        }),
      ]);
    } finally {
      clearTimeout(directDeadline);
      clearTimeout(boardDeadline);
    }
  };
  for (let pass = 0; pass < 2; pass++) {
    const status = await read(mapping, run);
    assert.deepEqual(status.get("stalled"), { ahead: 0, behind: null, dirty: 1, detail: "Origin lookup failed" });
    assert.deepEqual(status.get("healthy"), { ahead: 1, behind: 0, dirty: 0 });
    assert.deepEqual(await gitBytes(storage), before);
  }
  assert.equal(connections.length, 2, "each pass reached the silent fictional origin");
  let timer;
  try {
    await Promise.race([
      Promise.all(connections.map(({ closed }) => closed)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Git transport kept the silent HTTP connection open after the Board timeout")), 1000); }),
    ]);
  } finally { clearTimeout(timer); }
  const { stdout: processes } = await runFile("/bin/ps", ["-axww", "-o", "command="], { env });
  assert.deepEqual(processes.split("\n").filter((line) => line.includes("git-remote-http") && line.endsWith(origin)), [],
    "no HTTP transport process from either fixture pass survives");
});

test("A working copy whose Git storage is inside Firstmate's projects is skipped before status or lookup", async (t) => {
  const { root, git, home, remote, exec, read } = await fixture(t);
  const storage = join(home, "projects", "woodland storage");
  const separate = join(root, "separate");
  await git("clone", `--separate-git-dir=${storage}`, remote, separate);
  const firstmateCopy = join(home, "projects", "woodland");
  const linked = join(root, "linked");
  await git("clone", remote, firstmateCopy);
  await git("-C", firstmateCopy, "worktree", "add", "--track", "-b", "linked", linked, "origin/main");
  const symlinked = join(root, "symlinked");
  await mkdir(symlinked);
  await symlink(join(firstmateCopy, ".git"), join(symlinked, ".git"));
  const missing = join(root, "missing");
  await mkdir(missing);
  await writeFile(join(missing, ".git"), `gitdir: ${join(root, "gone")}\n`);
  // A linked worktree whose Git directory is elsewhere, but whose common directory is Firstmate's.
  const common = join(root, "common");
  const commonStorage = join(root, "common storage");
  await mkdir(common);
  await rename(join(firstmateCopy, ".git", "worktrees", "linked"), commonStorage);
  await writeFile(join(commonStorage, "commondir"), `${join(firstmateCopy, ".git")}\n`);
  await writeFile(join(common, ".git"), `gitdir: ${commonStorage}\n`);
  await git("-C", firstmateCopy, "worktree", "add", "--track", "-b", "other", join(root, "other"), "origin/main");
  const gitCalls = [];
  const run = (command, args, options) => {
    if (args.includes("git")) gitCalls.push(args);
    return exec(command, args, options);
  };
  const paths = { separate, symlinked, common, other: join(root, "other"), missing };
  const mapping = Object.fromEntries(Object.entries(paths).map(([name, path]) => [name, { origin: remote, path }]));
  assert.equal(await git("-C", common, "remote", "get-url", "origin"), remote);
  const unavailable = { ahead: null, behind: null, dirty: null };
  const result = await read(mapping, run);
  for (const name of ["separate", "symlinked", "common", "other"]) {
    assert.deepEqual(result.get(name), { ...unavailable, detail: "Mapping points to a Firstmate clone" }, name);
  }
  assert.deepEqual(result.get("missing"), { ...unavailable, detail: "Git storage unavailable" });
  assert.ok(gitCalls.every((args) => !args.includes("status") && !args.includes("ls-remote")));

  const outside = join(root, "outside");
  await git("clone", remote, outside);
  const unresolved = await read({ outside: { origin: remote, path: outside } }, run, join(root, "no projects"));
  assert.deepEqual(unresolved.get("outside"), { ...unavailable, detail: "Firstmate projects folder unavailable" });
});

test("A lookup compares only the configured upstream, even if a different ref matches its suffix", async (t) => {
  const { root, git, remote, seed, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  const mapping = { woodland: { origin: remote, path: working } };
  await git("-C", seed, "push", "origin", "main:refs/heads/release");
  await git("-C", working, "update-ref", "refs/remotes/origin/release", "HEAD");
  await git("-C", working, "branch", "--set-upstream-to=origin/release");
  await git("-C", seed, "commit", "--allow-empty", "-m", "Different ref");
  await git("-C", seed, "push", "origin", "main:refs/heads/suffix/refs/heads/release");
  assert.deepEqual((await read(mapping)).get("woodland"), { ahead: 0, behind: 0, dirty: 0 });
  await git("-C", seed, "push", "origin", "--delete", "release");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 0, detail: "Origin upstream unavailable",
  });
  await git("-C", seed, "push", "origin", "--delete", "refs/heads/suffix/refs/heads/release");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 0, detail: "Origin upstream unavailable",
  });
});

test("A staged rename counts once whatever the working copy's rename settings are", async (t) => {
  const { root, git, remote, seed, read } = await fixture(t);
  const names = ["birch", "maple"];
  const lines = (name) => Array.from({ length: 60 }, (_, i) => `${name} line ${i}\n`).join("");
  for (const name of names) await writeFile(join(seed, name), lines(name));
  await git("-C", seed, "add", ".");
  await git("-C", seed, "commit", "-m", "Trees");
  await git("-C", seed, "push");
  const working = join(root, "working");
  await git("clone", remote, working);
  for (const name of names) {
    await git("-C", working, "mv", name, `${name} renamed`);
    await writeFile(join(working, `${name} renamed`), `${lines(name)}edited\n`);
  }
  await git("-C", working, "add", ".");
  for (const [key, value] of [["status.renames", "false"], ["diff.renames", "false"], ["status.renameLimit", "1"], ["diff.renameLimit", "1"]]) {
    await git("-C", working, "config", key, value);
    assert.equal((await read({ woodland: { origin: remote, path: working } })).get("woodland").dirty, 2, key);
    await git("-C", working, "config", "--unset", key);
  }
});

test("core.sshCommand reaches SSH only as accepted identity arguments", async (t) => {
  const { root, env, git, remote, exec, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  const origin = "git@code.example.invalid:woodland/it's here.git";
  const setOrigin = (url) => git("-C", working, "remote", "set-url", "origin", url);
  await setOrigin(origin);
  // Stands in for the SSH program: records its arguments, then serves the fictional origin.
  const log = join(root, "ssh.log");
  const ssh = join(root, "fake-ssh");
  await writeFile(ssh, `#!/bin/sh\nprintf '%s\\0' "$@" > '${log}'\nexec git upload-pack '${remote}'\n`, { mode: 0o755 });
  env.GIT_SSH_COMMAND = `touch ${join(root, "inherited")}; false`;
  let lookups = 0;
  const run = (command, args, options) => {
    if (args.includes("ls-remote") && !args.includes("--get-url")) {
      lookups++;
      const replaced = args.map((arg) => arg.replace("ext::/usr/bin/ssh ", `ext::${ssh} `)
        .replace("GIT_SSH_COMMAND=ssh ", `GIT_SSH_COMMAND=${ssh} `));
      assert.notDeepEqual(replaced, args, "the lookup names the SSH program");
      return exec(command, replaced, options);
    }
    return exec(command, args, options);
  };
  const check = async (url = origin) => (await read({ woodland: { origin: url, path: working } }, run)).get("woodland");
  const sshArgs = async () => (await readFile(log, "utf8")).split("\0").slice(0, -1);
  const noninteractive = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
  const counted = { ahead: 0, behind: 0, dirty: 0 };

  assert.deepEqual(await check(), counted);
  const unchanged = await sshArgs();
  assert.deepEqual(unchanged.slice(0, 4), noninteractive);
  assert.ok(!unchanged.includes("-i"));
  assert.deepEqual(unchanged.slice(-2), ["git@code.example.invalid", "git-upload-pack 'woodland/it'\\''s here.git'"]);

  const command = "git-upload-pack 'woodland/it'\\''s here.git'";
  for (const [value, identity] of [
    ["ssh -i ~/.ssh/example_work", ["-i", join(root, ".ssh/example_work")]],
    ["/usr/bin/ssh -i /fictional/one -o IdentitiesOnly=yes -i /fictional/two",
      ["-i", "/fictional/one", "-o", "IdentitiesOnly=yes", "-i", "/fictional/two"]],
  ]) {
    await rm(log);
    await git("-C", working, "config", "core.sshCommand", value);
    assert.deepEqual(await check(), counted, value);
    assert.deepEqual(await sshArgs(), [...noninteractive, ...identity, "git@code.example.invalid", command]);
  }
  const spacedHome = join(root, "home with space");
  await mkdir(spacedHome);
  await git("-C", working, "config", "core.sshCommand", "ssh -i ~/key");
  env.HOME = spacedHome;
  const url = "ssh://git@code.example.invalid:2222/~woodland/app.git";
  await setOrigin(url);
  assert.deepEqual(await check(url), counted);
  assert.deepEqual(await sshArgs(), [...noninteractive, "-i", `${spacedHome}/key`, "-p", "2222",
    "git@code.example.invalid", "git-upload-pack '~woodland/app.git'"]);
  env.HOME = root;

  const withheld = { ahead: 0, behind: null, dirty: 0 };
  for (const scheme of ["git+ssh", "ssh+git"]) {
    const alias = `${scheme}://git@code.example.invalid/woodland/app.git`;
    await rm(log);
    await setOrigin(alias);
    await git("-C", working, "config", "core.sshCommand", "ssh -i /fictional/one");
    assert.deepEqual(await check(alias), { ...withheld, detail: "Origin lookup failed" }, alias);
    await assert.rejects(readFile(log), { code: "ENOENT" });
    await git("-C", working, "config", "--unset", "core.sshCommand");
    assert.deepEqual(await check(alias), counted, `${alias} without core.sshCommand`);
    assert.ok((await sshArgs()).includes("git@code.example.invalid"));
  }
  await setOrigin(url);

  await rm(log);
  lookups = 0;
  const marker = join(root, "evaluated");
  for (const value of [
    "", "ssh", "ssh -o IdentitiesOnly=yes", "ssh -i", "ssh -i relative", "ssh -i -v", "ssh -i ~other/key", "ssh -i /a -v",
    "ssh -i /a -o ProxyCommand=x", "ssh -i /a -o IdentitiesOnly=no", "ssh -F /a -i /b", "ssh -i /a -i", "ssh -i '/a'",
    'ssh -i "/a"', "ssh -i /a\\ b", "ssh -i $HOME/key", "ssh -i /%d/key", `ssh -i $(touch${"$"}{IFS}${marker})`,
    `ssh -i /a;touch ${marker}`, `ssh -i /a\ntouch ${marker}`, `touch ${marker} -i /a`, "/opt/ssh -i /a", "env ssh -i /a",
  ]) {
    await git("-C", working, "config", "core.sshCommand", value);
    assert.deepEqual(await check(url), { ...withheld, detail: "Unsupported core.sshCommand" }, JSON.stringify(value));
  }
  await git("-C", working, "config", "core.sshCommand", "ssh -i /fictional/one");
  await git("-C", working, "config", "url.ext::/fictional/other.insteadOf", "ext::/usr/bin/ssh");
  assert.deepEqual(await check(url), { ...withheld, detail: "Origin URL rewrite unsupported" });
  assert.equal(lookups, 0);
  for (const path of [log, marker, join(root, "inherited")]) await assert.rejects(readFile(path), { code: "ENOENT" });
});

test("readProjectGit marks stagedOnly only when every dirty entry is staged, without extra Git calls", async (t) => {
  const { root, git, remote, seed, exec: run, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  const mapping = { woodland: { origin: remote, path: working } };

  // Clean working copy: no stagedOnly flag.
  let statusCalls = 0;
  const countingExec = (command, args, options) => {
    if (args.includes("status")) statusCalls++;
    return run(command, args, options);
  };
  assert.deepEqual((await read(mapping, countingExec)).get("woodland"), { ahead: 0, behind: 0, dirty: 0 });
  assert.equal(statusCalls, 1, "clean check uses a single git status call");

  // Staged-only modification, addition, deletion, and rename.
  await writeFile(join(working, "staged.txt"), "staged\n");
  await git("-C", working, "add", "staged.txt");
  await git("-C", working, "mv", "old name", "renamed name");
  statusCalls = 0;
  assert.deepEqual((await read(mapping, countingExec)).get("woodland"), {
    ahead: 0, behind: 0, dirty: 2, stagedOnly: true,
  });
  assert.equal(statusCalls, 1, "staged-only classification uses the same single git status call");

  // Preserved when remoteChanged or lookup fails or branch has no upstream.
  await git("-C", seed, "commit", "--allow-empty", "-m", "Remote ahead");
  await git("-C", seed, "push");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 2, stagedOnly: true, remoteChanged: true,
    detail: "Fetch needed to determine the pull count",
  });
  await git("-C", working, "switch", "--detach");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: null, behind: null, dirty: 2, stagedOnly: true,
    detail: "No current branch with an origin upstream",
  });
  await git("-C", working, "switch", "main");

  // Mixed (staged + unstaged modification to same file): stagedOnly is absent.
  await writeFile(join(working, "staged.txt"), "edited in worktree\n");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 2, remoteChanged: true,
    detail: "Fetch needed to determine the pull count",
  });

  // Unstaged-only modification: stagedOnly is absent.
  await git("-C", working, "reset", "--hard", "-q");
  await git("-C", working, "clean", "-fdq");
  await writeFile(join(working, "old name"), "unstaged change\n");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 1, remoteChanged: true,
    detail: "Fetch needed to determine the pull count",
  });

  // Untracked-only: stagedOnly is absent.
  await git("-C", working, "reset", "--hard", "-q");
  await writeFile(join(working, "untracked.txt"), "new\n");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 1, remoteChanged: true,
    detail: "Fetch needed to determine the pull count",
  });

  // Staged + untracked (mixed): stagedOnly is absent.
  await writeFile(join(working, "staged.txt"), "staged\n");
  await git("-C", working, "add", "staged.txt");
  assert.deepEqual((await read(mapping)).get("woodland"), {
    ahead: 0, behind: null, dirty: 2, remoteChanged: true,
    detail: "Fetch needed to determine the pull count",
  });
});
