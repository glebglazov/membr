// Drives the real `membr URL` in a tmux pane against the real hub over a fake Engine, and asserts on the screen text.
// MEMBR_BIN=dist/membr runs the compiled binary instead of the sources.
import path from "node:path";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { END, FakeEngine } from "../../server/test/engine.ts";
import { startHub } from "./hub.ts";

const root = path.join(import.meta.dir, "../../..");
const socket = `membr-term-e2e-${process.pid}`;
const tmux = (...args: string[]) => Bun.spawnSync(["tmux", "-L", socket, ...args]).stdout.toString();
const screen = () => tmux("capture-pane", "-p", "-t", "e2e").replace(/\s+$/g, "");
// One key press per write, as a typist produces; a chunk like "text\r" would be read as a paste.
const keys = (...args: string[]) => { for (const arg of args) { tmux("send-keys", "-t", "e2e", arg); Bun.sleepSync(30); } };

async function waitFor(what: string, check: (text: string) => boolean): Promise<string> {
  for (let i = 0; i < 400; i++) {
    const text = screen();
    if (check(text)) return text;
    await Bun.sleep(25);
  }
  console.log(screen());
  throw new Error(`Timed out waiting for ${what}`);
}
const show = (title: string, text: string) => console.log(`\n=== ${title} ===\n${text}`);

// Wider than the 100-column pane, so the screen wraps it, with a second paragraph.
const WRAPPED = "This paragraph is wider than the pane, so the terminal client wraps it at a space, and a copy must give back one line.\nSecond paragraph.";
// A pbcopy that writes to a file, so the test leaves the real clipboard alone and sees what the client sent.
const fakeBin = mkdtempSync(path.join(tmpdir(), "membr-e2e-bin-"));
writeFileSync(path.join(fakeBin, "pbcopy"), `#!/bin/sh\ncat > "${fakeBin}/copied.txt"\n`, { mode: 0o755 });
const engine = new FakeEngine((epoch, message) => {
  if (message.text.startsWith("/review")) {
    epoch.emit(
      { kind: "tool", id: "t1", name: "Read", input: { file_path: "src/app.ts" } },
      { kind: "echo", id: "t1", text: "file contents ".repeat(50), error: false },
      { kind: "text", text: "Reviewed src/app.ts. No problems found." },
      { ...END, reply: "Reviewed src/app.ts. No problems found.", usage: { input: 100, cacheRead: 900, cacheWrite: 0, output: 50 }, context: { used: 42_000, window: 1_000_000 } },
    );
  } else if (message.text === "long") {
    const text = Array.from({ length: 60 }, (_, n) => `long line ${n}`).join("\n");
    epoch.emit({ kind: "text", text }, { ...END, reply: text });
  } else if (message.text === "wrap") epoch.emit({ kind: "text", text: WRAPPED }, { ...END, reply: WRAPPED });
  else epoch.emit({ kind: "delta", text: "Thinking about it" });
});
engine.compactUsage = { input: 10, cacheRead: 90, cacheWrite: 0, output: 5 };
engine.skills = [
  { name: "review", description: "Review a change", argumentHint: "<path>" },
  { name: "review", description: "Another copy of the review skill", argumentHint: "<path>" },
];
const server = await startHub(engine);

const command = process.env.MEMBR_BIN ? [path.resolve(process.env.MEMBR_BIN)] : ["bun", path.join(root, "packages/server/src/main.ts")];
tmux("-f", "/dev/null", "new-session", "-d", "-s", "e2e", "-x", "100", "-y", "30", "-c", root, ["env", `PATH=${fakeBin}:$PATH`, "EDITOR='vim -u NONE -N'", ...command, server.url].join(" "),
  // As in a tmux that sends Shift+Enter and other modified keys only to an app that asks for them.
  ";", "set", "-s", "extended-keys", "on", ";", "set", "-s", "extended-keys-format", "csi-u");
try {
  show("connected", await waitFor("Ready", (t) => t.includes("Ready")));

  keys("/");
  show("typing /", await waitFor("the command menu", (t) => t.includes("/goal <message>") && t.includes("Set a goal")));
  keys("rev");
  const menu = await waitFor("the skill alone", (t) => t.includes("/review <path>") && t.includes("Review a change") && !t.includes("/goal"));
  show("typing /rev", menu);
  if (menu.includes("Another copy")) throw new Error("The menu listed the same skill twice");
  keys("Tab");
  await waitFor("the completed name", (t) => t.includes("> /review") && !t.includes("Review a change"));
  keys("src/app.ts", "Enter");
  const turn = await waitFor("the skill turn", (t) => t.includes("Reviewed src/app.ts. No problems found.") && t.includes("epoch 42k / 220k (19%)"));
  show("after /review src/app.ts", turn);
  if (engine.epochs[0].messages[0].text !== "/review src/app.ts") throw new Error("The skill did not reach the agent as a say act");
  if (!turn.includes("> Made 1 tool call: Read")) throw new Error("The tool call is not collapsed into a brief");

  keys("please run /rev");
  show("typing mid-prompt", await waitFor("the skill alone", (t) => t.includes("/review <path>") && !t.includes("/goal")));
  keys("Tab");
  await waitFor("the name in place", (t) => t.includes("> please run /review") && !t.includes("Review a change"));
  keys("C-u");
  await waitFor("the composer to clear", (t) => !t.includes("please run"));
  keys("first line");
  keys("S-Enter");
  keys("second line");
  show("multi-line composer", await waitFor("two lines", (t) => t.includes("> first line") && t.includes("second line")));
  keys("Enter");
  show("busy turn", await waitFor("the busy turn", (t) => t.includes("Thinking about it") && t.includes("Working")));
  keys("Escape");
  for (let i = 0; i < 100 && engine.epochs[0].interrupts === 0; i++) await Bun.sleep(25);
  if (engine.epochs[0].interrupts !== 1) throw new Error("Escape did not stop the turn");
  if (engine.epochs[0].messages[1].text !== "first line\nsecond line") throw new Error(`Wrong multi-line message: ${engine.epochs[0].messages[1].text}`);

  const decision = engine.epochs[0].options.ask!("Bash", { command: "rm -rf build" }, new AbortController().signal);
  show("approval", await waitFor("the approval", (t) => t.includes("Allow Bash?") && t.includes("[d] deny")));
  keys("d");
  if (await decision !== false) throw new Error("Deny did not reach the engine");
  await waitFor("the approval to close", (t) => !t.includes("Allow Bash?"));

  keys("long", "Enter");
  await waitFor("the long reply", (t) => t.includes("long line 59") && t.includes("Ready"));
  const pane = tmux("display", "-p", "-t", "e2e", "#{alternate_on} #{history_size}").trim();
  if (pane !== "1 0") throw new Error(`The chat must draw in the alternate screen and leave the scrollback empty, not "${pane}"`);
  // A wheel-up report as the terminal sends it, then a key: the transcript scrolls and nothing of the report is typed.
  tmux("send-keys", "-t", "e2e", "-H", ..."\x1b[<64;10;10M".split("").map((c) => c.charCodeAt(0).toString(16)));
  show("wheel up", await waitFor("the scroll", (t) => t.includes("Jump to bottom") && !t.includes("long line 59")));
  keys("C-x", "g");
  await waitFor("Ctrl+X g to go to the bottom", (t) => t.includes("long line 59") && !t.includes("Jump to bottom") && !/^> g/m.test(t));
  keys("Up");
  const recalled = await waitFor("the recalled message", (t) => /^> long$/m.test(t));
  if (recalled.includes("[<")) throw new Error("The mouse report reached the composer");
  keys("C-e", "Space", "word", "M-b");
  keys("x");
  show("recall and Option+b", await waitFor("x before the last word", (t) => /^> long xword$/m.test(t)));
  // The screen capture drops trailing spaces: after Ctrl+Backspace the composer holds "long xword more ".
  keys("C-e", " more words", "C-BSpace");
  await waitFor("Ctrl+Backspace to erase a word", (t) => /^> long xword more$/m.test(t));
  keys("M-BSpace");
  show("Ctrl and Option with Backspace", await waitFor("Option+Backspace to erase a word", (t) => /^> long xword$/m.test(t)));

  // A drag across a wrapped reply, as the terminal reports it: the rows are marked while the button is held, and the release copies the text as the agent sent it.
  keys("C-u", "wrap", "Enter");
  const wrapped = await waitFor("the wrapped reply", (t) => t.includes("Second paragraph.") && t.includes("Ready"));
  const lines = wrapped.split("\n"), top = lines.findIndex((line) => line.includes("This paragraph is")) + 1, bottom = lines.findIndex((line) => line.includes("Second paragraph.")) + 1;
  if (bottom - top !== 2) throw new Error(`The reply must wrap over two rows, not ${bottom - top}`);
  const report = (text: string) => tmux("send-keys", "-t", "e2e", "-H", ...text.split("").map((c) => c.charCodeAt(0).toString(16)));
  report(`\x1b[<0;3;${top}M`);
  report(`\x1b[<32;20;${top + 1}M`);
  report(`\x1b[<32;${2 + "Second paragraph.".length};${bottom}M`);
  // The composer's cursor is inverse too, so only the rows of the reply count. tmux carries the inverse on to the next rows without writing it again.
  const marked = () => tmux("capture-pane", "-p", "-e", "-t", "e2e").split("\n").slice(top - 1, bottom).join("\n").includes("\x1b[7mThis paragraph");
  for (let i = 0; i < 100 && !marked(); i++) await Bun.sleep(25);
  if (!marked()) throw new Error("The drag did not mark the reply");
  report(`\x1b[<0;${2 + "Second paragraph.".length};${bottom}m`);
  show("drag to copy", await waitFor("the copy in the status line", (t) => t.includes(`Copied ${WRAPPED.length} characters | default | Ready`)));
  const buffer = tmux("show-buffer");
  if (buffer !== WRAPPED) throw new Error(`tmux got the wrong text: ${JSON.stringify(buffer)}`);
  for (let i = 0; i < 100 && readFileSync(path.join(fakeBin, "copied.txt"), { flag: "a+" }).toString() !== buffer; i++) await Bun.sleep(25);
  if (readFileSync(path.join(fakeBin, "copied.txt"), "utf8") !== buffer) throw new Error("pbcopy got other text than tmux");

  // Ctrl+G opens the editor on the composer text; the text saved in vim comes back to the composer.
  keys("C-e", "C-u", "edit me", "C-g");
  await waitFor("vim", (t) => t.includes("message.txt") || t.includes("~"));
  keys("A", " in vim", "Escape", ":wq", "Enter");
  show("after the editor", await waitFor("the edited text", (t) => /^> edit me in vim$/m.test(t) && t.includes("Ready")));

  keys("C-c");
  for (let i = 0; i < 100 && tmux("list-panes", "-a").trim() !== ""; i++) await Bun.sleep(50);
  if (tmux("list-sessions").includes("e2e")) throw new Error("Ctrl-C did not quit membr");
  console.log("\nterm e2e passed");
} finally {
  tmux("kill-server");
  rmSync(fakeBin, { recursive: true, force: true });
  await server.close();
  server.remove();
}
process.exit(0);
