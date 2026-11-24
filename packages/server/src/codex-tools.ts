import { z } from "zod";
import { memoryTools, type EpochOptions } from "./engine.ts";

const path = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("path"), path: z.string() }),
  z.strictObject({ type: z.literal("glob_pattern"), pattern: z.string() }),
  z.strictObject({ type: z.literal("special"), value: z.union([
    z.strictObject({ kind: z.enum(["root", "minimal", "tmpdir", "slash_tmp"]) }),
    z.strictObject({ kind: z.literal("project_roots"), subpath: z.string().nullable() }),
  ]) }),
]);
const permissions = z.strictObject({
  network: z.strictObject({ enabled: z.boolean().nullable() }).nullish(),
  fileSystem: z.strictObject({
    read: z.array(z.string()).nullish(), write: z.array(z.string()).nullish(), globScanMaxDepth: z.number().int().optional(),
    entries: z.array(z.strictObject({ path, access: z.enum(["read", "write", "deny"]) })).optional(),
  }).nullish(),
});

export function codexTools(options: EpochOptions) {
  const tools = memoryTools(options).map(({ def, free }) => ({
    def, free, schema: z.object(def.inputSchema),
  }));
  const definitions = tools.map(({ def, schema }) => ({
    type: "function", name: def.name, description: def.description, inputSchema: z.toJSONSchema(schema),
  }));
  async function request(method: string, params: Record<string, unknown>, signal: AbortSignal) {
    const ask = (tool: string, input: Record<string, unknown>) => options.ask?.(tool, input, signal);
    switch (method) {
      case "item/tool/call": {
        try {
          const entry = tools.find(({ def }) => def.name === params.tool);
          if (!entry) throw new Error("Unknown membr tool: " + params.tool);
          const input = entry.schema.parse(params.arguments);
          if (!entry.free && !await ask(entry.def.name, input)) throw new Error("The user did not allow this tool call.");
          signal.throwIfAborted();
          const result = await entry.def.handler(input, {});
          const contentItems = result.content.map((block) => {
            if (block.type === "text") return { type: "inputText", text: block.text };
            if (block.type === "image") return { type: "inputImage", imageUrl: `data:${block.mimeType};base64,${block.data}` };
            throw new Error("Unsupported membr tool result.");
          });
          return { contentItems, success: !result.isError };
        } catch (error) {
          return { contentItems: [{ type: "inputText", text: error instanceof Error ? error.message : String(error) }], success: false };
        }
      }
      case "item/commandExecution/requestApproval": {
        const { threadId, turnId, itemId, startedAtMs, approvalId, ...details } = params;
        if (details.additionalPermissions && !permissions.safeParse(details.additionalPermissions).success) return { decision: "decline" };
        // Input sent to a live terminal is specific to that process.
        const input = details.command && details.cwd && (!details.kind || details.kind === "command") ? details : params;
        return { decision: await ask(method, input) && !signal.aborted ? "accept" : "decline" };
      }
      case "item/fileChange/requestApproval":
        // Codex identifies the edit by itemId. An allow rule must apply to that edit alone.
        return { decision: await ask(method, params) && !signal.aborted ? "accept" : "decline" };
      case "item/permissions/requestApproval": {
        const parsed = permissions.safeParse(params.permissions);
        if (!parsed.success) return { permissions: {}, scope: "turn" };
        const { threadId, turnId, itemId, startedAtMs, ...details } = params;
        const allowed = await ask(method, details) && !signal.aborted;
        const grant = allowed ? { network: parsed.data.network ?? undefined, fileSystem: parsed.data.fileSystem ?? undefined } : {};
        return { permissions: grant, scope: "turn" };
      }
      case "mcpServer/elicitation/request":
        return { action: "decline", content: null, _meta: null };
      case "currentTime/read":
        return { currentTimeAt: Math.floor(Date.now() / 1000) };
      default:
        throw new Error("Unsupported Codex request: " + method);
    }
  }
  return { definitions, request };
}
