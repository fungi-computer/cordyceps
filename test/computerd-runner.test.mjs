/* global setTimeout, TextDecoder, WritableStream */
import { performance } from "node:perf_hooks";
import { signalProcess } from "../../../tooling/proof-runner/process-group.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";

// The vendored sources resolve their siblings the way scripts/build.mjs does.
const upstream = (path) => new URL(`../upstream/${path}`, import.meta.url).href;
const hooks = registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "@cloudflare/dofs/testing")
      return { url: upstream("dofs/src/testing.ts"), shortCircuit: true };
    if (specifier === "@cloudflare/dofs")
      return { url: upstream("dofs/src/index.ts"), shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
const { Runner } = await import("../upstream/computerd/src/exec/runner.ts");
const { Database, initializeSchema, SQLiteWorkspaceProvider } =
  await import("../upstream/dofs/src/index.ts");
const { SQLiteTestStorage } = await import("../upstream/dofs/src/testing.ts");
hooks.deregister();

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function alive(pid) {
  try {
    signalProcess(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** A long-lived grandchild that records its own pid, like a demo server. */
const server = (pidFile) =>
  `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)'`;

async function startedPid(pidFile) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const text = existsSync(pidFile) ? await readFile(pidFile, "utf8") : "";
    if (text !== "") return Number(text);
    await delay(25);
  }
  throw new Error("The command's server never started");
}

async function exited(pid) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (!alive(pid)) return true;
    await delay(25);
  }
  return false;
}

for (const [commandForm, command] of [
  ["an && chain", (pidFile) => `true && ${server(pidFile)}`],
  ["a backgrounded server", (pidFile) => `${server(pidFile)} & wait`],
]) {
  for (const stop of ["kill", "timeout"]) {
    test(`${stop} stops the whole process group of ${commandForm}`, async (t) => {
      const folder = await mkdtemp(join(tmpdir(), "computerd-runner-"));
      const pidFile = join(folder, "server.pid");
      const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
      let pid;
      t.after(async () => {
        if (pid !== undefined && alive(pid)) signalProcess(pid, "SIGKILL");
        runner.disposeAll();
        await rm(folder, { recursive: true, force: true });
      });
      const { id, events } = runner.exec(
        command(pidFile),
        stop === "timeout" ? { timeoutMs: 500 } : {},
      );
      const drained = events.pipeTo(new WritableStream());
      pid = await startedPid(pidFile);
      assert.equal(alive(pid), true);
      if (stop === "kill") runner.kill(id);
      assert.equal(
        await exited(pid),
        true,
        `the server started by ${commandForm} must stop with its shell`,
      );
      await drained;
    });
  }
}

// timeout(1) calls setpgid, so what it starts is outside the shell's group but
// still in the shell's session.
for (const [commandForm, command] of [
  ["a setpgid child", (pidFile) => `timeout 60 ${server(pidFile)}`],
  [
    "a nested setpgid server",
    (pidFile) =>
      `timeout 60 sh -c 'timeout 60 ${server(pidFile).replaceAll("'", "'\\''")}'`,
  ],
]) {
  test(`kill stops ${commandForm} and a new command starts at once`, async (t) => {
    const folder = await mkdtemp(join(tmpdir(), "computerd-runner-"));
    const pidFile = join(folder, "server.pid");
    const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
    let pid;
    t.after(async () => {
      if (pid !== undefined && alive(pid)) signalProcess(pid, "SIGKILL");
      runner.disposeAll();
      await rm(folder, { recursive: true, force: true });
    });
    const { id, events } = runner.exec(command(pidFile));
    const drained = events.pipeTo(new WritableStream());
    pid = await startedPid(pidFile);
    assert.equal(alive(pid), true);
    runner.kill(id);
    assert.equal(
      await exited(pid),
      true,
      `the server started by ${commandForm} must stop with Stop`,
    );
    await drained;
    // The Computer must be left clean: the next start runs and finishes.
    const next = runner.exec("echo started");
    let output = "";
    let code;
    const finished = (async () => {
      for await (const event of next.events) {
        if (event.name === "exit") code = event.code;
        else output += new TextDecoder().decode(event.value);
      }
    })();
    await Promise.race([
      finished,
      delay(5_000).then(() => {
        throw new Error("a new command did not finish within 5 s of Stop");
      }),
    ]);
    assert.equal(code, 0);
    assert.equal(output.trim(), "started");
  });
}

test("a setpgid server that ignores SIGTERM is killed after the grace", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "computerd-runner-"));
  const pidFile = join(folder, "server.pid");
  const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
  let pid;
  t.after(async () => {
    if (pid !== undefined && alive(pid)) signalProcess(pid, "SIGKILL");
    runner.disposeAll();
    await rm(folder, { recursive: true, force: true });
  });
  const stubborn = `${JSON.stringify(process.execPath)} -e 'process.on("SIGTERM", () => {}); require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000)'`;
  const { id, events } = runner.exec(`timeout 60 ${stubborn}`);
  const drained = events.pipeTo(new WritableStream());
  pid = await startedPid(pidFile);
  runner.kill(id);
  await delay(1_000);
  assert.equal(alive(pid), true, "SIGTERM alone does not end it");
  let gone = false;
  for (let attempt = 0; attempt < 120 && !gone; attempt += 1) {
    await delay(100);
    gone = !alive(pid);
  }
  assert.equal(gone, true, "SIGKILL ends it once the grace has passed");
  await drained;
});

test("output a background process writes after the command exited is dropped, not thrown", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "computerd-runner-"));
  const pidFile = join(folder, "chatty.pid");
  const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
  const uncaught = [];
  const onUncaught = (error) => uncaught.push(error);
  process.on("uncaughtException", onUncaught);
  let pid;
  t.after(async () => {
    process.off("uncaughtException", onUncaught);
    if (pid !== undefined && alive(pid)) signalProcess(pid, "SIGKILL");
    runner.disposeAll();
    await rm(folder, { recursive: true, force: true });
  });
  // The shell exits at once; the server keeps the output pipes and keeps writing.
  const chatty = `${JSON.stringify(process.execPath)} -e 'require("fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => console.log("tick"), 50)'`;
  const { events } = runner.exec(`${chatty} &`);
  const drained = events.pipeTo(new WritableStream());
  pid = await startedPid(pidFile);
  await drained;
  await delay(500);
  assert.deepEqual(
    uncaught.map((error) => error.message),
    [],
    "late output must not crash computerd",
  );
});

test("output a command wrote just before it exited arrives in full", async (t) => {
  const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
  t.after(() => {
    runner.disposeAll();
  });
  for (let run = 0; run < 20; run += 1) {
    const { events } = runner.exec("head -c 200000 /dev/zero; exit 0");
    let bytes = 0;
    let code;
    for await (const event of events) {
      if (event.name === "exit") code = event.code;
      else bytes += event.value.byteLength;
    }
    assert.equal(code, 0);
    assert.equal(bytes, 200_000, `run ${run} lost output written before exit`);
  }
});

test("the runner says when a command last ran", async (t) => {
  const runner = new Runner({ db: new Database(new SQLiteTestStorage()) });
  t.after(() => {
    runner.disposeAll();
  });
  assert.equal(runner.lastRanAt(), 0);
  const running = runner.exec("exec sleep 60");
  const during = performance.now();
  assert.ok(runner.lastRanAt() >= during, "it runs now");
  // The host drops a command as soon as it has its result.
  runner.dispose(running.id);
  const dropped = performance.now();
  const last = runner.lastRanAt();
  assert.ok(last >= during && last <= dropped);
  const { events } = runner.exec("true");
  await events.pipeTo(new WritableStream());
  const ended = runner.lastRanAt();
  assert.ok(ended >= dropped && ended <= performance.now());
  assert.equal(runner.lastRanAt(), ended, "it no longer runs");
});

test("commands run in a folder of the files, which have a store of their own", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "computerd-runner-"));
  const files = new Database(new SQLiteTestStorage());
  initializeSchema(files, () => Date.now());
  const inside = join(root, "inside");
  await mkdir(inside);
  new SQLiteWorkspaceProvider(files).mkdirSync(inside, { recursive: true });
  const runner = new Runner({
    db: new Database(new SQLiteTestStorage()),
    files,
    cwd: root,
  });
  t.after(async () => {
    runner.disposeAll();
    await rm(root, { recursive: true, force: true });
  });
  const run = async (cwd) => {
    let output = "";
    let code;
    for await (const event of runner.exec("pwd", { cwd }).events) {
      if (event.name === "exit") code = event.code;
      else output += new TextDecoder().decode(event.value);
    }
    return [output, code];
  };
  assert.deepEqual(await run(undefined), [`${root}\n`, 0]);
  assert.deepEqual(await run(inside), [`${inside}\n`, 0]);
  const [output, code] = await run(join(root, "missing"));
  assert.match(output, /no such path/u);
  assert.equal(code, -1);
});
