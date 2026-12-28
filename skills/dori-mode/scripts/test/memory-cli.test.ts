import { expect, test } from "bun:test";
import { existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run } from "../src/run.ts";
import { withState } from "./fakes.ts";

test("only a matching new post with a provider receipt publishes staged notes", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json"),
      log = join(state.dir, "log");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    let uncertain = false;
    const call = (...flags: string[]) =>
      run(
        [
          "env",
          "DORI_CONFIG=" + config,
          "DORI_STATE_DIR=" + state.dir,
          "DORI_SLACK_TOKEN=xoxb-fake",
          "DORI_DISCORD_TOKEN=fake",
          "DORI_TELEGRAM_TOKEN=123:fake",
          "DORI_TEST_FETCH_LOG=" + log,
          "DORI_TEST_NO_RECEIPT=" + (uncertain ? "1" : ""),
          process.execPath,
          "--preload",
          join(import.meta.dir, "record-fetch.ts"),
          join(import.meta.dir, "../src/cli.ts"),
          ...flags,
        ],
        { timeoutMs: 20000 },
      );
    expect((await call("catalog", "memory")).out).toContain("memory stage");
    expect((await call("worklog", "find", "quote")).out).toContain('"count":0');
    for (const platform of ["slack", "discord", "telegram", "slack"]) {
      const dest = [platform, "--to", uncertain ? "C2" : "123"];
      const stage = await call(
        "memory",
        "stage",
        ...dest,
        "--text",
        "reply",
        "--changes",
        JSON.stringify([{ key: "cost", base: 0, note: "100" }]),
      );
      expect(stage.code).toBe(0);
      const draft = ["--draft", String(JSON.parse(stage.out).id)];
      const show = async () => JSON.parse((await call("memory", "show", ...dest, "--title", "cost")).out).status;
      expect(await show()).toBe("missing");
      const send = (text: string, ...args: string[]) => call("send", ...dest, ...draft, "--text", text, ...args);
      expect((await send("other")).code).not.toBe(0);
      expect((await send("reply", "--edit", "7")).code).not.toBe(0);
      const posted = await send("reply");
      if (uncertain) {
        expect(posted.code).not.toBe(0);
        expect(posted.out).not.toContain("SENT");
      } else expect(posted.out).toStartWith("SENT ");
      expect(await show()).toBe(uncertain ? "missing" : "ok");
      expect((await send("reply")).code).not.toBe(0);
      if (platform === "telegram") uncertain = true;
    }
    expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(4);
  } finally {
    state.done();
  }
});

test("a draft with unsafe text stays staged and reports the validation error before claiming", async () => {
  const state = withState();
  try {
    const config = join(state.dir, "config.json");
    const log = join(state.dir, "log");
    writeFileSync(config, JSON.stringify({ stateDir: state.dir, defaultCwd: state.dir, hooks: {} }));
    const call = (...flags: string[]) =>
      run(
        [
          "env",
          "DORI_CONFIG=" + config,
          "DORI_STATE_DIR=" + state.dir,
          "DORI_DISCORD_TOKEN=fake",
          "DORI_TEST_FETCH_LOG=" + log,
          process.execPath,
          "--preload",
          join(import.meta.dir, "record-fetch.ts"),
          join(import.meta.dir, "../src/cli.ts"),
          ...flags,
        ],
        { timeoutMs: 20000 },
      );
    const dest = ["discord", "--to", "C1"];
    const unsafe = "$(id)";
    const stage = await call(
      "memory",
      "stage",
      ...dest,
      "--text",
      unsafe,
      "--changes",
      JSON.stringify([{ key: "cost", base: 0, note: "100" }]),
    );
    expect(stage.code).toBe(0);
    const draft = String(JSON.parse(stage.out).id);
    const sent = await call("send", ...dest, "--draft", draft, "--text", unsafe);
    expect(sent.code).toBe(1);
    expect(sent.out).not.toContain("SENT");
    expect(sent.err).toContain("message text contains $(");
    expect(sent.err).not.toContain("delivery uncertain");
    const status = await call("memory", "status", ...dest, "--draft", draft);
    expect(status.code).toBe(0);
    expect(JSON.parse(status.out).state).toBe("staged");
    expect(existsSync(log) ? readFileSync(log, "utf8") : "").toBe("");
  } finally {
    state.done();
  }
});
