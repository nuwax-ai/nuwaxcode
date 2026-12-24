export * as ConfigVariable from "./variable"

import path from "path"
import os from "os"
import { Filesystem } from "@/util/filesystem"
import { InvalidError } from "@opencode-ai/core/v1/config/error"

type ParseSource =
  | {
      type: "path"
      path: string
    }
  | {
      type: "virtual"
      source: string
      dir: string
    }

type SubstituteInput = ParseSource & {
  text: string
  missing?: "error" | "empty"
  env?: Record<string, string>
  /** "json" escapes values inside JSON strings and skips comments. Defaults to "text". */
  format?: "json" | "text"
}

function source(input: ParseSource) {
  return input.type === "path" ? input.path : input.source
}

function dir(input: ParseSource) {
  return input.type === "path" ? path.dirname(input.path) : input.dir
}

const ZONE_STRING = 1
const ZONE_COMMENT = 2

/** Mark JSONC string and comment regions so substitutions do not change the document structure. */
function jsonZones(text: string) {
  const zones = new Uint8Array(text.length)
  let index = 0
  while (index < text.length) {
    if (text[index] === '"') {
      zones[index++] = ZONE_STRING
      while (index < text.length) {
        const char = text[index]
        zones[index++] = ZONE_STRING
        if (char === "\\") {
          if (index < text.length) zones[index++] = ZONE_STRING
          continue
        }
        if (char === '"') break
      }
      continue
    }
    if (text[index] === "/" && text[index + 1] === "/") {
      while (index < text.length && text[index] !== "\n") zones[index++] = ZONE_COMMENT
      continue
    }
    if (text[index] === "/" && text[index + 1] === "*") {
      zones[index++] = ZONE_COMMENT
      zones[index++] = ZONE_COMMENT
      while (index < text.length) {
        if (text[index] === "*" && text[index + 1] === "/") {
          zones[index++] = ZONE_COMMENT
          zones[index++] = ZONE_COMMENT
          break
        }
        zones[index++] = ZONE_COMMENT
      }
      continue
    }
    index++
  }
  return zones
}

const ENV_PATTERN = /(?<!\$)\{env:([^}]+)\}|\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g
const TOKEN_PATTERN = /(?<!\$)\{env:[^}]+\}|\$\{[A-Za-z_][A-Za-z0-9_]*(?::-[^}]*)?\}|\{file:(?:[^{}]|\{[^{}]*\})+\}/g

function environmentValue(env: Record<string, string> | undefined, name: string) {
  return env?.[name] ?? process.env[name]
}

function expandEnvironment(text: string, env: Record<string, string> | undefined, zone?: number) {
  return text.replace(
    ENV_PATTERN,
    (token, envName: string | undefined, shellName: string | undefined, fallback: string | undefined) => {
      let replacement: string
      let encoded = false
      if (envName !== undefined) replacement = environmentValue(env, envName) || ""
      else if (shellName !== undefined) {
        const value = environmentValue(env, shellName)
        if (fallback !== undefined && !value) {
          replacement = fallback
          encoded = zone === ZONE_STRING
        } else replacement = value || ""
      } else return token

      if (zone === ZONE_COMMENT) return token
      if (zone === ZONE_STRING) return encoded ? replacement : JSON.stringify(replacement).slice(1, -1)
      return replacement
    },
  )
}

/** Apply {env:VAR}, ${VAR}, ${VAR:-default}, and {file:path} substitutions to config text. */
export async function substitute(input: SubstituteInput) {
  const missing = input.missing ?? "error"
  const zones = input.format === "json" ? jsonZones(input.text) : undefined
  const configDir = dir(input)
  const configSource = source(input)
  let out = ""
  let cursor = 0

  for (const match of input.text.matchAll(TOKEN_PATTERN)) {
    const token = match[0]
    const index = match.index
    out += input.text.slice(cursor, index)

    const lineStart = input.text.lastIndexOf("\n", index - 1) + 1
    const prefix = input.text.slice(lineStart, index).trimStart()
    const commented =
      zones?.[index] === ZONE_COMMENT || (!zones && token.startsWith("{file:") && prefix.startsWith("//"))
    if (commented) {
      out += token
      cursor = index + token.length
      continue
    }

    if (token.startsWith("{file:")) {
      let filePath = expandEnvironment(token.slice("{file:".length, -1), input.env)
      if (filePath.startsWith("~/")) {
        filePath = path.join(os.homedir(), filePath.slice(2))
      }

      const resolvedPath = path.isAbsolute(filePath) ? filePath : path.resolve(configDir, filePath)
      const fileContent = (
        await Filesystem.readText(resolvedPath).catch((error: NodeJS.ErrnoException) => {
          if (missing === "empty") return ""

          const errMsg = `bad file reference: "${token}"`
          if (error.code === "ENOENT") {
            throw new InvalidError(
              {
                path: configSource,
                message: errMsg + ` ${resolvedPath} does not exist`,
              },
              { cause: error },
            )
          }
          throw new InvalidError({ path: configSource, message: errMsg }, { cause: error })
        })
      ).trim()

      out += JSON.stringify(fileContent).slice(1, -1)
    } else {
      out += expandEnvironment(token, input.env, zones?.[index])
    }
    cursor = index + token.length
  }

  out += input.text.slice(cursor)
  return out
}
