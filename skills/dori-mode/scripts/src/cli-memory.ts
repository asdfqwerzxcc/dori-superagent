import { type Cli, type Command, die } from "./cli-context.ts";
import { guardText } from "./messenger/http.ts";
import { Memory } from "./memory-store.ts";
import { WorklogError } from "./worklog.ts";

function open(cli: Cli, platform: string) {
  if (!["slack", "discord", "telegram"].includes(platform)) die("memory needs slack, discord or telegram");
  const thread = cli.values["thread"] === undefined ? "" : cli.need("thread");
  return new Memory(cli.config.stateDir, platform, cli.need("to"), thread);
}

export const memory: Command = async (cli) => {
  const { key, positionals, need, opt } = cli;
  const platform = positionals[1] ?? die("memory needs an operation and a platform");
  if (positionals.length !== 2) die("unexpected memory arguments");
  const store = open(cli, platform);
  try {
    switch (key) {
      case "list":
        console.log(JSON.stringify(store.read("")));
        break;
      case "show": {
        const rev = Number(opt("revision") ?? 0);
        if (!Number.isSafeInteger(rev) || rev < 0) die("invalid revision");
        console.log(JSON.stringify(store.read(need("title"), rev)));
        break;
      }
      case "history":
        console.log(JSON.stringify(store.history(need("title"))));
        break;
      case "stage":
        console.log(JSON.stringify(store.stage(need("changes"), need("text"))));
        break;
      case "status":
        console.log(JSON.stringify(store.status(need("draft"))));
        break;
      case "discard":
        console.log(JSON.stringify(store.discard(need("draft"))));
        break;
      case "recover":
        console.log(JSON.stringify(store.settle(need("draft"))));
        break;
      default:
        die("memory needs list, show, history, stage, status, discard or recover");
    }
  } finally {
    store.close();
  }
};

export async function deliver(cli: Cli, post: () => Promise<string | number>) {
  if (cli.values["draft"] === undefined) {
    console.log(`SENT ${await post()}`);
    return;
  }
  const id = cli.need("draft");
  const store = open(cli, cli.key ?? "");
  try {
    const text = cli.need("text");
    guardText(text);
    store.claim(id, text);
    let receipt: string | number;
    try {
      receipt = await post();
      const valid = cli.key === "slack" ? /^\d+\.\d+$/ : /^[1-9]\d*$/;
      if (!valid.test(String(receipt))) throw new WorklogError("invalid receipt");
    } catch {
      throw new WorklogError("delivery uncertain; check the destination before taking further action");
    }
    console.log(`SENT ${receipt}`);
    try {
      store.acknowledge(id, String(receipt));
      const result = store.settle(id);
      console.error("MEMORY", id, result.state, result.reason ?? "");
    } catch {
      console.error("MEMORY", id, "check delivery status and recover locally; do not resend");
    }
  } finally {
    store.close();
  }
}
