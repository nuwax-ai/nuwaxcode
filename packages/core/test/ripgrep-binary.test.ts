import { afterEach, describe, expect, spyOn, test } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Cause, Effect, Exit, Layer } from "effect"
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/unstable/http"
import { CrossSpawnSpawner } from "@opencode-ai/core/cross-spawn-spawner"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { RipgrepBinary } from "@opencode-ai/core/ripgrep/binary"
import * as Which from "@opencode-ai/core/util/which"
import { tmpdir } from "./fixture/tmpdir"

const FLAG = "OPENCODE_ENABLE_RIPGREP_DOWNLOAD"
const VERSION = "15.2.0"
const RELEASE = `https://github.com/BurntSushi/ripgrep/releases/download/${VERSION}`

const original = {
  bin: Global.Path.bin,
  flag: process.env[FLAG],
  platform: Object.getOwnPropertyDescriptor(process, "platform"),
  arch: Object.getOwnPropertyDescriptor(process, "arch"),
}

afterEach(() => {
  Global.Path.bin = original.bin
  if (original.flag === undefined) delete process.env[FLAG]
  else process.env[FLAG] = original.flag
  if (original.platform) Object.defineProperty(process, "platform", original.platform)
  if (original.arch) Object.defineProperty(process, "arch", original.arch)
})

const urls: string[] = []
const respond = (archive: (filename: string) => Response | Promise<Response>) =>
  HttpClient.make((request: HttpClientRequest.HttpClientRequest) =>
    Effect.promise(async () => {
      urls.push(request.url)
      return HttpClientResponse.fromWeb(request, await archive(path.posix.basename(new URL(request.url).pathname)))
    }),
  )

const layer = (archive: (filename: string) => Response | Promise<Response>) =>
  Layer.fresh(RipgrepBinary.layer).pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, respond(archive))),
    Layer.provide(FSUtil.defaultLayer),
    Layer.provide(CrossSpawnSpawner.defaultLayer),
  )

const filepath = (archive: (filename: string) => Response | Promise<Response>) =>
  RipgrepBinary.Service.use((svc) => svc.filepath).pipe(
    Effect.provide(layer(archive)),
    Effect.scoped,
    Effect.exit,
    Effect.runPromise,
  )

// Hides any ripgrep installed on the host so the download path is reachable.
const withoutSystemRipgrep = async (archive: (filename: string) => Response | Promise<Response>) => {
  const which = spyOn(Which, "which").mockReturnValue(null)
  try {
    return await filepath(archive)
  } finally {
    which.mockRestore()
  }
}

const archiveFor = async (dir: string, filename: string) => {
  const platform = filename.replace(`ripgrep-${VERSION}-`, "").replace(/\.tar\.gz$/, "")
  const content = `#!/bin/sh\necho fake ripgrep ${platform}\n`
  await fs.mkdir(path.join(dir, `ripgrep-${VERSION}-${platform}`), { recursive: true })
  await fs.writeFile(path.join(dir, `ripgrep-${VERSION}-${platform}`, "rg"), content)
  const archive = path.join(dir, filename)
  await Bun.$`tar -czf ${archive} -C ${dir} ${`ripgrep-${VERSION}-${platform}`}`.quiet()
  return { archive, content }
}

describe("RipgrepBinary", () => {
  afterEach(() => {
    urls.length = 0
  })

  test("fails fast without downloading when ripgrep is missing", async () => {
    delete process.env[FLAG]
    await using tmp = await tmpdir()
    Global.Path.bin = path.join(tmp.path, "bin")

    const exit = await withoutSystemRipgrep(() => new Response("must not be requested"))

    expect(Exit.isFailure(exit)).toBe(true)
    if (Exit.isFailure(exit)) expect((Cause.squash(exit.cause) as Error).message).toContain(FLAG)
    expect(urls).toEqual([])
  })

  test("still uses a previously downloaded binary", async () => {
    delete process.env[FLAG]
    await using tmp = await tmpdir()
    Global.Path.bin = path.join(tmp.path, "bin")
    await fs.mkdir(Global.Path.bin, { recursive: true })
    await fs.writeFile(path.join(Global.Path.bin, "rg"), "cached")

    const exit = await withoutSystemRipgrep(() => new Response("must not be requested"))

    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) expect(exit.value).toBe(path.join(Global.Path.bin, "rg"))
    expect(urls).toEqual([])
  })

  test.each([
    ["arm64", "aarch64-unknown-linux-musl"],
    ["x64", "x86_64-unknown-linux-musl"],
  ] as const)("downloads the static %s linux build when allowed", async (arch, platform) => {
    process.env[FLAG] = "1"
    await using tmp = await tmpdir()
    Global.Path.bin = path.join(tmp.path, "bin")
    Object.defineProperty(process, "platform", { ...original.platform, value: "linux" })
    Object.defineProperty(process, "arch", { ...original.arch, value: arch })

    const exit = await withoutSystemRipgrep(() => new Response("not found", { status: 404 }))

    expect(Exit.isFailure(exit)).toBe(true)
    expect(urls).toEqual([`${RELEASE}/ripgrep-${VERSION}-${platform}.tar.gz`])
  })

  test.skipIf(process.platform === "win32")("installs the downloaded archive", async () => {
    process.env[FLAG] = "1"
    await using tmp = await tmpdir()
    Global.Path.bin = path.join(tmp.path, "bin")
    let content = ""

    const exit = await withoutSystemRipgrep(async (filename) => {
      const built = await archiveFor(path.join(tmp.path, "staging"), filename)
      content = built.content
      return new Response(new Uint8Array(await fs.readFile(built.archive)))
    })

    expect(Exit.isSuccess(exit)).toBe(true)
    if (Exit.isSuccess(exit)) {
      expect(path.basename(exit.value)).toBe("rg")
      expect(await fs.readFile(exit.value, "utf8")).toBe(content)
      expect((await fs.stat(exit.value)).mode & 0o755).toBe(0o755)
    }
    expect(urls.length).toBe(1)
    expect((await fs.readdir(Global.Path.bin)).toSorted()).toEqual(["rg"])
  })
})
