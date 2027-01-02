import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { buildBundle, SHEBANG } from "../scripts/build-bundle.ts";
import { buildWeb } from "../scripts/build-web.ts";
import { verifyManifest, writeManifest } from "../scripts/write-manifest.ts";
import { getVersionString, main, parseArgs } from "../src/cli.ts";

const cleanupDirs: string[] = [];

afterEach(() => {
  delete globalThis.__TUNN_CHAT_VERSION__;
  while (cleanupDirs.length > 0) {
    rmSync(cleanupDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

describe("CLI version & arg parsing", () => {
  it("parses version, --version, and -v without throwing even with invalid TUNN_CHAT_PORT", () => {
    expect(parseArgs(["version"], {})).toMatchObject({ version: true });
    expect(parseArgs(["--version"], {})).toMatchObject({ version: true });
    expect(parseArgs(["-v"], {})).toMatchObject({ version: true });
    expect(parseArgs(["version"], { TUNN_CHAT_PORT: "not-a-port" })).toMatchObject({
      version: true,
    });
  });

  it("keeps existing flags working and rejects unknown arguments", () => {
    expect(
      parseArgs(["--port", "8123", "--host", "127.0.0.1", "--sock", "/tmp/d.sock"], {}),
    ).toEqual({
      host: "127.0.0.1",
      port: 8123,
      sock: "/tmp/d.sock",
    });

    expect(parseArgs(["-h"], {})).toMatchObject({ help: true });
    expect(() => parseArgs(["--unknown-flag"], {})).toThrow(/Unknown argument/);
  });

  it("formats getVersionString from embedded global or package.json fallback", () => {
    delete globalThis.__TUNN_CHAT_VERSION__;
    expect(getVersionString()).toMatch(/^tunn-chat \d+\.\d+\.\d+/);

    globalThis.__TUNN_CHAT_VERSION__ = "1.2.3 (abc1234)";
    expect(getVersionString()).toBe("tunn-chat 1.2.3 (abc1234)");
  });

  it("main(['version']) prints tunn-chat version and exits without binding a server", () => {
    const lines: string[] = [];
    const origLog = console.log;
    console.log = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      globalThis.__TUNN_CHAT_VERSION__ = "0.1.0 (deadbee)";
      main(["version"]);
      main(["--version"]);
      main(["-v"]);
    } finally {
      console.log = origLog;
    }
    expect(lines).toEqual([
      "tunn-chat 0.1.0 (deadbee)",
      "tunn-chat 0.1.0 (deadbee)",
      "tunn-chat 0.1.0 (deadbee)",
    ]);
  });

  it("invoking src/cli.ts version as a subprocess exits 0 cleanly", () => {
    const cliPath = resolve(import.meta.dir, "..", "src", "cli.ts");
    const proc = Bun.spawnSync([process.execPath, cliPath, "version"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const out = Buffer.from(proc.stdout).toString("utf8").trim();
    expect(out).toMatch(/^tunn-chat \d+\.\d+\.\d+/);
    expect(out.split("\n")).toHaveLength(1);
  });
});

describe("single-file bundle & manifest", () => {
  it("produces an executable #!/usr/bin/env bun bundle that runs from an isolated dir and matches manifest.json", async () => {
    const workDir = makeTempDir("tunn-chat-bundle-work-");
    const webDistDir = join(workDir, "web-dist");
    const outDir = join(workDir, "dist");
    const bundlePath = join(outDir, "tunn-chat");
    const manifestPath = join(outDir, "manifest.json");
    const releaseTs = 1767360000;

    const webRes = await buildWeb({ distDir: webDistDir });
    const bundleRes = buildBundle({
      distWebDir: webDistDir,
      outFile: bundlePath,
      manifestOutFile: manifestPath,
      releaseTs,
    });

    expect(bundleRes.outFile).toBe(bundlePath);
    expect(bundleRes.manifestPath).toBe(manifestPath);

    // 1. Verify strict LF shebang and 0o755 permissions
    const rawBytes = readFileSync(bundlePath);
    const firstNewline = rawBytes.indexOf(0x0a);
    expect(firstNewline).toBeGreaterThan(0);
    const firstLineWithLf = rawBytes.subarray(0, firstNewline + 1).toString("utf8");
    expect(firstLineWithLf).toBe(SHEBANG);
    expect(firstLineWithLf.includes("\r")).toBe(false);
    expect(statSync(bundlePath).mode & 0o777).toBe(0o755);

    // 2. Verify manifest schema & SHA-256
    const expectedSha = createHash("sha256").update(rawBytes).digest("hex");
    const parsedManifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    expect(parsedManifest).toEqual({
      v: 2,
      release_ts: releaseTs,
      extensions: {
        chat: {
          any: expectedSha,
        },
      },
    });
    expect("clients" in parsedManifest).toBe(false);
    expect("sig" in parsedManifest).toBe(false);
    expect(verifyManifest(manifestPath, bundlePath)).toEqual({
      v: 2,
      release_ts: releaseTs,
      extensions: {
        chat: {
          any: expectedSha,
        },
      },
    });

    // 3. Copy ONLY the single file to an isolated temp directory (no node_modules, no web/dist)
    const isolatedDir = makeTempDir("tunn-chat-isolated-");
    const isolatedBin = join(isolatedDir, "tunn-chat");
    copyFileSync(bundlePath, isolatedBin);
    expect(statSync(isolatedBin).mode & 0o777).toBe(0o755);

    // 4. Verify `version`, `--version`, and `-v` from isolated dir
    for (const arg of ["version", "--version", "-v"]) {
      const verProc = Bun.spawnSync([isolatedBin, arg], {
        cwd: isolatedDir,
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(verProc.exitCode).toBe(0);
      const stdout = Buffer.from(verProc.stdout).toString("utf8").trim();
      expect(stdout.startsWith("tunn-chat ")).toBe(true);
      expect(stdout.split("\n")).toHaveLength(1);
    }

    // 5. Start server on ephemeral port with missing sock, verify embedded HTML & assets, shut down on SIGTERM
    const serverProc = Bun.spawn(
      [isolatedBin, "--port", "0", "--sock", join(isolatedDir, "missing.sock")],
      {
        cwd: isolatedDir,
        stdout: "pipe",
        stderr: "pipe",
      },
    );

    try {
      const reader = serverProc.stdout.getReader();
      const decoder = new TextDecoder();
      let output = "";
      let listeningUrl: string | null = null;
      const deadline = Date.now() + 8_000;

      while (Date.now() < deadline && !listeningUrl) {
        const chunk = await Promise.race([
          reader.read(),
          Bun.sleep(100).then(() => null),
        ]);
        if (chunk === null) continue;
        if (chunk.done) break;
        output += decoder.decode(chunk.value, { stream: true });
        const m = /listening on (http:\/\/[^\s]+)/.exec(output);
        if (m) {
          listeningUrl = m[1]!;
        }
      }
      reader.releaseLock();

      expect(listeningUrl).not.toBeNull();

      const rootRes = await fetch(`${listeningUrl}/`);
      expect(rootRes.status).toBe(200);
      expect(rootRes.headers.get("content-type")).toContain("text/html");
      const html = await rootRes.text();
      expect(html).toContain('<div id="root">');
      expect(html).toContain(`/${webRes.jsFile}`);
      expect(html).toContain(`/${webRes.cssFile}`);

      const jsRes = await fetch(`${listeningUrl}/${webRes.jsFile}`);
      expect(jsRes.status).toBe(200);
      expect((await jsRes.text()).length).toBeGreaterThan(0);

      const healthRes = await fetch(`${listeningUrl}/api/health?quick=1`);
      expect(healthRes.status).toBe(200);
      const health = (await healthRes.json()) as { ok: boolean };
      expect(health.ok).toBe(true);

      serverProc.kill("SIGTERM");
      const exitCode = await Promise.race([
        serverProc.exited,
        Bun.sleep(5_000).then(() => -1),
      ]);
      expect(exitCode).toBe(0);
    } finally {
      try {
        serverProc.kill("SIGKILL");
      } catch {
        // already exited
      }
    }
  });

  it("rejects invalid or tampered manifests in verifyManifest", () => {
    const dir = makeTempDir("tunn-chat-manifest-bad-");
    const bundlePath = join(dir, "tunn-chat");
    const manifestPath = join(dir, "manifest.json");
    writeFileSync(bundlePath, "#!/usr/bin/env bun\nconsole.log(1);\n", "utf8");

    const valid = writeManifest({ bundlePath, outPath: manifestPath, releaseTs: 1767360000 });
    expect(verifyManifest(manifestPath, bundlePath)).toEqual(valid);

    // Tampered bundle bytes
    writeFileSync(bundlePath, "#!/usr/bin/env bun\nconsole.log(2);\n", "utf8");
    expect(() => verifyManifest(manifestPath, bundlePath)).toThrow(/SHA-256 mismatch/);

    // Restore bundle, test forbidden fields
    writeFileSync(bundlePath, "#!/usr/bin/env bun\nconsole.log(1);\n", "utf8");
    writeFileSync(
      manifestPath,
      JSON.stringify({ ...valid, clients: { "linux/amd64": valid.extensions.chat.any } }),
      "utf8",
    );
    expect(() => verifyManifest(manifestPath, bundlePath)).toThrow(/clients/);

    writeFileSync(
      manifestPath,
      JSON.stringify({ ...valid, sig: "fake-sig" }),
      "utf8",
    );
    expect(() => verifyManifest(manifestPath, bundlePath)).toThrow(/sig/);

    writeFileSync(
      manifestPath,
      JSON.stringify({ ...valid, v: 1 }),
      "utf8",
    );
    expect(() => verifyManifest(manifestPath, bundlePath)).toThrow(/v must be 2/);

    writeFileSync(
      manifestPath,
      JSON.stringify({ ...valid, release_ts: 0 }),
      "utf8",
    );
    expect(() => verifyManifest(manifestPath, bundlePath)).toThrow(/release_ts/);
  });
});
