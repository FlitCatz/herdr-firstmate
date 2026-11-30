import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { lstat, mkdir, mkdtemp, readFile, readdir, readlink, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";
import { readProjectGit } from "../mods/fm-board/project-git.js";

const runFile = promisify(execFile);

// Fictional repositories with one commit on main: a bare origin, a clone that pushes to it, and an empty Firstmate home.
async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), "board-project-git-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const root = await realpath(tmp);
  const env = {
    PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: "1", TMPDIR: join(root, "temporary"),
    GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const git = async (...args) => (await runFile("git", args, { cwd: root, env })).stdout.trim();
  await mkdir(env.TMPDIR);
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

// Every path below a folder with its mode and bytes.
async function snapshot(folder) {
  const entries = {};
  for (const name of (await readdir(folder, { recursive: true })).sort()) {
    const path = join(folder, name);
    const info = await lstat(path);
    const content = info.isFile() ? (await readFile(path)).toString("base64") : info.isSymbolicLink() ? await readlink(path) : null;
    entries[name] = [info.mode, content];
  }
  return entries;
}

// Serves a fictional repository over HTTP. A pack limit sends that many bytes of each pack and then stays silent.
async function serveHttp(t, env, repository, packLimit = Infinity) {
  const requests = [];
  const connections = [];
  const server = createServer((request, response) => {
    requests.push(request);
    const url = new URL(request.url, "http://127.0.0.1");
    const advertise = url.pathname.endsWith("/info/refs");
    response.setHeader("Content-Type", `application/x-git-upload-pack-${advertise ? "advertisement" : "result"}`);
    if (advertise) response.write("001e# service=git-upload-pack\n0000");
    const child = spawn("git", ["upload-pack", "--stateless-rpc", ...(advertise ? ["--advertise-refs"] : []), repository],
      { env: { ...env, GIT_PROTOCOL: request.headers["git-protocol"] ?? "" } });
    child.stdin.on("error", () => {});
    let sent = 0;
    child.stdout.on("data", (chunk) => {
      const part = chunk.subarray(0, Math.max(0, packLimit - sent));
      sent += part.length;
      if (part.length) response.write(part);
    });
    child.stdout.on("end", () => { if (sent < packLimit) response.end(); });
    const body = request.headers["content-encoding"] === "gzip" ? request.pipe(createGunzip()) : request;
    body.pipe(child.stdin);
  });
  server.on("connection", (socket) => connections.push({ socket, closed: once(socket, "close") }));
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { origin: `http://127.0.0.1:${server.address().port}/woodland.git`, requests, connections };
}

test("Projects reads only mapped checkouts and refreshes real upstream divergence without changing branches or files", async (t) => {
  const { root, env, git, home, remote, seed, exec: run } = await fixture(t);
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
  assert.equal(calls.filter(([, args]) => args.includes("fetch")).length, 1);
  assert.ok(calls.every(([, args, cwd]) => !args.includes(firstmateCopy) && cwd !== join(root, "unregistered")));

  await git("-C", working, "commit", "--allow-empty", "-m", "Only in working copy");
  assert.deepEqual(await meadow(), { ahead: 1, behind: 0, dirty: 0 });

  await git("-C", seed, "commit", "--allow-empty", "-m", "Only in origin");
  await git("-C", seed, "push");
  await git("-C", working, "mv", "old name", "new name");
  await writeFile(join(working, "untracked\nname"), "draft\n");
  const refs = () => git("-C", working, "for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags", "refs/remotes");
  const beforeRefs = await refs();
  const beforeIndex = await readFile(join(working, ".git", "index"));
  const beforeHead = await readFile(join(working, ".git", "HEAD"));
  const beforeRemote = await git("--git-dir", remote, "show-ref");
  // A user-configured refspec must never redirect Board fetches to local branches.
  await git("-C", working, "config", "--add", "remote.origin.fetch", "+refs/heads/main:refs/heads/untouched");
  const beforeStorage = await snapshot(join(working, ".git"));
  assert.deepEqual(await meadow(), { ahead: 1, behind: 1, dirty: 2 });
  assert.deepEqual(await snapshot(join(working, ".git")), beforeStorage, "a successful fetch");
  assert.equal(await refs(), beforeRefs);
  assert.deepEqual(await readFile(join(working, ".git", "index")), beforeIndex);
  assert.deepEqual(await readFile(join(working, ".git", "HEAD")), beforeHead);
  assert.equal(await readFile(join(working, "new name"), "utf8"), "original\n");
  assert.equal(await readFile(join(working, "untracked\nname"), "utf8"), "draft\n");
  assert.equal(await git("--git-dir", remote, "show-ref"), beforeRemote);

  await git("-C", working, "switch", "-c", "behind", "--track", "origin/main");
  assert.deepEqual(await meadow(), { ahead: 0, behind: 1, dirty: 2 });
  await git("-C", working, "branch", "--unset-upstream");
  assert.deepEqual(await meadow(), { ahead: null, behind: null, dirty: 2 });
  await git("-C", working, "branch", "--set-upstream-to=origin/main");
  await rename(remote, join(root, "offline.git"));
  const beforeFailure = await snapshot(join(working, ".git"));
  const offline = (await read()).get("woodland");
  assert.deepEqual(await snapshot(join(working, ".git")), beforeFailure, "a failed fetch");
  assert.deepEqual(await readdir(env.TMPDIR), []);
  assert.deepEqual(offline, { ahead: null, behind: null, dirty: 2, detail: "Origin fetch failed" });
});

test("Repeated fetches that time out mid-pack leave no storage, connection, or process, and later checkouts still get counts", async (t) => {
  const { root, env, git, remote, seed, exec, read } = await fixture(t);
  const healthy = join(root, "healthy");
  const stalled = join(root, "stalled");
  await git("clone", remote, healthy);
  await git("clone", remote, stalled);
  await writeFile(join(stalled, "draft"), "unfinished\n");
  await writeFile(join(seed, "large"), randomBytes(2 << 20));
  await git("-C", seed, "add", "large");
  await git("-C", seed, "commit", "-m", "Only in origin");
  await git("-C", seed, "push");
  const { origin, connections } = await serveHttp(t, env, remote, 1 << 20);
  await git("-C", stalled, "remote", "set-url", "origin", origin);
  // Keeps even a small download in a pack, so stopping it leaves a partial one.
  await git("-C", stalled, "config", "fetch.unpackLimit", "1");
  const mapping = { stalled: { origin, path: stalled }, healthy: { origin: remote, path: healthy } };
  const before = await snapshot(join(stalled, ".git"));

  const partialPack = async () => (await readdir(env.TMPDIR, { recursive: true })).some((path) => basename(path).startsWith("tmp_pack_"));
  const groups = new Set();
  const processes = async () => (await runFile("/bin/ps", ["-axww", "-o", "pgid=,command="], { env })).stdout.split("\n")
    .map((line) => line.trim().split(/\s+(.*)/s)).filter(([group]) => group);
  let partialPacks = 0;
  const run = async (command, args, options) => {
    if (!args.includes("fetch") || !args.includes(stalled)) return exec(command, args, options);
    // Model Herdr killing the direct child and waiting for its output pipes to close.
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.resume();
    child.stderr.resume();
    const directDeadline = setTimeout(() => child.kill("SIGKILL"), options.timeout);
    let boardDeadline;
    const closed = once(child, "close").then(([code]) => ({ code, stdout: "" }));
    try {
      while (child.exitCode === null && !(await partialPack())) await new Promise((resolve) => setTimeout(resolve, 50));
      if (child.exitCode === null) {
        partialPacks++;
        for (const [group, line] of await processes()) if (line.includes("git-remote-http") && line.endsWith(origin)) groups.add(group);
      }
      return await Promise.race([
        closed,
        new Promise((resolve) => {
          boardDeadline = setTimeout(() => resolve({ code: 124 }), options.timeout + 100);
        }),
      ]);
    } finally {
      clearTimeout(directDeadline);
      clearTimeout(boardDeadline);
    }
  };
  for (let pass = 1; pass <= 2; pass++) {
    const status = await read(mapping, run);
    assert.deepEqual(status.get("stalled"), { ahead: null, behind: null, dirty: 1, detail: "Origin fetch failed" });
    assert.deepEqual(status.get("healthy"), { ahead: 0, behind: 1, dirty: 0 });
    assert.equal(partialPacks, pass, "the pass was downloading a pack when it was stopped");
    assert.deepEqual(await snapshot(join(stalled, ".git")), before);
    assert.deepEqual(await readdir(env.TMPDIR), []);
  }
  let timer;
  try {
    await Promise.race([
      Promise.all(connections.map(({ closed }) => closed)),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Git transport kept the HTTP connection open after the Board timeout")), 1000); }),
    ]);
  } finally { clearTimeout(timer); }
  assert.equal(groups.size, 2, "each pass had its own process group");
  assert.deepEqual((await processes()).filter(([group, line]) => groups.has(group) || line.includes("git-remote-http") && line.endsWith(origin)), [],
    "no fetch process from either fixture pass survives");
});

test("Fetch sends what the working copy's own Git sends and keeps every write out of its storage", async (t) => {
  const { root, env, git, remote, seed, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  await git("-C", seed, "commit", "--allow-empty", "-m", "Only in origin");
  await git("-C", seed, "push");
  const { origin, requests } = await serveHttp(t, env, remote);
  await git("-C", working, "remote", "set-url", "origin", origin);
  // Settings from each place Git reads them, including one chosen by the working copy's location.
  await writeFile(join(root, "by location"), '[http]\n\textraHeader = "X-Fixture: location"\n');
  await git("config", "--global", "http.extraHeader", "X-Fixture: global");
  await git("config", "--global", `includeIf.gitdir:${working}/.path`, join(root, "by location"));
  await git("-C", working, "config", "http.extraHeader", "X-Fixture: local");
  // A bundle URI makes fetch write refs of its own.
  await git("-C", seed, "bundle", "create", join(root, "woodland.bundle"), "main");
  await git("-C", working, "config", "fetch.bundleURI", join(root, "woodland.bundle"));
  const sent = (from) => {
    const values = requests.slice(from).map(({ rawHeaders }) => rawHeaders.filter((_, i) => i % 2 && rawHeaders[i - 1] === "X-Fixture"));
    assert.ok(values.length);
    return new Set(values.map(String));
  };
  await git("-C", working, "ls-remote", "origin");
  const own = sent(0);
  assert.deepEqual(own, new Set(["global,location,local"]));
  const before = await snapshot(join(working, ".git"));
  const first = requests.length;
  assert.deepEqual((await read({ woodland: { origin, path: working } })).get("woodland"), { ahead: 0, behind: 1, dirty: 0 });
  assert.deepEqual(sent(first), own);
  assert.deepEqual(await snapshot(join(working, ".git")), before);
  assert.deepEqual(await readdir(env.TMPDIR), []);

  // A temporary folder inside the working copy is refused rather than written to.
  env.TMPDIR = join(working, "temporary");
  await mkdir(env.TMPDIR);
  assert.deepEqual((await read({ woodland: { origin, path: working } })).get("woodland"),
    { ahead: null, behind: null, dirty: 0, detail: "Origin fetch failed" });
  assert.deepEqual(await readdir(env.TMPDIR), []);
});

test("Counts work for each kind of working copy storage without changing it", async (t) => {
  const { root, env, git, remote, seed, read } = await fixture(t);
  await git("-C", seed, "commit", "--allow-empty", "-m", "Second");
  await git("-C", seed, "push");
  const linkedBase = join(root, "linked base");
  await git("clone", remote, linkedBase);
  await git("-C", linkedBase, "worktree", "add", "--track", "-b", "linked", join(root, "linked"), "origin/main");
  await git("clone", "--shared", linkedBase, join(root, "shared"));
  await git("-C", join(root, "shared"), "remote", "set-url", "origin", remote);
  await git("--git-dir", remote, "config", "uploadpack.allowFilter", "true");
  await git("clone", "--filter=blob:none", `file://${remote}`, join(root, "partial"));
  await git("clone", "--ref-format=reftable", remote, join(root, "reftable"));
  const shallow = join(root, "shallow.git");
  await git("clone", "--bare", "--depth=2", `file://${remote}`, shallow);
  await git("clone", remote, join(root, "shallow origin"));
  await git("-C", join(root, "shallow origin"), "remote", "set-url", "origin", shallow);
  const wide = join(root, "wide.git");
  await git("init", "--bare", "--object-format=sha256", "--initial-branch=main", wide);
  await git("clone", wide, join(root, "sha256"));
  await git("-C", join(root, "sha256"), "commit", "--allow-empty", "-m", "Initial");
  await git("-C", join(root, "sha256"), "push", "-u", "origin", "main");
  await git("clone", wide, join(root, "wide seed"));
  for (const [from, ...targets] of [[seed, remote, shallow], [join(root, "wide seed"), wide]]) {
    await writeFile(join(from, "pulled"), "new\n");
    await git("-C", from, "add", ".");
    await git("-C", from, "commit", "-m", "Only in origin");
    for (const target of targets) await git("-C", from, "push", target, "main");
  }
  const origins = { linked: remote, shared: remote, partial: `file://${remote}`, reftable: remote, "shallow origin": shallow, sha256: wide };
  const mapping = Object.fromEntries(Object.entries(origins).map(([name, origin]) => [name, { origin, path: join(root, name) }]));
  for (const name of Object.keys(mapping)) await git("-C", join(root, name), "commit", "--allow-empty", "-m", "Only in working copy");
  const storage = async () => [await snapshot(join(linkedBase, ".git")),
    ...await Promise.all(Object.keys(origins).filter((name) => name !== "linked").map((name) => snapshot(join(root, name, ".git"))))];
  const before = await storage();
  const result = await read(mapping);
  for (const name of Object.keys(mapping)) assert.deepEqual(result.get(name), { ahead: 1, behind: 1, dirty: 0 }, name);
  assert.deepEqual(await storage(), before);
  assert.deepEqual(await readdir(env.TMPDIR), []);
});

test("A working copy whose Git storage is inside Firstmate's projects is neither fetched nor given a Board ref", async (t) => {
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
  assert.ok(gitCalls.every((args) => !args.includes("status") && !args.includes("fetch")));
  for (const directory of [storage, join(firstmateCopy, ".git")]) {
    assert.equal(await git("--git-dir", directory, "for-each-ref", "refs/fm-board"), "");
  }

  const outside = join(root, "outside");
  await git("clone", remote, outside);
  const unresolved = await read({ outside: { origin: remote, path: outside } }, run, join(root, "no projects"));
  assert.deepEqual(unresolved.get("outside"), { ...unavailable, detail: "Firstmate projects folder unavailable" });
  assert.equal(await git("-C", outside, "for-each-ref", "refs/fm-board"), "");
});

test("Replacing upstream branch names in either direction keeps counts and adds no ref", async (t) => {
  const { root, git, remote, seed, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  const mapping = { woodland: { origin: remote, path: working } };
  let previous;
  for (const name of ["release", "release/1.0", "release"]) {
    if (previous) await git("-C", seed, "push", "origin", "--delete", previous);
    await git("-C", seed, "push", "origin", `main:refs/heads/${name}`);
    await git("-C", working, "fetch", "--prune");
    await git("-C", working, "branch", `--set-upstream-to=origin/${name}`);
    assert.deepEqual((await read(mapping)).get("woodland"), { ahead: 0, behind: 0, dirty: 0 }, name);
    previous = name;
  }
  assert.equal(await git("-C", working, "for-each-ref", "--format=%(refname)", "refs/fm-board"), "");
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
  const { root, env, git, remote, seed, exec, read } = await fixture(t);
  const working = join(root, "working");
  await git("clone", remote, working);
  await git("-C", seed, "commit", "--allow-empty", "-m", "Only in origin");
  await git("-C", seed, "push");
  const origin = "git@code.example.invalid:woodland/it's here.git";
  const setOrigin = (url) => git("-C", working, "remote", "set-url", "origin", url);
  await setOrigin(origin);
  // Stands in for the SSH program: records its arguments, then serves the fictional origin.
  const log = join(root, "ssh.log");
  const ssh = join(root, "fake-ssh");
  await writeFile(ssh, `#!/bin/sh\nprintf '%s\\0' "$@" > '${log}'\nexec git upload-pack '${remote}'\n`, { mode: 0o755 });
  env.GIT_SSH_COMMAND = `touch ${join(root, "inherited")}; false`;
  let fetches = 0;
  const run = (command, args, options) => {
    if (args.includes("fetch")) {
      fetches++;
      const replaced = args.map((arg) => arg.replace("ext::/usr/bin/ssh ", `ext::${ssh} `)
        .replace("GIT_SSH_COMMAND=ssh ", `GIT_SSH_COMMAND=${ssh} `));
      assert.notDeepEqual(replaced, args, "the fetch names the SSH program");
      return exec(command, replaced, options);
    }
    return exec(command, args, options);
  };
  const check = async (url = origin) => (await read({ woodland: { origin: url, path: working } }, run)).get("woodland");
  const sshArgs = async () => (await readFile(log, "utf8")).split("\0").slice(0, -1);
  const noninteractive = ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes"];
  const counted = { ahead: 0, behind: 1, dirty: 0 };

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

  const withheld = { ahead: null, behind: null, dirty: 0 };
  for (const scheme of ["git+ssh", "ssh+git"]) {
    const alias = `${scheme}://git@code.example.invalid/woodland/app.git`;
    await rm(log);
    await setOrigin(alias);
    await git("-C", working, "config", "core.sshCommand", "ssh -i /fictional/one");
    assert.deepEqual(await check(alias), { ...withheld, detail: "Origin fetch failed" }, alias);
    await assert.rejects(readFile(log), { code: "ENOENT" });
    await git("-C", working, "config", "--unset", "core.sshCommand");
    assert.deepEqual(await check(alias), counted, `${alias} without core.sshCommand`);
    assert.ok((await sshArgs()).includes("git@code.example.invalid"));
  }
  await setOrigin(url);

  await rm(log);
  fetches = 0;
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
  assert.equal(fetches, 0);
  for (const path of [log, marker, join(root, "inherited")]) await assert.rejects(readFile(path), { code: "ENOENT" });
});
