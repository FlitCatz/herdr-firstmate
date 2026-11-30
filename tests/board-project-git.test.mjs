import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { readProjectGit } from "../mods/fm-board/project-git.js";

const runFile = promisify(execFile);

test("Projects reads only mapped checkouts and refreshes real upstream divergence without changing branches or files", async (t) => {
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
  const working = join(root, "working copy");
  const firstmateCopy = join(home, "projects", "woodland");
  const alias = join(root, "alias to firstmate copy");
  await git("init", "--bare", "--initial-branch=main", remote);
  await git("clone", remote, seed);
  await writeFile(join(seed, "old name"), "original\n");
  await git("-C", seed, "add", "old name");
  await git("-C", seed, "commit", "-m", "Initial");
  await git("-C", seed, "push", "-u", "origin", "main");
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
  const exec = async (command, args, { timeout, cwd } = {}) => {
    calls.push([command, args, cwd]);
    try { return { code: 0, ...(await runFile(command, args, { timeout, cwd, env })) }; }
    catch (error) { return { code: error.code, stdout: error.stdout, stderr: error.stderr }; }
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
  assert.deepEqual(await meadow(), { ahead: 1, behind: 1, dirty: 2 });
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
  const offline = (await read()).get("woodland");
  assert.deepEqual(offline, { ahead: null, behind: null, dirty: 2, detail: "Origin fetch failed" });
});
