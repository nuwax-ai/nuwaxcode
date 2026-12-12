import { describe, expect, test, beforeEach, afterEach } from "bun:test"
import { Flag } from "@opencode-ai/core/flag/flag"

describe("Flag.OPENCODE_FORCE_INPUT_MODALITIES", () => {
  const key = "OPENCODE_FORCE_INPUT_MODALITIES"
  let original: string | undefined

  beforeEach(() => {
    original = process.env[key]
  })
  afterEach(() => {
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  })

  test("defaults to text when env is unset", () => {
    delete process.env[key]
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text"])
  })

  test("always includes text alongside parsed modalities", () => {
    process.env[key] = "image,pdf"
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text", "image", "pdf"])
  })

  test("normalizes case and surrounding whitespace", () => {
    process.env[key] = " IMAGE , PDF "
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text", "image", "pdf"])
  })

  test("drops invalid values, keeps valid ones (plus default text)", () => {
    process.env[key] = "image,foo,pdf,bar"
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text", "image", "pdf"])
  })

  test("evaluated at access time (runtime override takes effect)", () => {
    delete process.env[key]
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text"])
    process.env[key] = "image"
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["text", "image"])
  })

  test("does not duplicate text when explicitly provided", () => {
    process.env[key] = "image,text"
    expect(Flag.OPENCODE_FORCE_INPUT_MODALITIES).toEqual(["image", "text"])
  })
})

describe("network opt-in switches", () => {
  const keys = [
    ["OPENCODE_ENABLE_PLUGIN_INSTALL", () => Flag.OPENCODE_ENABLE_PLUGIN_INSTALL],
    ["OPENCODE_ENABLE_PARSER_DOWNLOAD", () => Flag.OPENCODE_ENABLE_PARSER_DOWNLOAD],
    ["OPENCODE_ENABLE_RIPGREP_DOWNLOAD", () => Flag.OPENCODE_ENABLE_RIPGREP_DOWNLOAD],
  ] as const
  const originals: Record<string, string | undefined> = {}

  beforeEach(() => {
    for (const [key] of keys) originals[key] = process.env[key]
  })
  afterEach(() => {
    for (const [key] of keys) {
      if (originals[key] === undefined) delete process.env[key]
      else process.env[key] = originals[key]
    }
  })

  test.each(keys)("%s is off by default", (key, read) => {
    delete process.env[key]
    expect(read()).toBe(false)
  })

  test.each(keys)("%s turns on from the environment at access time", (key, read) => {
    delete process.env[key]
    process.env[key] = "1"
    expect(read()).toBe(true)
    process.env[key] = "true"
    expect(read()).toBe(true)
    process.env[key] = "0"
    expect(read()).toBe(false)
  })
})
