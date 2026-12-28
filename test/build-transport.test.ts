import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../src/cli.ts";
import { spawnExec, type Exec } from "../src/runtime/exec.ts";
import { World } from "./fake.ts";

/**
 * `dori build handoff` hashes the downloaded file on the target with `shasum -a 256`, so the stand-in target needs that
 * tool. CI and mac/linux hosts have it; a Windows host has `certutil` instead, and hashing through it keeps the same
 * sha256 assertion on the same bytes. A host with neither cannot verify the download, so the test skips and says why.
 */
const shasum = Bun.which("shasum");
const certutil = shasum === null && process.platform === "win32" ? Bun.which("certutil") : null;
const hasher = shasum !== null ? "shasum" : certutil !== null ? "certutil" : undefined;
if (hasher === "certutil")
  console.log(
    "build-transport: shasum is not on PATH here; hashing the download with certutil (same sha256 assertion)",
  );
if (hasher === undefined)
  console.log(
    "build-transport: neither shasum nor certutil is on this host, so the downloaded file cannot be hashed; skipping (CI has shasum)",
  );

test.skipIf(hasher === undefined)(
  "curl receives metacharacters intact through private stdin, downloads the build, and runs nothing extra" +
    (hasher === undefined ? " [skipped: no shasum or certutil on this host to hash the download]" : ""),
  async () => {
    const w = new World();
    const d = w.deps();
    const root = mkdtempSync(join(tmpdir(), "dori-build-transport-"));
    const key = join(root, "key.pem");
    const cert = join(root, "cert.pem");
    const marker = join(root, "injected");
    const originalLane = process.env["DORI_LANE"];
    const payload = "verified build bytes\n";
    const sha = createHash("sha256").update(payload).digest("hex");
    const requests: string[] = [];
    const calls: string[][] = [];
    let server: ReturnType<typeof Bun.serve> | undefined;
    try {
      const generated = await spawnExec("openssl", [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-keyout",
        key,
        "-out",
        cert,
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
      ]);
      expect(generated.code).toBe(0);
      server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        tls: { key: readFileSync(key), cert: readFileSync(cert) },
        fetch(req) {
          requests.push(req.url);
          return new Response(payload);
        },
      });
      const url = `https://127.0.0.1:${server.port}/build.zip?sig=x&shell=;$(touch\${IFS}${marker})&quote="&slash=\\`;
      mkdirSync(join(root, "Downloads"));
      const evidence = join(root, "qa.md");
      writeFileSync(evidence, "real-machine pass evidence\n");
      process.env["DORI_LANE"] = "qa-transport";
      await main(
        [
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
          "install,service,new-dori,first-answer",
          "--service-path",
          "/service",
          "--evidence",
          evidence,
          "--sha256",
          sha,
        ],
        d,
      );
      const exec: Exec = async (cmd, argv, options) => {
        if (cmd !== "hc") return spawnExec(cmd, argv, options);
        calls.push([...argv]);
        const at = argv.indexOf("--");
        const program = argv[at + 1];
        if (!program) throw new Error("missing remote program");
        const args = argv.slice(at + 2).map((v) => (v.startsWith("Downloads/") ? join(root, v) : v));
        // The real curl and process runner exercise config parsing; only TLS trust and remote location are local.
        if (program === "shasum" && certutil !== null) {
          const file = args.at(-1)!;
          const out = await spawnExec(certutil, ["-hashfile", file, "SHA256"], options);
          const hex = out.stdout
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => /^[0-9a-f]{64}$/i.test(line));
          return {
            code: out.code === 0 && hex !== undefined ? 0 : 1,
            stdout: `${hex?.toLowerCase() ?? ""}  ${file}\n`,
            stderr: out.stderr,
          };
        }
        return spawnExec(program, program === "curl" ? ["-q", "--insecure", "--noproxy", "*", ...args] : args, options);
      };
      expect(
        await main(
          [
            "build",
            "handoff",
            "0.2.16",
            "--commit",
            "abcdef0",
            "--platform",
            "linux",
            "--url",
            url,
            "--to",
            "qa",
            "--sha256",
            sha,
          ],
          { ...d, exec },
        ),
      ).toBe(0);
      expect(readFileSync(join(root, "Downloads/build.zip"), "utf8")).toBe(payload);
      expect(requests).toEqual([new URL(url).href]);
      expect(existsSync(marker)).toBe(false);
      expect(calls.flat().join("\n")).not.toContain(url);
      expect(existsSync(join(root, "Downloads/build.zip.part"))).toBe(false);
    } finally {
      await server?.stop(true);
      if (originalLane === undefined) delete process.env["DORI_LANE"];
      else process.env["DORI_LANE"] = originalLane;
      rmSync(root, { recursive: true, force: true });
      rmSync(d.store.root, { recursive: true, force: true });
    }
  },
);
