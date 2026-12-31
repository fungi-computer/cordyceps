/* global fetch */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { Readable } from "node:stream";
import { serveConversationUser } from "../src/conversation-user.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import process from "node:process";
import test from "node:test";
import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import { fileURLToPath, URL } from "node:url";

// The real producer is the authenticated host's JSON request. No privileged
// supervisor is supplied to Local's daemon; it must refuse, never use Runner.
test(
  "a running daemon without a conversation supervisor refuses outsider work",
  { timeout: hangLimitMs },
  async () => {
    const daemon = spawn(
      process.execPath,
      [fileURLToPath(new URL("../dist/computerd.cjs", import.meta.url))],
      {
        env: { ...process.env, PORT: "0", FUSE_MOUNT: "none" },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const ended = once(daemon, "exit");
    const lines = createInterface({ input: daemon.stdout });
    let diagnostics = "";
    daemon.stderr.setEncoding("utf8").on("data", (text) => {
      diagnostics += text;
    });
    try {
      const address = await Promise.race([
        (async () => {
          for await (const line of lines) {
            const found = /computerd listening on 0[.]0[.]0[.]0:([0-9]+)/u.exec(
              line,
            );
            if (found) return "http://127.0.0.1:" + found[1];
          }
          throw new Error("Daemon never listened: " + diagnostics);
        })(),
        ended.then(() => {
          throw new Error("Daemon exited before listening: " + diagnostics);
        }),
      ]);
      const response = await fetch(address + "/guest-room", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          version: 1,
          requestId: "old-image",
          sessionId: "channel-thread",
          generation: 1,
          turn: 1,
          action: "run",
          command: "id -u",
        }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        kind: "refused",
        code: "unsupported",
      });
    } finally {
      lines.close();
      daemon.kill("SIGTERM");
      await ended;
    }
  },
);

test(
  "init's supervisor-ended frame withdraws readiness and settles waiting calls",
  { timeout: hangLimitMs },
  async () => {
    const daemon = spawn(
      process.execPath,
      [fileURLToPath(new URL("../dist/computerd.cjs", import.meta.url))],
      {
        env: { ...process.env, PORT: "0", FUSE_MOUNT: "none" },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      },
    );
    const ended = once(daemon, "exit");
    const lines = createInterface({ input: daemon.stdout });
    const controller = new globalThis.AbortController();
    let waiting;
    try {
      let address;
      for await (const line of lines) {
        const found = /computerd listening on 0[.]0[.]0[.]0:([0-9]+)/u.exec(
          line,
        );
        if (found) {
          address = "http://127.0.0.1:" + found[1];
          break;
        }
      }
      assert.ok(address);
      daemon.send({
        type: "conversation-door-ready",
        epoch: "00000000-0000-4000-8000-000000000001",
      });
      let status;
      for (let attempts = 0; attempts < 20; attempts++) {
        status = await (await fetch(address + "/guest-room")).json();
        if (status.capability) break;
      }
      assert.equal(status.capability, "conversation-user-v1");
      const received = once(daemon, "message");
      waiting = fetch(address + "/guest-room", {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({
          version: 1,
          requestId: "pending",
          sessionId: "visitor",
          generation: 1,
          turn: 1,
          action: "run",
          command: "true",
        }),
      }).then((response) => response.json());
      // Observe the actual outgoing IPC request: this call really is waiting.
      const [frame] = await received;
      assert.equal(frame.type, "conversation-door-request");
      daemon.send({ type: "conversation-door-unsupported" });
      for (let attempts = 0; attempts < 20; attempts++) {
        status = await (await fetch(address + "/guest-room")).json();
        if (status.code === "unavailable") break;
      }
      assert.deepEqual(status, { kind: "refused", code: "unavailable" });
      assert.deepEqual(await waiting, { kind: "refused", code: "unavailable" });
    } finally {
      controller.abort();
      const [settled] = await Promise.allSettled([waiting]);
      if (settled.status === "rejected")
        assert.equal(settled.reason.name, "AbortError");
      else if (settled.value !== undefined)
        assert.deepEqual(settled.value, {
          kind: "refused",
          code: "unavailable",
        });
      lines.close();
      daemon.kill("SIGTERM");
      await ended;
    }
  },
);

async function requestOutcome(request) {
  request.method = "POST";
  let status, result;
  await serveConversationUser(request, {
    writeHead(value) {
      status = value;
    },
    end(body) {
      result = JSON.parse(body);
    },
  });
  return { status, result };
}
test("request decoding failures stay denied, transport failures are unavailable", async () => {
  for (const body of [
    Buffer.from("{"),
    Buffer.from("{}"),
    Buffer.alloc(1024 * 1024 + 1),
  ])
    assert.deepEqual(await requestOutcome(Readable.from([body])), {
      status: 400,
      result: { kind: "refused", code: "denied" },
    });
  const failed = new Readable({
    read() {
      this.destroy(new Error("private transport diagnostic"));
    },
  });
  assert.deepEqual(await requestOutcome(failed), {
    status: 503,
    result: { kind: "refused", code: "unavailable" },
  });
});
