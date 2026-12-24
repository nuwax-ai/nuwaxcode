import { describe, expect, test } from "bun:test"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { ConfigVariable } from "../../src/config/variable"

function substitute(text: string, env: Record<string, string> = {}, format: "json" | "text" = "text") {
  return ConfigVariable.substitute({
    text,
    type: "virtual",
    dir: process.cwd(),
    source: "variable.test.ts",
    env,
    format,
  })
}

describe("ConfigVariable environment substitution", () => {
  test("supports {env:VAR}", async () => {
    expect(await substitute("{env:VAR}", { VAR: "value" })).toBe("value")
  })

  test("supports ${VAR}", async () => {
    expect(await substitute("${VAR}", { VAR: "value" })).toBe("value")
  })

  test("replaces missing variables with an empty string", async () => {
    expect(await substitute("{env:OPENCODE_TEST_MISSING_VAR}", { OPENCODE_TEST_MISSING_VAR: "" })).toBe("")
    expect(await substitute("${OPENCODE_TEST_MISSING_VAR}", { OPENCODE_TEST_MISSING_VAR: "" })).toBe("")
  })

  test("uses the default when ${VAR:-default} is empty", async () => {
    expect(await substitute("${OPENCODE_TEST_MISSING_VAR:-default}", { OPENCODE_TEST_MISSING_VAR: "" })).toBe("default")
    expect(await substitute("${VAR:-default}", { VAR: "" })).toBe("default")
  })

  test("keeps the variable value when ${VAR:-default} is nonempty", async () => {
    expect(await substitute("${VAR:-default}", { VAR: "value" })).toBe("value")
  })

  test("supports an empty default", async () => {
    expect(await substitute("${OPENCODE_TEST_MISSING_VAR:-}", { OPENCODE_TEST_MISSING_VAR: "" })).toBe("")
  })

  test("leaves non-POSIX ${env:VAR} references untouched", async () => {
    expect(await substitute("${env:VAR}", { VAR: "value" })).toBe("${env:VAR}")
  })

  test("substitutes multiple styles embedded in a string", async () => {
    expect(
      await substitute("a={env:VAR};b=${VAR};c=${MISSING:-fallback};d=$VAR", {
        VAR: "value",
      }),
    ).toBe("a=value;b=value;c=fallback;d=$VAR")
  })

  test("escapes environment values inside JSON strings", async () => {
    const value = 'a"b\\c\nd'
    const text = JSON.stringify({ shell: "${VAR}", legacy: "{env:VAR}" })
    expect(JSON.parse(await substitute(text, { VAR: value }, "json"))).toEqual({
      shell: value,
      legacy: value,
    })
  })

  test("preserves JSON escapes in default values", async () => {
    const text = JSON.stringify({ value: '${MISSING:-C:\\path"quote}' })
    expect(JSON.parse(await substitute(text, {}, "json"))).toEqual({ value: 'C:\\path"quote' })
  })

  test("keeps unquoted environment values unescaped", async () => {
    expect(JSON.parse(await substitute('{"port":{env:PORT}}', { PORT: "3000" }, "json"))).toEqual({
      port: 3000,
    })
  })

  test("does not substitute inside JSON comments", async () => {
    const text = '{\n// ${VAR}\n/* {env:VAR} */\n"value":"${VAR}"\n}'
    const result = await substitute(text, { VAR: "value" }, "json")
    expect(result).toContain("// ${VAR}")
    expect(result).toContain("/* {env:VAR} */")
    expect(result).toContain('"value":"value"')
  })

  test("handles // and escaped quotes inside JSON strings", async () => {
    const text = '{"url":"https://example.com/${VAR}","value":"a\\"${VAR}"}'
    expect(JSON.parse(await substitute(text, { VAR: "x" }, "json"))).toEqual({
      url: "https://example.com/x",
      value: 'a"x',
    })
  })

  test("does not treat file references inside environment values as file tokens", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-variable-"))
    try {
      const secret = join(directory, "secret.txt")
      await writeFile(secret, "secret")
      const text = JSON.stringify({ value: "${VAR}" })
      const result = await substitute(text, { VAR: `{file:${secret}}` }, "json")
      expect(JSON.parse(result)).toEqual({ value: `{file:${secret}}` })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })

  test("expands environment variables inside file paths", async () => {
    const directory = await mkdtemp(join(tmpdir(), "opencode-variable-"))
    try {
      await writeFile(join(directory, "key.txt"), "secret")
      const result = await ConfigVariable.substitute({
        text: JSON.stringify({
          shell: "{file:${DIR}/key.txt}",
          legacy: "{file:{env:DIR}/key.txt}",
          fallback: `{file:\${MISSING:-${directory}}/key.txt}`,
        }),
        type: "virtual",
        dir: directory,
        source: "variable.test.ts",
        env: { DIR: directory },
        format: "json",
      })
      expect(JSON.parse(result)).toEqual({ shell: "secret", legacy: "secret", fallback: "secret" })
    } finally {
      await rm(directory, { recursive: true, force: true })
    }
  })
})
