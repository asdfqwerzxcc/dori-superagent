import { expect, test } from "bun:test";
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import type { Exec } from "../src/runtime/exec.ts";
import { World } from "./fake.ts";

test("a complete lab pass cannot unlock a release zip with the same version, commit and platform", async () => {
  const d = new World().deps();
  const originalLane = process.env["DORI_LANE"];
  const lab = "a".repeat(64);
  const release = "b".repeat(64);
  const evidence = join(d.store.root, "qa.md");
  const remote: string[][] = [];
  const exec: Exec = async (cmd, argv) => {
    if (cmd !== "hc") return d.exec(cmd, argv);
    remote.push([...argv]);
    return { code: 0, stdout: argv.includes("shasum") ? `${release}  build.zip.part\n` : "", stderr: "" };
  };
  try {
    process.env["DORI_LANE"] = "qa-lab";
    writeFileSync(evidence, "lab zip installed and passed all checks\n");
    const build = ["0.2.16", "--commit", "abcdef0", "--platform", "linux"];
    const pass = [
      "build",
      "pass",
      ...build,
      "--machine",
      "qa",
      "--passed",
      "install,service,new-dori,first-answer",
      "--service-path",
      "/service",
      "--evidence",
      evidence,
    ];
    expect(await main([...pass, "--sha256", lab.toUpperCase()], d)).toBe(0);
    await expect(
      main(
        [
          "build",
          "handoff",
          ...build,
          "--url",
          "https://example.invalid/release.zip",
          "--to",
          "owner",
          "--sha256",
          release,
        ],
        { ...d, exec },
      ),
    ).rejects.toThrow(`no complete real-machine pass for sha256 ${release}`);
    expect(remote).toEqual([]);
    const records = join(d.store.root, "builds", "0.2.16");
    const file = readdirSync(records)[0];
    if (!file) throw new Error("pass record missing");
    expect(JSON.parse(readFileSync(join(records, file), "utf8")).sha256).toBe(lab);
  } finally {
    if (originalLane === undefined) delete process.env["DORI_LANE"];
    else process.env["DORI_LANE"] = originalLane;
    rmSync(d.store.root, { recursive: true, force: true });
  }
});

test.each([undefined, "", "not-a-sha256"])("recording a pass requires a valid tested-file sha256 (%s)", async (sha) => {
  const d = new World().deps();
  const originalLane = process.env["DORI_LANE"];
  const evidence = join(d.store.root, "qa.md");
  try {
    process.env["DORI_LANE"] = "qa-lab";
    writeFileSync(evidence, "QA evidence\n");
    const args = [
      "build",
      "pass",
      "0.2.16",
      "--commit",
      "abcdef0",
      "--platform",
      "linux",
      "--machine",
      "qa",
      "--passed",
      "install",
      "--evidence",
      evidence,
    ];
    await expect(main(sha === undefined ? args : [...args, "--sha256", sha], d)).rejects.toThrow("--sha256");
    expect(existsSync(join(d.store.root, "builds"))).toBe(false);
  } finally {
    if (originalLane === undefined) delete process.env["DORI_LANE"];
    else process.env["DORI_LANE"] = originalLane;
    rmSync(d.store.root, { recursive: true, force: true });
  }
});
