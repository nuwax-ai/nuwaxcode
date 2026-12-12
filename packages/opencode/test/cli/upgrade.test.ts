import { afterEach, describe, expect, spyOn, test } from "bun:test"
import { Effect } from "effect"
import { Config } from "@/config/config"
import { Installation } from "@/installation"
import { Flag } from "@opencode-ai/core/flag/flag"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { upgrade } from "@/cli/upgrade"

type Autoupdate = boolean | "notify" | undefined

const spies: Array<{ mockRestore: () => void }> = []

const tracked = <T extends { mockRestore: () => void }>(spy: T) => {
  spies.push(spy)
  return spy
}

const globalConfig = (autoupdate: Autoupdate) =>
  tracked(
    spyOn(Config.Service, "use").mockImplementation(((f: (cfg: unknown) => Effect.Effect<unknown>) =>
      f({ getGlobal: () => Effect.succeed(autoupdate === undefined ? {} : { autoupdate }) })) as never),
  )

const installation = () => ({
  method: tracked(spyOn(Installation, "method").mockImplementation(() => Promise.resolve("unknown"))),
  // Equal to the running version, so the lookup stops before any release comparison.
  latest: tracked(spyOn(Installation, "latest").mockImplementation(() => Promise.resolve(InstallationVersion))),
})

afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore()
})

describe("upgrade", () => {
  test.each([undefined, false] as const)("does not look for updates when autoupdate is %s", async (autoupdate) => {
    const config = globalConfig(autoupdate)
    const { method, latest } = installation()
    await upgrade()
    expect(config).toHaveBeenCalledTimes(1)
    expect(method).not.toHaveBeenCalled()
    expect(latest).not.toHaveBeenCalled()
  })

  test.each([true, "notify"] as const)("looks for updates when autoupdate is %s", async (autoupdate) => {
    const config = globalConfig(autoupdate)
    const { method, latest } = installation()
    await upgrade()
    expect(config).toHaveBeenCalledTimes(1)
    expect(method).toHaveBeenCalledTimes(1)
    expect(latest).toHaveBeenCalledWith("unknown")
  })

  test("OPENCODE_DISABLE_AUTOUPDATE wins over the config", async () => {
    const original = Flag.OPENCODE_DISABLE_AUTOUPDATE
    Flag.OPENCODE_DISABLE_AUTOUPDATE = true
    try {
      const config = globalConfig(true)
      const { method } = installation()
      await upgrade()
      expect(config).toHaveBeenCalledTimes(1)
      expect(method).not.toHaveBeenCalled()
    } finally {
      Flag.OPENCODE_DISABLE_AUTOUPDATE = original
    }
  })
})
