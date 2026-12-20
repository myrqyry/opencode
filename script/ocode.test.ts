import { expect, test } from "bun:test"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

test("ocode resolves symlinks and launches its local-only web UI with a separate profile", () => {
  const fixture = mkdtempSync(join(tmpdir(), "ocode-launcher-"))
  try {
    const repo = join(fixture, "repo")
    const app = join(repo, "packages", "app", "dist")
    const cli = join(repo, "packages", "opencode")
    const bin = join(fixture, "bin")
    for (const dir of [app, cli, bin]) mkdirSync(dir, { recursive: true })
    writeFileSync(join(app, "index.html"), "<!doctype html><title>local-only</title>")
    writeFileSync(join(bin, "bun"), "#!/bin/sh\nprintf '%s\\n' \"$OPENCODE_APP_NAME\" \"$OPENCODE_CONFIG_DIR\" \"$OPENCODE_WEB_UI_DIR\" \"$@\"\n", { mode: 0o755 })
    writeFileSync(join(repo, "ocode"), readFileSync(new URL("../ocode", import.meta.url)), { mode: 0o755 })
    symlinkSync("../repo/ocode", join(bin, "ocode"))
    const run = (args: string[], env = {}) => Bun.spawnSync([join(bin, "ocode"), ...args], {
      cwd: fixture,
      env: {
        PATH: bin + ":/usr/bin:/bin",
        HOME: fixture,
        OPENCODE_CONFIG_DIR: "/stock",
        OCODE_SERVER_PORT: "40651",
        ...env,
      },
      stderr: "pipe",
      stdout: "pipe",
    })
    const web = run(["web"])
    expect(web.exitCode).toBe(0)
    expect(web.stdout.toString().trimEnd().split("\n")).toEqual([
      "ocode", "", app, "run", "--cwd", cli, "--conditions=browser", "src/index.ts",
      "web", "--hostname", "127.0.0.1", "--no-mdns", "--port", "40651",
    ])
    const cliOnly = run(["--version"])
    expect(cliOnly.exitCode).toBe(0)
    expect(cliOnly.stdout.toString()).toEndWith("--version\n")
    expect(run(["web", "--hostname", "0.0.0.0"]).exitCode).toBe(2)
    expect(run(["web"], { OCODE_WEB_UI_DIR: join(fixture, "missing") }).exitCode).toBe(2)
  } finally {
    rmSync(fixture, { recursive: true, force: true })
  }
})
