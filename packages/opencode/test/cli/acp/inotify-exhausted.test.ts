import { $ } from "bun"
import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect } from "effect"
import { cliIt } from "../../lib/cli-process"
import { createAcpClient, initialize, newSession, verifierConfig } from "./helpers"

// Set to 1 only in a container where inotify_init1 fails; see docs/FILEWATCHER-INOTIFY-HANG-2026-12-01.md
const describeExhausted = process.env.OPENCODE_TEST_INOTIFY_EXHAUSTED === "1" ? describe : describe.skip

describeExhausted("opencode acp startup subprocess with an exhausted inotify backend", () => {
  cliIt.live(
    "session/new returns for a git repository instead of hanging",
    ({ home, llm, opencode }) =>
      Effect.gen(function* () {
        const repo = path.join(home, "repo")
        yield* Effect.promise(async () => {
          await fs.mkdir(repo)
          await $`git init`.cwd(repo).quiet()
        })
        const acp = yield* createAcpClient(
          { opencode },
          { OPENCODE_CONFIG_CONTENT: JSON.stringify(verifierConfig(llm.url)) },
        )
        yield* initialize(acp)
        const session = yield* newSession(acp, repo)
        expect(session.sessionId).toBeDefined()
      }),
    60_000,
  )
})
