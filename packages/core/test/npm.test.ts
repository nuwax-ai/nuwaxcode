import fs from "fs/promises"
import path from "path"
import { describe, expect, spyOn, test } from "bun:test"
import { NodeFileSystem } from "@effect/platform-node"
import Arborist from "@npmcli/arborist"
import { Effect, Layer, Option } from "effect"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { Npm } from "@opencode-ai/core/npm"
import { NpmConfig } from "@opencode-ai/core/npm-config"
import { EffectFlock } from "@opencode-ai/core/util/effect-flock"
import { tmpdir } from "./fixture/tmpdir"

const win = process.platform === "win32"

const writePackage = (dir: string, pkg: Record<string, unknown>) =>
  Bun.write(
    path.join(dir, "package.json"),
    JSON.stringify({
      version: "1.0.0",
      ...pkg,
    }),
  )

const npmLayer = (cache: string) =>
  Npm.layer.pipe(
    Layer.provide(EffectFlock.layer),
    Layer.provide(FSUtil.layer),
    Layer.provide(Global.layerWith({ cache, state: path.join(cache, "state") })),
    Layer.provide(NodeFileSystem.layer),
  )

const auditOf = (options: object | undefined) => (options && "audit" in options ? options.audit : undefined)

describe("Npm.sanitize", () => {
  test("keeps normal scoped package specs unchanged", () => {
    expect(Npm.sanitize("@opencode/acme")).toBe("@opencode/acme")
    expect(Npm.sanitize("@opencode/acme@1.0.0")).toBe("@opencode/acme@1.0.0")
    expect(Npm.sanitize("prettier")).toBe("prettier")
  })

  test("handles git https specs", () => {
    const spec = "acme@git+https://github.com/opencode/acme.git"
    const expected = win ? "acme@git+https_//github.com/opencode/acme.git" : spec
    expect(Npm.sanitize(spec)).toBe(expected)
  })
})

describe("Npm.add", () => {
  test("reifies when package cache directory exists without the package installed", async () => {
    await using tmp = await tmpdir()
    await fs.mkdir(path.join(tmp.path, "fixture-provider"))
    await writePackage(path.join(tmp.path, "fixture-provider"), {
      name: "fixture-provider",
      main: "index.js",
    })
    await Bun.write(path.join(tmp.path, "fixture-provider", "index.js"), "export const fixture = true\n")

    const spec = `fixture-provider@file:${path.join(tmp.path, "fixture-provider")}`
    await fs.mkdir(path.join(tmp.path, "cache", "packages", Npm.sanitize(spec)), { recursive: true })

    const entry = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.add(spec)
    }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)

    expect(Option.isSome(entry.entrypoint)).toBe(true)
  })
})

describe("Npm.install", () => {
  test("respects omit from project .npmrc", async () => {
    await using tmp = await tmpdir()

    await writePackage(tmp.path, {
      name: "fixture",
      dependencies: {
        "prod-pkg": "file:./prod-pkg",
      },
      devDependencies: {
        "dev-pkg": "file:./dev-pkg",
      },
    })
    await Bun.write(path.join(tmp.path, ".npmrc"), "omit=dev\n")
    await fs.mkdir(path.join(tmp.path, "prod-pkg"))
    await fs.mkdir(path.join(tmp.path, "dev-pkg"))
    await writePackage(path.join(tmp.path, "prod-pkg"), { name: "prod-pkg" })
    await writePackage(path.join(tmp.path, "dev-pkg"), { name: "dev-pkg" })

    await Npm.install(tmp.path)

    await expect(fs.stat(path.join(tmp.path, "node_modules", "prod-pkg"))).resolves.toBeDefined()
    await expect(fs.stat(path.join(tmp.path, "node_modules", "dev-pkg"))).rejects.toThrow()
  })

  test("disables the npm audit passed to Arborist even when .npmrc enables it", async () => {
    await using tmp = await tmpdir()
    await writePackage(tmp.path, { name: "fixture" })
    await Bun.write(path.join(tmp.path, ".npmrc"), "audit=true\n")

    const auditFlags: { ctor: unknown; reify: unknown }[] = []
    // oxlint-disable-next-line typescript-eslint/unbound-method -- always called with the real instance as `this`
    const reify = Arborist.prototype.reify
    const spy = spyOn(Arborist.prototype, "reify").mockImplementation(function (this: Arborist, options) {
      auditFlags.push({ ctor: auditOf(this.options), reify: auditOf(options) })
      return reify.call(this, options)
    })
    try {
      await Effect.gen(function* () {
        const npm = yield* Npm.Service
        yield* npm.install(tmp.path)
      }).pipe(Effect.scoped, Effect.provide(npmLayer(path.join(tmp.path, "cache"))), Effect.runPromise)
    } finally {
      spy.mockRestore()
    }

    const npmOptions = await Effect.runPromise(NpmConfig.load(tmp.path))
    expect(npmOptions.audit).toBe(true)
    expect(auditFlags).toEqual([{ ctor: false, reify: false }])
  })
})

describe("Npm.which", () => {
  test("readOnly lookup does not install a missing package", async () => {
    await using tmp = await tmpdir()
    const cache = path.join(tmp.path, "cache")
    const result = await Effect.gen(function* () {
      const npm = yield* Npm.Service
      return yield* npm.which("missing-package-for-readonly-test", undefined, { readOnly: true })
    }).pipe(Effect.scoped, Effect.provide(npmLayer(cache)), Effect.runPromise)

    expect(Option.isNone(result)).toBe(true)
    await expect(fs.stat(path.join(cache, "packages", "missing-package-for-readonly-test"))).rejects.toThrow()
  })
})
