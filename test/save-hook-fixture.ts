import { chmodSync, existsSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const PROBE = "export const probe = (x:number):number=>{return x*2}\n";

export const TABS_FORMATTED = "export const probe = (x: number): number => {\n\treturn x * 2;\n};\n";

export function locatePlugin(): string | undefined {
  const candidates: string[] = [];
  const fromEnv = process.env["OMO_BIN"];
  if (fromEnv !== undefined && fromEnv !== "") {
    candidates.push(join(dirname(fromEnv), "..", "plugin", "extensions", "omo.js"));
  }
  const omo = Bun.which("omo");
  if (omo !== null) {
    try {
      const dir = dirname(realpathSync(omo));
      candidates.push(join(dir, "..", "plugin", "extensions", "omo.js"));
      candidates.push(join(dir, "..", "omo-ai", "plugin", "extensions", "omo.js"));
    } catch {
      return undefined;
    }
  }
  return candidates.find((path) => existsSync(path));
}

export const HOOK_RUNNER = `
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [pluginPath, repo, file] = process.argv.slice(2);
const plugin = await import(pathToFileURL(pluginPath).href);
const lsp = plugin.omoSenpiComponents.find((component) => component?.name === "lsp");
if (!lsp) throw new Error("omo-senpi lsp component not found");
const handlers = new Map();
const getFlag = (name) => !name.endsWith("post-edit-diagnostics-enabled");
const logger = { info() {}, warn() {}, error() {}, debug() {} };
const api = {
  cwd: repo,
  registerFlag() {},
  getFlag,
  registerTool() {},
  on(event, handler) { if (event === "tool_result") handlers.set("tool_result", handler); },
  registerCommand() {},
  sendMessage() {},
  sendUserMessage() {},
  sessionContext: {},
  logger,
};
lsp.register(api, { logger, config: { getFlag } });
const handler = handlers.get("tool_result");
if (!handler) throw new Error("no tool_result handler");
const event = {
  toolCallId: "call-1",
  toolName: "write",
  input: { path: file, content: readFileSync(repo + "/" + file, "utf8") },
  content: [{ type: "text", text: "Successfully wrote to " + file }],
  isError: false,
};
const result = await handler(event, { cwd: repo });
process.stdout.write(JSON.stringify(result ?? null));
process.exit(0);
`;

const TS_LSP_SERVER = `
import { appendFileSync } from "node:fs";
const docs = new Map();
let buffer = Buffer.alloc(0);
const send = (msg) => {
  const body = Buffer.from(JSON.stringify(msg));
  process.stdout.write(\`Content-Length: \${body.length}\\r\\n\\r\\n\`);
  process.stdout.write(body);
};
const handle = (msg) => {
  if (msg.method === "initialize")
    return send({ jsonrpc: "2.0", id: msg.id, result: { capabilities: { textDocumentSync: 1, documentFormattingProvider: true } } });
  if (msg.method === "textDocument/didOpen") { docs.set(msg.params.textDocument.uri, msg.params.textDocument.text); return; }
  if (msg.method === "textDocument/didChange") {
    const uri = msg.params.textDocument.uri;
    if (msg.params.contentChanges?.length) docs.set(uri, msg.params.contentChanges.at(-1).text ?? "");
    return;
  }
  if (msg.method === "textDocument/formatting") {
    const original = docs.get(msg.params.textDocument.uri) ?? "";
    const options = msg.params.options ?? {};
    if (process.env["LSP_TEST_LOG"]) appendFileSync(process.env["LSP_TEST_LOG"], JSON.stringify(options) + "\\n");
    const indent = options.insertSpaces === false ? "\\t" : " ".repeat(Number(options.tabSize ?? 2));
    const text = "export const probe = (x: number): number => {\\n" + indent + "return x * 2;\\n};\\n";
    const lines = original.split("\\n");
    const end = { line: lines.length - 1, character: lines.at(-1)?.length ?? 0 };
    return send({ jsonrpc: "2.0", id: msg.id, result: [{ range: { start: { line: 0, character: 0 }, end }, newText: text }] });
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: null });
};
process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf("\\r\\n\\r\\n");
    if (headerEnd < 0) return;
    const match = /Content-Length: (\\d+)/i.exec(buffer.subarray(0, headerEnd).toString("ascii"));
    if (!match) { buffer = buffer.subarray(headerEnd + 4); continue; }
    const start = headerEnd + 4;
    const length = Number(match[1]);
    if (buffer.length < start + length) return;
    const message = JSON.parse(buffer.subarray(start, start + length).toString("utf8"));
    buffer = buffer.subarray(start + length);
    try { handle(message); } catch (e) { if (process.env["LSP_TEST_LOG"]) appendFileSync(process.env["LSP_TEST_LOG"], "ERR " + String(e) + "\\n"); }
  }
});
`;

export const setupLspFixture = (home: string): string => {
  const dir = join(home, "lsp-home");
  const bin = join(home, "lsp-bin");
  mkdirSync(dir, { recursive: true });
  mkdirSync(bin, { recursive: true });
  const server = join(dir, "server.mjs");
  writeFileSync(server, TS_LSP_SERVER);
  if (process.platform === "win32") {
    writeFileSync(join(bin, "typescript-language-server.cmd"), `@echo off\r\n"${process.execPath}" "${server}" %*\r\n`);
  } else {
    const shim = join(bin, "typescript-language-server");
    writeFileSync(shim, `#!/bin/sh\nexec "${process.execPath}" "${server}" "$@"\n`);
    chmodSync(shim, 0o755);
  }
  return bin;
};
