import { afterEach, describe, expect, mock, test } from "bun:test"
import type { addDefaultParsers } from "@opentui/core"
import { registerDefaultParsers } from "../src/parsers-config"

const key = "OPENCODE_ENABLE_PARSER_DOWNLOAD"
let original: string | undefined

afterEach(() => {
  if (original === undefined) delete process.env[key]
  else process.env[key] = original
})

describe("registerDefaultParsers", () => {
  test("registers nothing unless the download is allowed", () => {
    original = process.env[key]
    delete process.env[key]
    const add = mock((_parsers: Parameters<typeof addDefaultParsers>[0]) => {})
    expect(registerDefaultParsers(add)).toBe(false)
    expect(add).not.toHaveBeenCalled()
  })

  test("registers the remote parsers once the download is allowed", () => {
    original = process.env[key]
    process.env[key] = "1"
    const add = mock((_parsers: Parameters<typeof addDefaultParsers>[0]) => {})
    expect(registerDefaultParsers(add)).toBe(true)
    expect(add).toHaveBeenCalledTimes(1)
    const parsers = add.mock.calls[0][0]
    expect(parsers.length).toBeGreaterThan(0)
    expect(parsers.every((parser) => parser.wasm.startsWith("https://"))).toBe(true)
  })
})
