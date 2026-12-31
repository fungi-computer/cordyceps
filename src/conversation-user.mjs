import process from "node:process";
import { Buffer } from "node:buffer";
import { correlationKey } from "@fungi.computer/cairn";
import { answerWithin, NoAnswerError } from "@fungi.computer/cairn/deadline";
import {
  conversationUserCapability,
  conversationRunInputSchema,
  conversationRunResultSchema,
} from "@fungi.computer/computer-contract";
import { z } from "zod";

// Only the container entry supplies this private, inherited Node IPC channel.
// A shell spawned by Runner inherits neither it nor its authority. There is
// deliberately no socket, owner exec, Files or sudo fallback.
const readySchema = z.strictObject({
  type: z.literal("conversation-door-ready"),
  epoch: z.string().uuid(),
});
const resultSchema = z.strictObject({
  type: z.literal("conversation-door-result"),
  id: z.string().uuid(),
  result: conversationRunResultSchema,
});
const unsupportedSchema = z.strictObject({
  type: z.literal("conversation-door-unsupported"),
});
const pending = new Map();
let epoch;
let refusal = "unsupported";
function withdrawSupervisor() {
  epoch = undefined;
  refusal = "unavailable";
  for (const resolve of pending.values())
    resolve({ kind: "refused", code: "unavailable" });
  pending.clear();
}
if (process.send !== undefined) {
  process.on("message", (message) => {
    if (unsupportedSchema.safeParse(message).success) {
      withdrawSupervisor();
      return;
    }
    const ready = readySchema.safeParse(message);
    if (ready.success) {
      epoch = ready.data.epoch;
      refusal = "unavailable";
      return;
    }
    const result = resultSchema.safeParse(message);
    if (result.success) pending.get(result.data.id)?.(result.data.result);
  });
  process.on("disconnect", withdrawSupervisor);
}

/** A capability supplied by this running guest's root supervisor, not Hub. */
function conversationUserStatus() {
  return epoch === undefined
    ? { kind: "refused", code: refusal }
    : { capability: conversationUserCapability, epoch };
}

async function askSupervisor(payload) {
  if (epoch === undefined || !process.connected || process.send === undefined)
    return { kind: "refused", code: refusal };
  if (pending.size >= 32) return { kind: "refused", code: "limit" };
  const id = correlationKey();
  const reply = Promise.withResolvers();
  pending.set(id, reply.resolve);
  try {
    return await answerWithin(
      { service: "Guest room supervisor", ms: 65_000 },
      () => {
        process.send(
          { type: "conversation-door-request", id, payload },
          (error) => {
            if (error) reply.resolve({ kind: "refused", code: "unavailable" });
          },
        );
        return reply.promise;
      },
    );
  } catch (cause) {
    // Only the maintained deadline owns this expected refusal. Other failures
    // reach the HTTP owner's typed unavailable outcome, never a replay.
    if (cause instanceof NoAnswerError)
      return { kind: "refused", code: "unavailable" };
    throw cause;
  } finally {
    pending.delete(id);
  }
}

/** Node's maintained HTTP stream/JSON decoder at this representation boundary. */
export async function serveConversationUser(request, response) {
  let result;
  let status = 200;
  try {
    if (request.method === "GET") result = conversationUserStatus();
    else if (request.method === "POST") {
      let size = 0;
      const chunks = [];
      for await (const chunk of request) {
        size += chunk.length;
        if (size > 1024 * 1024)
          throw new RangeError("Guest room request is too large");
        chunks.push(chunk);
      }
      const payload = Buffer.concat(chunks).toString("utf8");
      conversationRunInputSchema.parse(JSON.parse(payload));
      result = await askSupervisor(payload);
    } else {
      status = 405;
      result = { kind: "refused", code: "denied" };
    }
  } catch (cause) {
    if (
      cause instanceof SyntaxError ||
      cause instanceof RangeError ||
      cause instanceof z.ZodError
    )
      return respond(response, 400, { kind: "refused", code: "denied" });
    return respond(response, 503, { kind: "refused", code: "unavailable" });
  }
  return respond(response, status, result);
}
function respond(response, status, result) {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(result));
}
