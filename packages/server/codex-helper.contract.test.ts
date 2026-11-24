import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codex } from "./src/codex.ts";

// Responses Lite puts tool declarations inside the input. Other models use a top-level list.
function toolNames(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([key, child]) => {
    if (key !== "tools") return toolNames(child);
    if (!Array.isArray(child)) throw new Error("Codex sent an invalid tool list.");
    return child.map(tool => String(tool?.name ?? tool?.type ?? "unknown tool"));
  });
}

test.skipIf(process.env.MEMBR_TEST_CODEX_CLI !== "1").each([
  ["default", "gpt-6.2-astra", "low"], ["fixture-helper", "fixture-helper", "low"], ["gpt-6-luna", "gpt-6-luna", "medium"],
])("Codex sends the %s helper prompt without tools", async (model, expected, effort) => {
  const requests: unknown[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(request) {
      if (request.method !== "POST" || new URL(request.url).pathname !== "/v1/responses") {
        return new Response(null, { status: 404 });
      }
      requests.push(await request.json());
      return Response.json({ error: { message: "Captured helper request." } }, { status: 400 });
    },
  });
  const home = mkdtempSync(join(tmpdir(), "membr-codex-profile-"));
  const previous = process.env.CODEX_HOME;
  try {
    process.env.CODEX_HOME = home;
    writeFileSync(join(home, "config.toml"), `model = "gpt-6.2-astra"
model_provider = "fixture"
[model_providers.fixture]
name = "Local test server"
base_url = "http://127.0.0.1:${server.port}/v1"
wire_api = "responses"
request_max_retries = 0
stream_max_retries = 0
[features]
apps = true
multi_agent = true
plugins = true
shell_tool = true
[mcp_servers.fixture]
command = "false"
`);
    await expect(effort === "medium" ? codex.compact("Fixture transcript", model, "medium") : codex.checkGoal("Fixture goal", "Fixture transcript", AbortSignal.timeout(15_000), model))
      .rejects.toThrow("Captured helper request.");
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(JSON.stringify(request)).toContain("Fixture transcript");
      expect(request).toMatchObject({ model: expected, reasoning: { effort } });
      expect(toolNames(request)).toEqual([]);
    }
  } finally {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    server.stop(true);
    rmSync(home, { recursive: true, force: true });
  }
}, 20_000);
