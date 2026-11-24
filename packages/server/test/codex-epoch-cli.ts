#!/usr/bin/env bun
import { createInterface } from "node:readline";

const threadId = "test-thread";
let reviewer: string | undefined;
let turn = 0;
let steer = 0;
const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
const note = (method: string, payload: object) => send({ method, params: { threadId, turnId: String(turn), ...payload } });

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  const reply = (result: unknown) => send({ id, result });
  switch (method) {
    case "initialize": reply({}); break;
    case "thread/start": reviewer = params.approvalsReviewer; reply({ thread: { id: threadId }, model: process.env.MEMBR_FIXTURE_MODEL ?? "test" }); break;
    case "model/list":
      reply({ data: [{ model: "test", isDefault: true, supportedReasoningEfforts: [{ reasoningEffort: "low" }], defaultReasoningEffort: "low" }] });
      break;
    case "skills/list": reply({ data: [{ skills: [{ name: "sample", path: "/sample", description: "A skill.", enabled: true }] }] }); break;
    case "turn/start":
      turn++;
      reply({ turn: { id: String(turn) } });
      note("item/agentMessage/delta", { delta: JSON.stringify({ ...params, reviewer }) });
      if (turn > 1) {
        note("rawResponseItem/completed", { item: { type: "message" } });
        note("rawResponseItem/completed", { item: { type: "custom_tool_call", name: "exec", call_id: "code", input: "text(42)" } });
        note("rawResponseItem/completed", { item: { type: "custom_tool_call_output", call_id: "code", output: "42" } });
        note("item/completed", { item: { type: "agentMessage", id: "answer", text: "done" } });
        note("turn/completed", { turn: { id: String(turn), status: "completed" } });
      }
      break;
    case "turn/steer":
      steer++;
      reply({ turnId: String(turn) });
      if (steer === 1) note("item/completed", { item: { type: "userMessage", id: "input", clientId: params.clientUserMessageId } });
      note("item/agentMessage/delta", { delta: JSON.stringify(params) });
      break;
    case "turn/interrupt":
      // Completion can arrive before the interrupt RPC reply.
      note("turn/completed", { turn: { id: String(turn), status: "interrupted" } });
      reply({});
      break;
  }
}
