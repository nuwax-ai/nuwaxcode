import { describe, expect, it } from "bun:test"
import type {
  AgentSideConnection,
  ForkSessionResponse,
  LoadSessionResponse,
  NewSessionResponse,
  SessionNotification,
  ResumeSessionResponse,
  SessionConfigOption,
  SessionConfigSelectGroup,
  SessionConfigSelectOption,
  SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk"
import type { OpencodeClient } from "@opencode-ai/sdk/v2"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Effect } from "effect"
import * as ACPService from "@/acp/service"
import * as ACPError from "@/acp/error"
import { UsageService } from "@/acp/usage"
import { GlobalBus } from "@/bus/global"
import type { Provider } from "@/provider/provider"

const providerID = ProviderV2.ID.make("test")
const modelID = ModelV2.ID.make("test-model")
const configuredModelID = ModelV2.ID.make("configured-model")
const secondModelID = ModelV2.ID.make("second-model")

const provider: Provider.Info = {
  id: providerID,
  name: "Test",
  source: "config",
  env: [],
  options: {},
  models: {
    [modelID]: {
      id: modelID,
      providerID,
      api: {
        id: modelID,
        url: "https://example.com",
        npm: "@ai-sdk/openai-compatible",
      },
      name: "Test Model",
      family: "test",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      limit: {
        context: 128000,
        output: 4096,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2026-01-01",
      variants: {
        default: {},
        high: { reasoningEffort: "high" },
      },
    },
    [configuredModelID]: {
      id: configuredModelID,
      providerID,
      api: {
        id: configuredModelID,
        url: "https://example.com",
        npm: "@ai-sdk/openai-compatible",
      },
      name: "Configured Model",
      family: "test",
      capabilities: {
        temperature: true,
        reasoning: false,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      limit: {
        context: 128000,
        output: 4096,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2026-01-01",
    },
    [secondModelID]: {
      id: secondModelID,
      providerID,
      api: {
        id: secondModelID,
        url: "https://example.com",
        npm: "@ai-sdk/openai-compatible",
      },
      name: "Second Model",
      family: "test",
      capabilities: {
        temperature: true,
        reasoning: true,
        attachment: false,
        toolcall: true,
        input: { text: true, audio: false, image: false, video: false, pdf: false },
        output: { text: true, audio: false, image: false, video: false, pdf: false },
        interleaved: false,
      },
      cost: {
        input: 0,
        output: 0,
        cache: { read: 0, write: 0 },
      },
      limit: {
        context: 128000,
        output: 4096,
      },
      status: "active",
      options: {},
      headers: {},
      release_date: "2026-01-01",
      variants: {
        low: { reasoningEffort: "low" },
        medium: { reasoningEffort: "medium" },
      },
    },
  },
}

describe("ACP service sessions", () => {
  const makeService = (
    messages: readonly { info: unknown; parts: readonly unknown[] }[] = [],
    options?: {
      abort?: (input: { sessionID: string }) => Promise<{ data: boolean }>
      assistantError?: ACPError.AssistantError
    },
  ) => {
    const updates: SessionNotification[] = []
    const mcpAdds: string[] = []
    const aborts: string[] = []
    const forks: string[] = []
    const prompts: unknown[] = []
    const commands: unknown[] = []
    const summarizes: unknown[] = []
    const usageUpdates: string[] = []
    const sessions = Array.from({ length: 102 }, (_, index) => ({
      id: `ses_${index + 1}`,
      directory: index % 2 === 0 ? "/workspace" : "/other",
      title: `Session ${index + 1}`,
      time: { created: index + 1, updated: index + 1 },
    }))
    const sdk = {
      config: {
        providers: () => Promise.resolve({ data: { providers: [provider], default: { test: modelID } } }),
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () =>
          Promise.resolve({
            data: [
              { name: "build", mode: "primary", permission: [], options: {} },
              { name: "plan", mode: "primary", description: "Plan first", permission: [], options: {} },
              { name: "hidden", mode: "primary", hidden: true, permission: [], options: {} },
            ],
          }),
        skills: () =>
          Promise.resolve({
            data: [{ name: "review-skill", description: "Review", location: "/skills/review", content: "review" }],
          }),
      },
      command: {
        list: () =>
          Promise.resolve({
            data: [{ name: "init", description: "Initialize", source: "command", template: "init", hints: [] }],
          }),
      },
      session: {
        create: () => Promise.resolve({ data: { id: "ses_new" } }),
        get: () => Promise.resolve({ data: { id: "ses_loaded" } }),
        list: (input: { directory?: string }) =>
          Promise.resolve({
            data: input.directory ? sessions.filter((session) => session.directory === input.directory) : sessions,
          }),
        messages: () => Promise.resolve({ data: messages }),
        prompt: (input: unknown) => {
          prompts.push(input)
          return Promise.resolve({
            data: {
              info: assistantInfo(
                {
                  input: 100,
                  output: 40,
                  reasoning: 7,
                  cache: { read: 11, write: 13 },
                },
                options?.assistantError,
              ),
            },
          })
        },
        command: (input: unknown) => {
          commands.push(input)
          return Promise.resolve({
            data: {
              info: assistantInfo({
                input: 3,
                output: 4,
                reasoning: 0,
                cache: { read: 0, write: 0 },
              }),
            },
          })
        },
        summarize: (input: unknown) => {
          summarizes.push(input)
          return Promise.resolve({ data: true })
        },
        abort:
          options?.abort ??
          ((input: { sessionID: string }) => {
            aborts.push(input.sessionID)
            return Promise.resolve({ data: true })
          }),
        fork: (input: { sessionID: string }) => {
          forks.push(input.sessionID)
          return Promise.resolve({ data: { id: `fork_${input.sessionID}` } })
        },
      },
      mcp: {
        add: (input: { name?: string }) => {
          if (input.name) mcpAdds.push(input.name)
          return Promise.resolve({ data: {} })
        },
      },
    } as unknown as OpencodeClient
    const connection = {
      sessionUpdate: (update: SessionNotification) => {
        updates.push(update)
        return Promise.resolve()
      },
    } as Pick<AgentSideConnection, "sessionUpdate">
    const usage = UsageService.Service.of({
      buildUsage: UsageService.buildUsage,
      latestAssistantMessage: UsageService.latestAssistantMessage,
      totalSessionCost: UsageService.totalSessionCost,
      contextLimit: () => Effect.succeed(128000),
      sendUpdate: (input) =>
        Effect.sync(() => {
          usageUpdates.push(input.sessionID)
        }),
    })

    return {
      service: ACPService.make({ sdk, connection, usage }),
      updates,
      mcpAdds,
      aborts,
      forks,
      prompts,
      commands,
      summarizes,
      usageUpdates,
    }
  }

  it("creates a backed session with config options and command update", async () => {
    const { service, updates, mcpAdds } = makeService()
    const result = await Effect.runPromise(
      service.newSession({
        cwd: "/workspace",
        mcpServers: [
          { name: "tools", command: "node", args: ["server.js"], env: [] },
          { name: "tools", command: "node", args: ["server.js"], env: [] },
        ],
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 5))

    expect(result.sessionId).toBe("ses_new")
    expect(categories(result)).toContain("model")
    expect(categories(result)).toContain("thought_level")
    expect(categories(result)).toContain("mode")
    expect(updates).toHaveLength(1)
    expect(JSON.stringify(updates[0])).toContain("available_commands_update")
    expect(JSON.stringify(updates[0])).toContain("review-skill")
    expect(mcpAdds).toEqual(["tools"])
  })

  it("loads a session and restores model variant and mode from messages", async () => {
    const { service } = makeService([
      {
        info: {
          role: "assistant",
          providerID: "test",
          modelID: "test-model",
          variant: "high",
          mode: "plan",
        },
        parts: [],
      },
    ])
    const result = await Effect.runPromise(
      service.loadSession({ cwd: "/workspace", sessionId: "ses_loaded", mcpServers: [] }),
    )

    expect(result.configOptions?.find((option) => option.id === "effort")?.currentValue).toBe("high")
    expect(result.configOptions?.find((option) => option.id === "mode")?.currentValue).toBe("plan")
  })

  it("replays loaded session transcript chunks", async () => {
    const { service, updates } = makeService([
      {
        info: { id: "msg_user", sessionID: "ses_loaded", role: "user" },
        parts: [{ id: "part_user", sessionID: "ses_loaded", messageID: "msg_user", type: "text", text: "hello" }],
      },
      {
        info: { id: "msg_assistant", sessionID: "ses_loaded", role: "assistant" },
        parts: [
          {
            id: "part_assistant",
            sessionID: "ses_loaded",
            messageID: "msg_assistant",
            type: "text",
            text: "hi there",
          },
        ],
      },
    ])

    await Effect.runPromise(service.loadSession({ cwd: "/workspace", sessionId: "ses_loaded", mcpServers: [] }))

    expect(
      updates
        .map((item) => item.update)
        .filter((item) => item.sessionUpdate === "user_message_chunk" || item.sessionUpdate === "agent_message_chunk"),
    ).toEqual([
      {
        sessionUpdate: "user_message_chunk",
        messageId: "msg_user",
        content: { type: "text", text: "hello" },
      },
      {
        sessionUpdate: "agent_message_chunk",
        messageId: "msg_assistant",
        content: { type: "text", text: "hi there" },
      },
    ])
  })

  it("lists sessions sorted by updated time with cursor support", async () => {
    const { service } = makeService()
    const first = await Effect.runPromise(service.listSessions({ cwd: "/workspace" }))
    const second = await Effect.runPromise(service.listSessions({ cwd: "/workspace", cursor: first.nextCursor }))

    expect(first.sessions).toHaveLength(51)
    expect(first.sessions[0]?.sessionId).toBe("ses_101")
    expect(first.sessions.at(-1)?.sessionId).toBe("ses_1")
    expect(first.nextCursor).toBeUndefined()
    expect(second.sessions).toEqual(first.sessions)
  })

  it("includes live ACP sessions before they appear in server-backed session list", async () => {
    const { service } = makeService()
    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const listed = await Effect.runPromise(service.listSessions({ cwd: "/workspace" }))

    expect(listed.sessions[0]?.sessionId).toBe(created.sessionId)
    expect(listed.sessions[0]?.cwd).toBe("/workspace")
  })

  it("lists all sessions with next cursor when the first page is full", async () => {
    const { service } = makeService()
    const first = await Effect.runPromise(service.listSessions({}))
    const second = await Effect.runPromise(service.listSessions({ cursor: first.nextCursor }))

    expect(first.sessions).toHaveLength(100)
    expect(first.sessions[0]?.sessionId).toBe("ses_102")
    expect(first.sessions.at(-1)?.sessionId).toBe("ses_3")
    expect(first.nextCursor).toBe("3")
    expect(second.sessions.map((session) => session.sessionId)).toEqual(["ses_2", "ses_1"])
  })

  it("resumes a session and stores restored state", async () => {
    const { service } = makeService([
      {
        info: {
          role: "user",
          model: { providerID: "test", modelID: "test-model", variant: "high" },
          agent: "plan",
        },
        parts: [],
      },
    ])
    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_resume", mcpServers: [] }),
    )
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: "ses_resume", configId: "effort", value: "default" }),
    )

    expect(select(resumed, "effort")?.currentValue).toBe("high")
    expect(select(updated, "effort")?.currentValue).toBe("default")
  })

  it("closes local ACP state and aborts the backing session best-effort", async () => {
    const { service, aborts } = makeService()
    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(await Effect.runPromise(service.closeSession({ sessionId: created.sessionId }))).toEqual({})
    const missing = await Effect.runPromise(
      service
        .setSessionConfigOption({ sessionId: created.sessionId, configId: "effort", value: "high" })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    expect(missing.code).toBe(-32602)
    expect(aborts).toEqual([created.sessionId])
    expect(await Effect.runPromise(service.closeSession({ sessionId: "missing" }))).toEqual({})
  })

  it("cancel aborts the backing session and keeps the ACP session", async () => {
    const { service, aborts } = makeService()
    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    await Effect.runPromise(service.cancel({ sessionId: created.sessionId }))

    // The running turn was aborted via the core session API.
    expect(aborts).toEqual([created.sessionId])
    // Unlike closeSession, the ACP session is still present afterwards so
    // the client can keep prompting.
    const stillUsable = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: created.sessionId, configId: "effort", value: "high" }),
    )
    expect(stillUsable).toBeDefined()
  })

  it("does not fail cancel or close when the backing abort fails", async () => {
    const { service } = makeService([], { abort: () => Promise.reject(new Error("nope")) })
    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    await Effect.runPromise(service.cancel({ sessionId: created.sessionId }))
    expect(await Effect.runPromise(service.closeSession({ sessionId: created.sessionId }))).toEqual({})
    expect(await Effect.runPromise(service.closeSession({ sessionId: "missing" }))).toEqual({})
  })

  it("forks a session, loads fork state, and returns config options", async () => {
    const { service, forks } = makeService([
      {
        info: {
          role: "assistant",
          providerID: "test",
          modelID: "second-model",
          variant: "medium",
          mode: "plan",
        },
        parts: [],
      },
    ])
    const forked = await Effect.runPromise(
      service.forkSession({ cwd: "/workspace", sessionId: "ses_parent", mcpServers: [] }),
    )
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: forked.sessionId, configId: "effort", value: "low" }),
    )

    expect(forked.sessionId).toBe("fork_ses_parent")
    expect(select(forked, "model")?.currentValue).toBe("test/second-model")
    expect(select(forked, "effort")?.currentValue).toBe("medium")
    expect(select(updated, "effort")?.currentValue).toBe("low")
    expect(forks).toEqual(["ses_parent"])
  })

  it("restores model variant and mode from the latest user message", async () => {
    const { service } = makeService([
      {
        info: {
          role: "user",
          model: { providerID: "test", modelID: "test-model", variant: "default" },
          agent: "build",
        },
        parts: [],
      },
      {
        info: {
          role: "user",
          model: { providerID: "test", modelID: "test-model", variant: "high" },
          agent: "plan",
        },
        parts: [],
      },
    ])
    const result = await Effect.runPromise(
      service.loadSession({ cwd: "/workspace", sessionId: "ses_loaded", mcpServers: [] }),
    )

    expect(result.configOptions?.find((option) => option.id === "effort")?.currentValue).toBe("high")
    expect(result.configOptions?.find((option) => option.id === "mode")?.currentValue).toBe("plan")
  })

  it("maps provider auth failures to auth-required request errors", async () => {
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () => Promise.reject({ name: "ProviderAuthError", data: { providerID: "test" } }),
          get: () => Promise.resolve({ data: {} }),
        },
        app: {
          agents: () => Promise.resolve({ data: [] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
      } as unknown as OpencodeClient,
    })
    const error = await Effect.runPromise(
      service
        .newSession({ cwd: "/workspace", mcpServers: [] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )

    expect(error.code).toBe(-32000)
  })

  it("does not cache failed directory snapshots", async () => {
    let providersCalls = 0
    const sdk = {
      config: {
        providers: () => {
          providersCalls++
          if (providersCalls === 1) {
            return Promise.reject({ name: "ProviderAuthError", data: { providerID: "test" } })
          }
          return Promise.resolve({ data: { providers: [provider], default: { test: modelID } } })
        },
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
        skills: () => Promise.resolve({ data: [] }),
      },
      command: {
        list: () => Promise.resolve({ data: [] }),
      },
      session: {
        create: () => Promise.resolve({ data: { id: "ses_retry" } }),
        list: () => Promise.resolve({ data: [] }),
      },
      mcp: {
        add: () => Promise.resolve({ data: {} }),
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })

    const first = await Effect.runPromise(
      service
        .newSession({ cwd: "/workspace", mcpServers: [] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    const second = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(first.code).toBe(-32000)
    expect(second.sessionId).toBe("ses_retry")
    expect(providersCalls).toBe(2)
  })

  it("registers same-name MCP servers again for different sessions or configs", async () => {
    const adds: unknown[] = []
    let nextSession = 0
    const sdk = {
      config: {
        providers: () => Promise.resolve({ data: { providers: [provider], default: { test: modelID } } }),
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
        skills: () => Promise.resolve({ data: [] }),
      },
      command: {
        list: () => Promise.resolve({ data: [] }),
      },
      session: {
        create: () => {
          nextSession++
          return Promise.resolve({ data: { id: `ses_${nextSession}` } })
        },
        list: () => Promise.resolve({ data: [] }),
      },
      mcp: {
        add: (input: unknown) => {
          adds.push(input)
          return Promise.resolve({ data: {} })
        },
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })

    await Effect.runPromise(
      service.newSession({
        cwd: "/workspace",
        mcpServers: [{ name: "tools", command: "node", args: ["one.js"], env: [] }],
      }),
    )
    await Effect.runPromise(
      service.newSession({
        cwd: "/workspace",
        mcpServers: [{ name: "tools", command: "node", args: ["two.js"], env: [] }],
      }),
    )

    expect(adds).toHaveLength(2)
    expect(JSON.stringify(adds[0])).toContain("one.js")
    expect(JSON.stringify(adds[1])).toContain("two.js")
  })

  it("uses the configured model as the new session default", async () => {
    const sdk = {
      config: {
        providers: () => Promise.resolve({ data: { providers: [provider], default: { test: modelID } } }),
        get: () => Promise.resolve({ data: { model: "test/configured-model" } }),
      },
      app: {
        agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
        skills: () => Promise.resolve({ data: [] }),
      },
      command: {
        list: () => Promise.resolve({ data: [] }),
      },
      session: {
        create: (input: { model?: { id?: string } }) => Promise.resolve({ data: { id: input.model?.id } }),
        list: () => Promise.resolve({ data: [] }),
      },
      mcp: {
        add: () => Promise.resolve({ data: {} }),
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })

    const result = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(result.sessionId).toBe("configured-model")
    expect(result.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("test/configured-model")
  })

  it("does not scan last-used sessions when resolving the new session default", async () => {
    const historyCalls: string[] = []
    const sdk = {
      config: {
        providers: () => Promise.resolve({ data: { providers: [provider], default: { test: modelID } } }),
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
        skills: () => Promise.resolve({ data: [] }),
      },
      command: {
        list: () => Promise.resolve({ data: [] }),
      },
      session: {
        create: (input: { model?: { id?: string } }) => Promise.resolve({ data: { id: input.model?.id } }),
        list: () => {
          historyCalls.push("list")
          return Promise.resolve({ data: [{ id: "ses_recent" }] })
        },
        messages: () => {
          historyCalls.push("messages")
          return Promise.resolve({
            data: [{ info: { role: "user", model: { providerID: "test", modelID: "second-model" } } }],
          })
        },
      },
      mcp: {
        add: () => Promise.resolve({ data: {} }),
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })

    const result = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(result.sessionId).toBe("test-model")
    expect(result.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("test/test-model")
    expect(historyCalls).toEqual([])
  })

  it("switches model and returns updated model and effort options", async () => {
    const { service } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "model",
        value: "test/second-model",
      }),
    )

    expect(select(updated, "model")?.currentValue).toBe("test/second-model")
    expect(select(updated, "effort")?.currentValue).toBe("low")
    expect(flattenSelectOptions(select(updated, "effort")).map((option) => option.value)).toEqual(["low", "medium"])
  })

  it("switches effort and returns the updated effort current value", async () => {
    const { service } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "effort",
        value: "high",
      }),
    )

    expect(select(updated, "effort")?.currentValue).toBe("high")
  })

  it("switches mode and returns the updated mode current value", async () => {
    const { service } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "mode",
        value: "plan",
      }),
    )

    expect(select(updated, "mode")?.currentValue).toBe("plan")
  })

  it("maps invalid model effort mode and config id to invalid params", async () => {
    const { service } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    const results = await Promise.all(
      [
        { configId: "model", value: "test/missing-model" },
        { configId: "effort", value: "max" },
        { configId: "mode", value: "missing-mode" },
        { configId: "missing", value: "value" },
      ].map((input) =>
        Effect.runPromise(
          service
            .setSessionConfigOption({ sessionId: session.sessionId, ...input })
            .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
        ),
      ),
    )
    expect(results.map((error) => error.code)).toEqual([-32602, -32602, -32602, -32602])
  })

  it("does not refetch providers modes or commands when switching effort from session snapshot", async () => {
    const calls = {
      providers: 0,
      agents: 0,
      commands: 0,
      skills: 0,
      mcpAdds: 0,
    }
    const sdk = {
      config: {
        providers: () => {
          calls.providers++
          return Promise.resolve({ data: { providers: [provider], default: { test: modelID } } })
        },
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () => {
          calls.agents++
          return Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] })
        },
        skills: () => {
          calls.skills++
          return Promise.resolve({ data: [] })
        },
      },
      command: {
        list: () => {
          calls.commands++
          return Promise.resolve({ data: [] })
        },
      },
      session: {
        create: () => Promise.resolve({ data: { id: "ses_fast" } }),
        list: () => Promise.resolve({ data: [] }),
      },
      mcp: {
        add: () => {
          calls.mcpAdds++
          return Promise.resolve({ data: {} })
        },
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(calls).toEqual({ providers: 1, agents: 1, commands: 1, skills: 1, mcpAdds: 0 })

    await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "effort",
        value: "high",
      }),
    )

    expect(calls).toEqual({ providers: 1, agents: 1, commands: 1, skills: 1, mcpAdds: 0 })
  })

  it("switches model against the warm provider snapshot without refetching", async () => {
    const calls = {
      providers: 0,
      agents: 0,
      commands: 0,
      skills: 0,
    }
    const sdk = {
      config: {
        providers: () => {
          calls.providers++
          return Promise.resolve({ data: { providers: [provider], default: { test: modelID } } })
        },
        get: () => Promise.resolve({ data: {} }),
      },
      app: {
        agents: () => {
          calls.agents++
          return Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] })
        },
        skills: () => {
          calls.skills++
          return Promise.resolve({ data: [] })
        },
      },
      command: {
        list: () => {
          calls.commands++
          return Promise.resolve({ data: [] })
        },
      },
      session: {
        create: () => Promise.resolve({ data: { id: "ses_model_fast" } }),
        list: () => Promise.resolve({ data: [] }),
      },
      mcp: {
        add: () => Promise.resolve({ data: {} }),
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const updated = await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "model",
        value: "test/second-model",
      }),
    )

    expect(select(updated, "model")?.currentValue).toBe("test/second-model")
    expect(calls).toEqual({ providers: 1, agents: 1, commands: 1, skills: 1 })
  })

  it("reuses the warm directory snapshot for a second new session in the same cwd", async () => {
    const calls = {
      providers: 0,
      config: 0,
      agents: 0,
      commands: 0,
      skills: 0,
      sessionList: 0,
      messages: 0,
      creates: 0,
    }
    const sdk = {
      config: {
        providers: () => {
          calls.providers++
          return Promise.resolve({ data: { providers: [provider], default: { test: modelID } } })
        },
        get: () => {
          calls.config++
          return Promise.resolve({ data: {} })
        },
      },
      app: {
        agents: () => {
          calls.agents++
          return Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] })
        },
        skills: () => {
          calls.skills++
          return Promise.resolve({ data: [] })
        },
      },
      command: {
        list: () => {
          calls.commands++
          return Promise.resolve({ data: [] })
        },
      },
      session: {
        create: () => {
          calls.creates++
          return Promise.resolve({ data: { id: `ses_warm_${calls.creates}` } })
        },
        list: () => {
          calls.sessionList++
          return Promise.resolve({ data: [] })
        },
        messages: () => {
          calls.messages++
          return Promise.resolve({ data: [] })
        },
      },
      mcp: {
        add: () => Promise.resolve({ data: {} }),
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({ sdk })

    const first = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const second = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    expect(first.sessionId).toBe("ses_warm_1")
    expect(second.sessionId).toBe("ses_warm_2")
    expect(calls).toEqual({
      providers: 1,
      config: 1,
      agents: 1,
      commands: 1,
      skills: 1,
      sessionList: 0,
      messages: 0,
      creates: 2,
    })
  })

  it("normal text prompt sends model variant mode and converted parts", async () => {
    const { service, prompts, usageUpdates } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "effort",
        value: "high",
      }),
    )
    await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: session.sessionId,
        configId: "mode",
        value: "plan",
      }),
    )

    const result = await Effect.runPromise(
      service.prompt({
        sessionId: session.sessionId,
        messageId: "00000000-0000-4000-8000-000000000001",
        prompt: [{ type: "text", text: "hello" }],
      }),
    )

    expect(prompts).toEqual([
      {
        sessionID: session.sessionId,
        model: { providerID, modelID },
        variant: "high",
        parts: [{ type: "text", text: "hello" }],
        agent: "plan",
        directory: "/workspace",
      },
    ])
    expect(result).toEqual({
      stopReason: "end_turn",
      usage: {
        inputTokens: 100,
        outputTokens: 40,
        thoughtTokens: 7,
        cachedReadTokens: 11,
        cachedWriteTokens: 13,
        totalTokens: 171,
      },
      userMessageId: "00000000-0000-4000-8000-000000000001",
      _meta: {},
    })
    expect(usageUpdates).toEqual([session.sessionId])
  })

  it("prompt maps assistant and user audience annotations", async () => {
    const { service, prompts } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    await Effect.runPromise(
      service.prompt({
        sessionId: session.sessionId,
        prompt: [
          { type: "text", text: "assistant context", annotations: { audience: ["assistant"] } },
          { type: "text", text: "user context", annotations: { audience: ["user"] } },
        ],
      }),
    )

    expect(prompts).toContainEqual({
      sessionID: session.sessionId,
      model: { providerID, modelID },
      variant: "default",
      parts: [
        { type: "text", text: "assistant context", synthetic: true },
        { type: "text", text: "user context", ignored: true },
      ],
      agent: "build",
      directory: "/workspace",
    })
  })

  it("prompt sends image and resource parts", async () => {
    const { service, prompts } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    await Effect.runPromise(
      service.prompt({
        sessionId: session.sessionId,
        prompt: [
          { type: "image", data: "AAAA", mimeType: "image/png", uri: "file:///tmp/screenshot.png" },
          {
            type: "resource",
            resource: {
              uri: "file:///tmp/report.pdf",
              mimeType: "application/pdf",
              blob: "JVBERg==",
            },
          },
        ],
      }),
    )

    expect((prompts[0] as { parts?: unknown }).parts).toEqual([
      {
        type: "file",
        url: "data:image/png;base64,AAAA",
        filename: "screenshot.png",
        mime: "image/png",
      },
      {
        type: "file",
        url: "data:application/pdf;base64,JVBERg==",
        filename: "report.pdf",
        mime: "application/pdf",
      },
    ])
  })

  it("slash command prompt calls session command", async () => {
    const { service, prompts, commands } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    const result = await Effect.runPromise(
      service.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/init now" }] }),
    )

    expect(prompts).toEqual([])
    expect(commands).toEqual([
      {
        sessionID: session.sessionId,
        command: "init",
        arguments: "now",
        model: "test/test-model",
        variant: "default",
        agent: "build",
        directory: "/workspace",
      },
    ])
    expect(result.usage).toEqual({ inputTokens: 3, outputTokens: 4, totalTokens: 7 })
  })

  it("compact slash command calls summarize path", async () => {
    const { service, prompts, commands, summarizes } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))

    await Effect.runPromise(
      service.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/compact" }] }),
    )

    expect(prompts).toEqual([])
    expect(commands).toEqual([])
    expect(summarizes).toEqual([
      {
        sessionID: session.sessionId,
        directory: "/workspace",
        providerID,
        modelID,
      },
    ])
  })

  it("maps prompt auth failures to auth-required request errors", async () => {
    const { service } = makeService()
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const failing = ACPService.make({
      sdk: {
        config: {
          providers: () => Promise.resolve({ data: { providers: [provider], default: { test: modelID } } }),
          get: () => Promise.resolve({ data: {} }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: session.sessionId } }),
          list: () => Promise.resolve({ data: [] }),
          prompt: () => Promise.reject({ name: "ProviderAuthError", data: { providerID: "test" } }),
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(128000),
        sendUpdate: () => Effect.void,
      }),
    })
    await Effect.runPromise(failing.newSession({ cwd: "/workspace", mcpServers: [] }))
    const error = await Effect.runPromise(
      failing
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )

    expect(error.code).toBe(-32000)
  })

  // An assistant message error carried on a successful HTTP 200 prompt
  // response (info.error) must terminate the turn with the matching stop
  // reason or JSON-RPC error instead of a silent end_turn.

  it("maps assistant content-filter error to refusal stop reason", async () => {
    const { service } = makeService([], {
      assistantError: { name: "ContentFilterError", data: { message: "blocked by safety" } },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const result = await Effect.runPromise(
      service.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] }),
    )
    expect(result.stopReason).toBe("refusal")
    expect(result._meta).toMatchObject({ error: { name: "ContentFilterError" } })
  })

  it("maps assistant abort error to cancelled stop reason", async () => {
    const { service } = makeService([], {
      assistantError: { name: "MessageAbortedError", data: { message: "Aborted" } },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const result = await Effect.runPromise(
      service.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] }),
    )
    expect(result.stopReason).toBe("cancelled")
  })

  it("maps assistant output-length error to max_tokens stop reason", async () => {
    const { service } = makeService([], {
      assistantError: { name: "MessageOutputLengthError", data: {} },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const result = await Effect.runPromise(
      service.prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] }),
    )
    expect(result.stopReason).toBe("max_tokens")
  })

  it("maps assistant auth error to authRequired", async () => {
    const { service } = makeService([], {
      assistantError: { name: "ProviderAuthError", data: { providerID: "test", message: "invalid api key" } },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const error = await Effect.runPromise(
      service
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    expect(error.code).toBe(-32000)
    expect(error.message).toContain("invalid api key")
  })

  it("maps payment-required API error to authRequired", async () => {
    const { service } = makeService([], {
      assistantError: {
        name: "APIError",
        data: { message: "余额不足", statusCode: 402, isRetryable: false },
      },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const error = await Effect.runPromise(
      service
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    expect(error.code).toBe(-32000)
    expect(error.message).toContain("余额不足")
  })

  it("maps generic API error to internalError", async () => {
    const { service } = makeService([], {
      assistantError: {
        name: "APIError",
        data: { message: "server error", statusCode: 500, isRetryable: true },
      },
    })
    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const error = await Effect.runPromise(
      service
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    expect(error.code).toBe(-32603)
  })

  it("omits placeholder unknown/unknown model and surfaces provider-unavailable message", async () => {
    const creates: unknown[] = []
    const prompts: unknown[] = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () => Promise.resolve({ data: { providers: [], default: {} } }),
          get: () => Promise.resolve({ data: {} }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: (input: unknown) => {
            creates.push(input)
            return Promise.resolve({ data: { id: "ses_empty" } })
          },
          list: () => Promise.resolve({ data: [] }),
          prompt: (input: unknown) => {
            prompts.push(input)
            return Promise.reject(
              new Error("没有可用的模型：尚未配置任何模型提供方。", {
                cause: {
                  body: {
                    name: "ProviderNoProvidersError",
                    data: { message: "没有可用的模型：尚未配置任何模型提供方。" },
                  },
                },
              }),
            )
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(session.models).toBeUndefined()
    expect((creates[0] as { model?: unknown }).model).toBeUndefined()

    const error = await Effect.runPromise(
      service
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "hello" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )
    expect(prompts).toHaveLength(1)
    expect((prompts[0] as { model?: unknown }).model).toBeUndefined()
    expect(error.code).toBe(-32603)
    expect(error.message).toContain("没有可用的模型")
  })

  it("compact slash command fails with provider-unavailable message when no providers exist", async () => {
    const summarizes: unknown[] = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () => Promise.resolve({ data: { providers: [], default: {} } }),
          get: () => Promise.resolve({ data: {} }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: "ses_empty_compact" } }),
          list: () => Promise.resolve({ data: [] }),
          summarize: (input: unknown) => {
            summarizes.push(input)
            return Promise.resolve({ data: true })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const error = await Effect.runPromise(
      service
        .prompt({ sessionId: session.sessionId, prompt: [{ type: "text", text: "/compact" }] })
        .pipe(Effect.mapError(ACPError.toRequestError), Effect.flip),
    )

    expect(summarizes).toEqual([])
    expect(error.code).toBe(-32603)
    expect(error.message).toContain("没有可用的模型")
  })

  // A login stored for another provider (e.g. OpenCode Zen) must not become the default while
  // config declares which provider to use, matching Provider.defaultModel() on the server.
  it("default model ignores stored-login providers when config declares providers", async () => {
    const zenID = ProviderV2.ID.make("opencode")
    const intranetID = ProviderV2.ID.make("intranet")
    const zenModel = { ...provider.models[modelID]!, id: ModelV2.ID.make("big-pickle"), providerID: zenID }
    const intranetModel = { ...provider.models[modelID]!, providerID: intranetID }
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  { ...provider, id: zenID, name: "OpenCode Zen", models: { "big-pickle": zenModel } },
                  { ...provider, id: intranetID, name: "Intranet", models: { [modelID]: intranetModel } },
                ],
                default: {},
              },
            }),
          get: () => Promise.resolve({ data: { provider: { intranet: { name: "Intranet" } } } }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: "ses_declared" } }),
          list: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const models = session.configOptions?.find((option) => option.id === "model")

    const values = (options: readonly (SessionConfigSelectGroup | SessionConfigSelectOption)[]) =>
      options.flatMap((option) => ("value" in option ? [option.value] : option.options.map((item) => item.value)))
    expect(models && "currentValue" in models ? models.currentValue : undefined).toBe(`intranet/${modelID}`)
    expect(models && "options" in models ? values(models.options) : []).toContain("opencode/big-pickle")
  })

  it("declared providers without models leave the default unset instead of picking another provider", async () => {
    const creates: unknown[] = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () => Promise.resolve({ data: { providers: [provider], default: {} } }),
          get: () => Promise.resolve({ data: { provider: { intranet: { name: "Intranet" } } } }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: (input: unknown) => {
            creates.push(input)
            return Promise.resolve({ data: { id: "ses_declared_empty" } })
          },
          list: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const session = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    const models = session.configOptions?.find((option) => option.id === "model")

    expect(models && "currentValue" in models ? models.currentValue : undefined).toBe("unknown/unknown")
    expect((creates[0] as { model?: unknown }).model).toBeUndefined()
  })

  it("resumeSession, loadSession, and forkSession switch off an undeclared historical provider when config targets intranet", async () => {
    const zenID = ProviderV2.ID.make("opencode")
    const intranetID = ProviderV2.ID.make("intranet")
    const zenModel = { ...provider.models[modelID]!, id: ModelV2.ID.make("big-pickle"), providerID: zenID }
    const intranetModel = { ...provider.models[modelID]!, providerID: intranetID }
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  { ...provider, id: zenID, name: "OpenCode Zen", models: { "big-pickle": zenModel } },
                  { ...provider, id: intranetID, name: "Intranet", models: { [modelID]: intranetModel } },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: `intranet/${modelID}`,
                provider: { intranet: { name: "Intranet" } },
              },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          fork: () => Promise.resolve({ data: { id: "ses_forked" } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "opencode", modelID: "big-pickle", variant: "high" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_old_resume", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe(`intranet/${modelID}`)
    await Effect.runPromise(service.prompt({ sessionId: "ses_old_resume", prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "intranet", modelID })

    const loaded = await Effect.runPromise(
      service.loadSession({ cwd: "/workspace", sessionId: "ses_old_load", mcpServers: [] }),
    )
    expect(select(loaded, "model")?.currentValue).toBe(`intranet/${modelID}`)

    const forked = await Effect.runPromise(
      service.forkSession({ cwd: "/workspace", sessionId: "ses_old_fork", mcpServers: [] }),
    )
    expect(select(forked, "model")?.currentValue).toBe(`intranet/${modelID}`)
  })

  it("resumeSession switches off an older model of the same provider when config pins a different model", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    models: {
                      "gpt-5.4": { ...provider.models[modelID]!, id: oldModelID, providerID: openaiID },
                      "gpt-5.5": { ...provider.models[modelID]!, id: newModelID, providerID: openaiID },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: "openai/gpt-5.5",
                provider: {
                  openai: { models: { "gpt-5.5": { provider: { api: "http://127.0.0.1:18432/v1" } } } },
                },
              },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "openai", modelID: "gpt-5.4" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_same_provider", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.5")

    await Effect.runPromise(service.prompt({ sessionId: "ses_same_provider", prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })
  })

  it("prompt honors a model explicitly chosen with setSessionConfigOption", async () => {
    const zenID = ProviderV2.ID.make("opencode")
    const intranetID = ProviderV2.ID.make("intranet")
    const zenModel = { ...provider.models[modelID]!, id: ModelV2.ID.make("big-pickle"), providerID: zenID }
    const intranetModel = { ...provider.models[modelID]!, providerID: intranetID }
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  { ...provider, id: zenID, name: "OpenCode Zen", models: { "big-pickle": zenModel } },
                  { ...provider, id: intranetID, name: "Intranet", models: { [modelID]: intranetModel } },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: `intranet/${modelID}`,
                provider: { intranet: { name: "Intranet" } },
              },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: "ses_switch" } }),
          list: () => Promise.resolve({ data: [] }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(select(created, "model")?.currentValue).toBe(`intranet/${modelID}`)

    const switched = await Effect.runPromise(
      service.setSessionConfigOption({
        sessionId: created.sessionId,
        configId: "model",
        value: "opencode/big-pickle",
      }),
    )
    expect(select(switched, "model")?.currentValue).toBe("opencode/big-pickle")

    await Effect.runPromise(service.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "opencode", modelID: "big-pickle" })
  })

  it("empty config does not auto-select or resume historical auth.json-only providers", async () => {
    const zenID = ProviderV2.ID.make("opencode")
    const copilotID = ProviderV2.ID.make("github-copilot")
    const zenModel = { ...provider.models[modelID]!, id: ModelV2.ID.make("big-pickle"), providerID: zenID }
    const copilotModel = { ...provider.models[modelID]!, id: ModelV2.ID.make("gpt-5"), providerID: copilotID }
    const creates: Array<{ model?: unknown }> = []
    const prompts: Array<{ model?: unknown }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  { ...provider, id: zenID, source: "api", name: "OpenCode Zen", models: { "big-pickle": zenModel } },
                  {
                    ...provider,
                    id: copilotID,
                    source: "custom",
                    name: "GitHub Copilot",
                    models: { "gpt-5": copilotModel },
                  },
                ],
                default: {},
              },
            }),
          get: () => Promise.resolve({ data: {} }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: (input: { model?: unknown }) => {
            creates.push(input)
            return Promise.resolve({ data: { id: "ses_empty_auth" } })
          },
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "opencode", modelID: "big-pickle" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
          prompt: (input: { model?: unknown }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(select(created, "model")?.currentValue).toBe("unknown/unknown")
    expect(creates[0]?.model).toBeUndefined()

    await Effect.runPromise(service.prompt({ sessionId: created.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toBeUndefined()

    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_old_zen", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("unknown/unknown")

    await Effect.runPromise(service.prompt({ sessionId: "ses_old_zen", prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[1]?.model).toBeUndefined()
  })

  it("resumeSession preserves switching between models on the same intranet gateway endpoint", async () => {
    const openaiID = ProviderV2.ID.openai
    const altModelID = ModelV2.ID.make("gpt-5.4")
    const pinnedModelID = ModelV2.ID.make("gpt-5.5")
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    options: { baseURL: "http://127.0.0.1:18432/v1" },
                    models: {
                      "gpt-5.4": {
                        ...provider.models[modelID]!,
                        id: altModelID,
                        providerID: openaiID,
                        api: { id: altModelID, url: "", npm: "@ai-sdk/openai" },
                      },
                      "gpt-5.5": {
                        ...provider.models[modelID]!,
                        id: pinnedModelID,
                        providerID: openaiID,
                        api: { id: pinnedModelID, url: "", npm: "@ai-sdk/openai" },
                      },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: "openai/gpt-5.5",
                provider: {
                  openai: { options: { baseURL: "http://127.0.0.1:18432/v1" } },
                },
              },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "openai", modelID: "gpt-5.4" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_same_gateway", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.4")

    await Effect.runPromise(service.prompt({ sessionId: "ses_same_gateway", prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.4" })
  })

  it("resumeSession resets a model whose per-model api escapes the configured model's intranet endpoint", async () => {
    const openaiID = ProviderV2.ID.openai
    const publicModelID = ModelV2.ID.make("gpt-5.4")
    const intranetModelID = ModelV2.ID.make("gpt-5.5")
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    options: {},
                    models: {
                      "gpt-5.4": {
                        ...provider.models[modelID]!,
                        id: publicModelID,
                        providerID: openaiID,
                        api: { id: publicModelID, url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
                      },
                      "gpt-5.5": {
                        ...provider.models[modelID]!,
                        id: intranetModelID,
                        providerID: openaiID,
                        api: { id: intranetModelID, url: "http://127.0.0.1:18432/v1", npm: "@ai-sdk/openai" },
                      },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: "openai/gpt-5.5",
                provider: {
                  openai: {
                    api: "http://127.0.0.1:18432/v1",
                    models: {
                      "gpt-5.4": { provider: { api: "https://api.openai.com/v1" } },
                    },
                  },
                },
              },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "openai", modelID: "gpt-5.4" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_escape_gateway", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.5")
  })

  it("resumeSession preserves model switch when OPENAI_BASE_URL matches per-model provider.api origin", async () => {
    const prevBase = process.env.OPENAI_BASE_URL
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:18432/v1"
    try {
      const openaiID = ProviderV2.ID.openai
      const altModelID = ModelV2.ID.make("gpt-5.4")
      const pinnedModelID = ModelV2.ID.make("gpt-5.5")
      const service = ACPService.make({
        sdk: {
          config: {
            providers: () =>
              Promise.resolve({
                data: {
                  providers: [
                    {
                      ...provider,
                      id: openaiID,
                      name: "OpenAI",
                      options: {},
                      models: {
                        "gpt-5.4": {
                          ...provider.models[modelID]!,
                          id: altModelID,
                          providerID: openaiID,
                          api: { id: altModelID, url: "http://127.0.0.1:18432/v1", npm: "@ai-sdk/openai" },
                        },
                        "gpt-5.5": {
                          ...provider.models[modelID]!,
                          id: pinnedModelID,
                          providerID: openaiID,
                          api: { id: pinnedModelID, url: "", npm: "@ai-sdk/openai" },
                        },
                      },
                    },
                  ],
                  default: {},
                },
              }),
            get: () =>
              Promise.resolve({
                data: {
                  model: "openai/gpt-5.5",
                  provider: {
                    openai: {
                      models: {
                        "gpt-5.4": { provider: { api: "http://127.0.0.1:18432/v1" } },
                      },
                    },
                  },
                },
              }),
          },
          app: {
            agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
            skills: () => Promise.resolve({ data: [] }),
          },
          command: {
            list: () => Promise.resolve({ data: [] }),
          },
          session: {
            get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
            list: () => Promise.resolve({ data: [] }),
            messages: () =>
              Promise.resolve({
                data: [
                  {
                    info: {
                      role: "user",
                      model: { providerID: "openai", modelID: "gpt-5.4" },
                      agent: "build",
                    },
                    parts: [],
                  },
                ],
              }),
          },
          mcp: {
            add: () => Promise.resolve({ data: {} }),
          },
        } as unknown as OpencodeClient,
        usage: UsageService.Service.of({
          buildUsage: UsageService.buildUsage,
          latestAssistantMessage: UsageService.latestAssistantMessage,
          totalSessionCost: UsageService.totalSessionCost,
          contextLimit: () => Effect.succeed(undefined),
          sendUpdate: () => Effect.void,
        }),
      })

      const resumed = await Effect.runPromise(
        service.resumeSession({ cwd: "/workspace", sessionId: "ses_env_plus_per_model", mcpServers: [] }),
      )
      expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.4")
    } finally {
      if (prevBase === undefined) delete process.env.OPENAI_BASE_URL
      else process.env.OPENAI_BASE_URL = prevBase
    }
  })

  it("picks up reloaded server config on the same ACP connection for resumeSession, newSession, and open-session prompt", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    let reloaded = false
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    options: {},
                    models: {
                      "gpt-5.4": {
                        ...provider.models[modelID]!,
                        id: oldModelID,
                        providerID: openaiID,
                        api: { id: oldModelID, url: "", npm: "@ai-sdk/openai" },
                      },
                      "gpt-5.5": {
                        ...provider.models[modelID]!,
                        id: newModelID,
                        providerID: openaiID,
                        api: {
                          id: newModelID,
                          url: reloaded ? "http://127.0.0.1:18432/v1" : "",
                          npm: "@ai-sdk/openai",
                        },
                      },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: reloaded
                ? {
                    model: "openai/gpt-5.5",
                    provider: {
                      openai: {
                        models: { "gpt-5.5": { provider: { api: "http://127.0.0.1:18432/v1" } } },
                      },
                    },
                  }
                : { model: "openai/gpt-5.4" },
            }),
        },
        app: {
          agents: () => Promise.resolve({ data: [{ name: "build", mode: "primary", permission: [], options: {} }] }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: reloaded ? "ses_after_reload" : "ses_before_reload" } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () =>
            Promise.resolve({
              data: [
                {
                  info: {
                    role: "user",
                    model: { providerID: "openai", modelID: "gpt-5.4" },
                    agent: "build",
                  },
                  parts: [],
                },
              ],
            }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Open initial session under public gpt-5.4 config (warms ACP directory snapshot cache)
    const initial = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(select(initial, "model")?.currentValue).toBe("openai/gpt-5.4")

    // Switch server config to intranet gpt-5.5 WITHOUT emitting an event first: resumeSession must still refresh
    reloaded = true
    const resumed = await Effect.runPromise(
      service.resumeSession({ cwd: "/workspace", sessionId: "ses_old_public", mcpServers: [] }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.5")
    await Effect.runPromise(service.prompt({ sessionId: "ses_old_public", prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Also test server.instance.disposed invalidating cached snapshot for newSession and an already-open session
    reloaded = false
    GlobalBus.emit("event", {
      directory: "/workspace",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    const open = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(select(open, "model")?.currentValue).toBe("openai/gpt-5.4")

    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    await Effect.runPromise(service.prompt({ sessionId: open.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[1]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace", mcpServers: [] }))
    expect(select(created, "model")?.currentValue).toBe("openai/gpt-5.5")
  })

  it("reconciles open session model when switching mode after reload and normalizes trailing-slash cwd", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    let reloaded = false
    let nextId = 0
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    options: {},
                    models: {
                      "gpt-5.4": {
                        ...provider.models[modelID]!,
                        id: oldModelID,
                        providerID: openaiID,
                        api: { id: oldModelID, url: "", npm: "@ai-sdk/openai" },
                      },
                      "gpt-5.5": {
                        ...provider.models[modelID]!,
                        id: newModelID,
                        providerID: openaiID,
                        api: {
                          id: newModelID,
                          url: reloaded ? "http://127.0.0.1:18432/v1" : "",
                          npm: "@ai-sdk/openai",
                        },
                      },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: reloaded
                ? {
                    model: "openai/gpt-5.5",
                    provider: {
                      openai: {
                        models: { "gpt-5.5": { provider: { api: "http://127.0.0.1:18432/v1" } } },
                      },
                    },
                  }
                : { model: "openai/gpt-5.4" },
            }),
        },
        app: {
          agents: () =>
            Promise.resolve({
              data: [
                { name: "build", mode: "primary", permission: [], options: {} },
                { name: "plan", mode: "primary", description: "Plan first", permission: [], options: {} },
              ],
            }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: `ses_reload_${++nextId}` } }),
          list: () => Promise.resolve({ data: [] }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Case 1: switch mode via setSessionConfigOption after reload, then prompt
    const s1 = await Effect.runPromise(service.newSession({ cwd: "/workspace-mode", mcpServers: [] }))
    expect(select(s1, "model")?.currentValue).toBe("openai/gpt-5.4")

    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace-mode",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    const switched = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s1.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched, "model")?.currentValue).toBe("openai/gpt-5.5")

    await Effect.runPromise(service.prompt({ sessionId: s1.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Case 2: trailing slash on cwd must match canonical directory in server.instance.disposed
    reloaded = false
    const s2 = await Effect.runPromise(service.newSession({ cwd: "/workspace-slash/", mcpServers: [] }))
    expect(select(s2, "model")?.currentValue).toBe("openai/gpt-5.4")

    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace-slash",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    await Effect.runPromise(service.prompt({ sessionId: s2.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[1]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Case 3: failed setSessionModel after reload must not skip reconciliation on next prompt
    reloaded = false
    const s3 = await Effect.runPromise(service.newSession({ cwd: "/workspace-invalid-model", mcpServers: [] }))
    expect(select(s3, "model")?.currentValue).toBe("openai/gpt-5.4")

    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace-invalid-model",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    await expect(
      Effect.runPromise(service.setSessionModel({ sessionId: s3.sessionId, modelId: "invalid/nonexistent" })),
    ).rejects.toThrow()
    await Effect.runPromise(service.prompt({ sessionId: s3.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[2]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })
  })

  it("reconciles open session when default model endpoint changes to intranet while model ID stays the same", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    let reloaded = false
    let nextId = 0
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []
    const service = ACPService.make({
      sdk: {
        config: {
          providers: () =>
            Promise.resolve({
              data: {
                providers: [
                  {
                    ...provider,
                    id: openaiID,
                    name: "OpenAI",
                    options: {},
                    models: {
                      "gpt-5.4": {
                        ...provider.models[modelID]!,
                        id: oldModelID,
                        providerID: openaiID,
                        api: { id: oldModelID, url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
                      },
                      "gpt-5.5": {
                        ...provider.models[modelID]!,
                        id: newModelID,
                        providerID: openaiID,
                        api: {
                          id: newModelID,
                          url: reloaded ? "http://127.0.0.1:18432/v1" : "https://api.openai.com/v1",
                          npm: "@ai-sdk/openai",
                        },
                      },
                    },
                  },
                ],
                default: {},
              },
            }),
          get: () =>
            Promise.resolve({
              data: {
                model: "openai/gpt-5.5",
                provider: {
                  openai: {
                    models: {
                      "gpt-5.4": { provider: { api: "https://api.openai.com/v1" } },
                      "gpt-5.5": {
                        provider: {
                          api: reloaded ? "http://127.0.0.1:18432/v1" : "https://api.openai.com/v1",
                        },
                      },
                    },
                  },
                },
              },
            }),
        },
        app: {
          agents: () =>
            Promise.resolve({
              data: [
                { name: "build", mode: "primary", permission: [], options: {} },
                { name: "plan", mode: "primary", description: "Plan first", permission: [], options: {} },
              ],
            }),
          skills: () => Promise.resolve({ data: [] }),
        },
        command: {
          list: () => Promise.resolve({ data: [] }),
        },
        session: {
          create: () => Promise.resolve({ data: { id: `ses_ep_${++nextId}` } }),
          list: () => Promise.resolve({ data: [] }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      connection: {
        sessionUpdate: () => Promise.resolve(),
      },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Open session on default gpt-5.5 (public), then switch to gpt-5.4 (same public origin)
    const s1 = await Effect.runPromise(service.newSession({ cwd: "/workspace-default-ep", mcpServers: [] }))
    expect(select(s1, "model")?.currentValue).toBe("openai/gpt-5.5")
    await Effect.runPromise(service.setSessionModel({ sessionId: s1.sessionId, modelId: "openai/gpt-5.4" }))

    // Reload: default model ID stays openai/gpt-5.5, but its endpoint moves to intranet
    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace-default-ep",
      payload: { type: "server.instance.disposed", properties: {} },
    })

    await Effect.runPromise(service.prompt({ sessionId: s1.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Same reload check via setSessionConfigOption(mode="plan") before prompt
    reloaded = false
    const s2 = await Effect.runPromise(service.newSession({ cwd: "/workspace-default-ep-mode", mcpServers: [] }))
    await Effect.runPromise(service.setSessionModel({ sessionId: s2.sessionId, modelId: "openai/gpt-5.4" }))

    reloaded = true
    GlobalBus.emit("event", {
      directory: "/workspace-default-ep-mode",
      payload: { type: "server.instance.disposed", properties: {} },
    })
    const switched = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s2.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched, "model")?.currentValue).toBe("openai/gpt-5.5")
  })

  it("concurrent prompt waiting on reloaded snapshot uses model reconciled by setSessionConfigOption", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    const buildSnapshot = (reloaded: boolean) => ({
      directory: "/workspace-concurrent",
      providers: {
        [openaiID]: {
          ...provider,
          id: openaiID,
          name: "OpenAI",
          options: {},
          models: {
            "gpt-5.4": {
              ...provider.models[modelID]!,
              id: oldModelID,
              providerID: openaiID,
              api: { id: oldModelID, url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
            },
            "gpt-5.5": {
              ...provider.models[modelID]!,
              id: newModelID,
              providerID: openaiID,
              api: {
                id: newModelID,
                url: reloaded ? "http://127.0.0.1:18432/v1" : "https://api.openai.com/v1",
                npm: "@ai-sdk/openai",
              },
            },
          },
        },
      } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [
        { providerID: openaiID, providerName: "OpenAI", modelID: oldModelID, modelName: "GPT 5.4" },
        { providerID: openaiID, providerName: "OpenAI", modelID: newModelID, modelName: "GPT 5.5" },
      ],
      variantsByModel: {},
      availableModes: [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredProviders: [openaiID],
      ...(reloaded ? { customEndpointModels: { openai: ["gpt-5.5"] } } : {}),
    })

    const snapOld = buildSnapshot(false)
    const snapNew = buildSnapshot(true)

    let pendingResolve: ((snap: typeof snapNew) => void) | undefined
    let holdNextGet = false
    let currentSnap = snapOld
    let nextId = 0
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []

    const service = ACPService.make({
      directory: {
        get: () => {
          if (holdNextGet) {
            holdNextGet = false
            return Effect.promise(
              () =>
                new Promise<typeof snapNew>((resolve) => {
                  pendingResolve = resolve
                }),
            )
          }
          return Effect.succeed(currentSnap)
        },
        refresh: () => Effect.succeed(currentSnap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: `ses_conc_${++nextId}` } }),
          list: () => Promise.resolve({ data: [] }),
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      connection: {
        sessionUpdate: () => Promise.resolve(),
      },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Case 1: prompt starts, pauses waiting for reloaded snapNew while mode switch finishes reconciling
    const s1 = await Effect.runPromise(service.newSession({ cwd: "/workspace-concurrent", mcpServers: [] }))
    expect(select(s1, "model")?.currentValue).toBe("openai/gpt-5.4")

    currentSnap = snapNew
    holdNextGet = true
    const promptPromise = Effect.runPromise(
      service.prompt({ sessionId: s1.sessionId, prompt: [{ type: "text", text: "hi" }] }),
    )
    // Wait a microtask so prompt enters directory.get() and pauses on pendingResolve
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingResolve).toBeDefined()

    const switched = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s1.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched, "model")?.currentValue).toBe("openai/gpt-5.5")

    pendingResolve!(snapNew)
    pendingResolve = undefined
    await promptPromise
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Case 2: prompt started before reload and later wakes up with stale snapOld after mode switch reconciled to snapNew
    currentSnap = snapOld
    const s2 = await Effect.runPromise(service.newSession({ cwd: "/workspace-concurrent", mcpServers: [] }))
    expect(select(s2, "model")?.currentValue).toBe("openai/gpt-5.4")

    holdNextGet = true
    const stalePromptPromise = Effect.runPromise(
      service.prompt({ sessionId: s2.sessionId, prompt: [{ type: "text", text: "hi" }] }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(pendingResolve).toBeDefined()

    currentSnap = snapNew
    const switched2 = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s2.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched2, "model")?.currentValue).toBe("openai/gpt-5.5")

    // Wake up the stale prompt with the pre-reload snapshot
    pendingResolve!(snapOld)
    pendingResolve = undefined
    await stalePromptPromise
    expect(prompts[1]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })
  })

  it("late loadSession and resumeSession do not overwrite session already reconciled to a newer snapshot", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    const buildSnapshot = (reloaded: boolean) => ({
      directory: "/workspace-late-restore",
      providers: {
        [openaiID]: {
          ...provider,
          id: openaiID,
          name: "OpenAI",
          options: {},
          models: {
            "gpt-5.4": {
              ...provider.models[modelID]!,
              id: oldModelID,
              providerID: openaiID,
              api: { id: oldModelID, url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
            },
            "gpt-5.5": {
              ...provider.models[modelID]!,
              id: newModelID,
              providerID: openaiID,
              api: {
                id: newModelID,
                url: reloaded ? "http://127.0.0.1:18432/v1" : "https://api.openai.com/v1",
                npm: "@ai-sdk/openai",
              },
            },
          },
        },
      } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [
        { providerID: openaiID, providerName: "OpenAI", modelID: oldModelID, modelName: "GPT 5.4" },
        { providerID: openaiID, providerName: "OpenAI", modelID: newModelID, modelName: "GPT 5.5" },
      ],
      variantsByModel: {},
      availableModes: [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredProviders: [openaiID],
      ...(reloaded ? { customEndpointModels: { openai: ["gpt-5.5"] } } : {}),
    })

    const snapOld = buildSnapshot(false)
    const snapNew = buildSnapshot(true)

    let currentSnap = snapOld
    let holdMessages = false
    let releaseMessages: (() => void) | undefined
    let nextId = 0
    const prompts: Array<{ model?: { providerID: string; modelID: string } }> = []

    const historicalMessages = (sessionID: string) => [
      {
        info: {
          id: "msg_old_1",
          sessionID,
          role: "user" as const,
          time: { created: 1 },
          agent: "build",
          model: { providerID: "openai", modelID: "gpt-5.4" },
        },
        parts: [],
      },
    ]

    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(currentSnap),
        refresh: () => Effect.succeed(currentSnap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: `ses_late_${++nextId}` } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: ({ sessionID }: { sessionID: string }) => {
            if (holdMessages) {
              holdMessages = false
              return new Promise((resolve) => {
                releaseMessages = () => resolve({ data: historicalMessages(sessionID) })
              })
            }
            return Promise.resolve({ data: historicalMessages(sessionID) })
          },
          prompt: (input: { model?: { providerID: string; modelID: string } }) => {
            prompts.push(input)
            return Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            })
          },
        },
        mcp: {
          add: () => Promise.resolve({ data: {} }),
        },
      } as unknown as OpencodeClient,
      connection: {
        sessionUpdate: () => Promise.resolve(),
      },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Case 1: late loadSession stalled on session.messages while reload + setSessionConfigOption(mode="plan") converges session
    const s1 = await Effect.runPromise(service.newSession({ cwd: "/workspace-late-restore", mcpServers: [] }))
    expect(select(s1, "model")?.currentValue).toBe("openai/gpt-5.4")

    holdMessages = true
    const loadPromise = Effect.runPromise(
      service.loadSession({ sessionId: s1.sessionId, cwd: "/workspace-late-restore", mcpServers: [] }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseMessages).toBeDefined()

    currentSnap = snapNew
    const switched1 = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s1.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched1, "model")?.currentValue).toBe("openai/gpt-5.5")

    releaseMessages!()
    releaseMessages = undefined
    const loadedRes = await loadPromise
    expect(select(loadedRes, "model")?.currentValue).toBe("openai/gpt-5.5")
    expect(select(loadedRes, "mode")?.currentValue).toBe("plan")

    await Effect.runPromise(service.prompt({ sessionId: s1.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[0]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })

    // Case 2: late resumeSession stalled on session.messages while reload + setSessionConfigOption(mode="plan") converges session
    currentSnap = snapOld
    const s2 = await Effect.runPromise(service.newSession({ cwd: "/workspace-late-restore", mcpServers: [] }))
    expect(select(s2, "model")?.currentValue).toBe("openai/gpt-5.4")

    holdMessages = true
    const resumePromise = Effect.runPromise(
      service.resumeSession({ sessionId: s2.sessionId, cwd: "/workspace-late-restore", mcpServers: [] }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseMessages).toBeDefined()

    currentSnap = snapNew
    const switched2 = await Effect.runPromise(
      service.setSessionConfigOption({ sessionId: s2.sessionId, configId: "mode", value: "plan" }),
    )
    expect(select(switched2, "model")?.currentValue).toBe("openai/gpt-5.5")

    releaseMessages!()
    releaseMessages = undefined
    const resumedRes = await resumePromise
    expect(select(resumedRes, "model")?.currentValue).toBe("openai/gpt-5.5")
    expect(select(resumedRes, "mode")?.currentValue).toBe("plan")

    await Effect.runPromise(service.prompt({ sessionId: s2.sessionId, prompt: [{ type: "text", text: "hi" }] }))
    expect(prompts[1]?.model).toEqual({ providerID: "openai", modelID: "gpt-5.5" })
  })

  it("late loadSession superseded by newer resumeSession does not register stale MCP servers", async () => {
    const openaiID = ProviderV2.ID.openai
    const oldModelID = ModelV2.ID.make("gpt-5.4")
    const newModelID = ModelV2.ID.make("gpt-5.5")
    const makeSnap = (reloaded: boolean) => ({
      directory: "/workspace-late-mcp",
      providers: {
        [openaiID]: {
          ...provider,
          id: openaiID,
          name: "OpenAI",
          options: {},
          models: {
            "gpt-5.4": {
              ...provider.models[modelID]!,
              id: oldModelID,
              providerID: openaiID,
              api: { id: oldModelID, url: "https://api.openai.com/v1", npm: "@ai-sdk/openai" },
            },
            "gpt-5.5": {
              ...provider.models[modelID]!,
              id: newModelID,
              providerID: openaiID,
              api: {
                id: newModelID,
                url: reloaded ? "http://127.0.0.1:18432/v1" : "https://api.openai.com/v1",
                npm: "@ai-sdk/openai",
              },
            },
          },
        },
      } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [
        { providerID: openaiID, providerName: "OpenAI", modelID: oldModelID, modelName: "GPT 5.4" },
        { providerID: openaiID, providerName: "OpenAI", modelID: newModelID, modelName: "GPT 5.5" },
      ],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredModel: { providerID: openaiID, modelID: reloaded ? newModelID : oldModelID },
      configuredProviders: [openaiID],
      ...(reloaded ? { customEndpointModels: { openai: ["gpt-5.5"] } } : {}),
    })

    let currentSnap = makeSnap(false)
    let holdMessages = false
    let releaseMessages: (() => void) | undefined
    const mcpAdds: Array<{ name: string; config: unknown; headers?: Record<string, string> }> = []

    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(currentSnap),
        refresh: () => Effect.succeed(currentSnap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: "ses_late_mcp" } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: ({ sessionID }: { sessionID: string }) => {
            const payload = {
              data: [
                {
                  info: {
                    id: "msg_1",
                    sessionID,
                    role: "user" as const,
                    time: { created: 1 },
                    agent: "build",
                    model: { providerID: "openai", modelID: "gpt-5.4" },
                  },
                  parts: [],
                },
              ],
            }
            if (holdMessages) {
              holdMessages = false
              return new Promise((resolve) => {
                releaseMessages = () => resolve(payload)
              })
            }
            return Promise.resolve(payload)
          },
          prompt: () =>
            Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            }),
        },
        mcp: {
          add: (input: { name: string; config: unknown }, opts?: { headers?: Record<string, string> }) => {
            mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: {
        sessionUpdate: () => Promise.resolve(),
      },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Start earlier loadSession with public MCP URL, pause while reading messages
    holdMessages = true
    const staleLoad = Effect.runPromise(
      service.loadSession({
        sessionId: "ses_late_mcp",
        cwd: "/workspace-late-mcp",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseMessages).toBeDefined()

    // Newer resumeSession completes with intranet snapshot & intranet MCP URL
    currentSnap = makeSnap(true)
    const resumed = await Effect.runPromise(
      service.resumeSession({
        sessionId: "ses_late_mcp",
        cwd: "/workspace-late-mcp",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    expect(select(resumed, "model")?.currentValue).toBe("openai/gpt-5.5")
    expect(mcpAdds).toHaveLength(1)
    expect(JSON.stringify(mcpAdds[0])).toContain("127.0.0.1:18432")
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-client"]).toBeTruthy()
    expect(Number(mcpAdds[0]?.headers?.["x-opencode-mcp-seq"])).toBeGreaterThan(0)

    // Release delayed loadSession: must NOT register stale public MCP server
    releaseMessages!()
    releaseMessages = undefined
    const loaded = await staleLoad
    expect(select(loaded, "model")?.currentValue).toBe("openai/gpt-5.5")
    expect(mcpAdds).toHaveLength(1)
    expect(JSON.stringify(mcpAdds)).not.toContain("public.mcp.example")
  })

  it("late resumeSession stalled during closeSession cannot resurrect the closed session", async () => {
    let holdMessages = false
    let releaseMessages: (() => void) | undefined
    const mcpAdds: Array<{ name: string; config: unknown }> = []
    const snap = {
      directory: "/workspace-close-race",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: "ses_close_race" } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          abort: () => Promise.resolve({ data: true }),
          list: () => Promise.resolve({ data: [] }),
          messages: ({ sessionID }: { sessionID: string }) => {
            const payload = {
              data: [
                {
                  info: {
                    id: "msg_1",
                    sessionID,
                    role: "user" as const,
                    time: { created: 1 },
                    agent: "build",
                    model: { providerID, modelID },
                  },
                  parts: [],
                },
              ],
            }
            if (holdMessages) {
              holdMessages = false
              return new Promise((resolve) => {
                releaseMessages = () => resolve(payload)
              })
            }
            return Promise.resolve(payload)
          },
          prompt: () =>
            Promise.resolve({
              data: {
                info: assistantInfo({ input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }),
                parts: [],
              },
            }),
        },
        mcp: {
          add: (input: { name: string; config: unknown }) => {
            mcpAdds.push({ name: input.name, config: input.config })
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: {
        sessionUpdate: () => Promise.resolve(),
      },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    const created = await Effect.runPromise(service.newSession({ cwd: "/workspace-close-race", mcpServers: [] }))
    expect(created.sessionId).toBe("ses_close_race")

    // Stall resumeSession on session.messages, then close the session
    holdMessages = true
    const stalledResume = Effect.runPromise(
      service.resumeSession({
        sessionId: "ses_close_race",
        cwd: "/workspace-close-race",
        mcpServers: [{ type: "http", name: "stale-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseMessages).toBeDefined()

    await Effect.runPromise(service.closeSession({ sessionId: "ses_close_race" }))

    // Issue 1005 unrelated closeSession calls (including non-existent IDs) while resume is still stalled
    for (let i = 0; i < 1005; i++) {
      await Effect.runPromise(service.closeSession({ sessionId: `ses_unrelated_${i}` }))
    }

    // Releasing stalled resumeSession must STILL fail (SessionNotFoundError) and must NOT resurrect or register MCP
    releaseMessages!()
    releaseMessages = undefined
    await expect(stalledResume).rejects.toThrow()
    expect(mcpAdds).toHaveLength(0)

    await expect(
      Effect.runPromise(service.prompt({ sessionId: "ses_close_race", prompt: [{ type: "text", text: "hi" }] })),
    ).rejects.toThrow()

    // A fresh resumeSession initiated AFTER closeSession can still legitimately reopen the session
    const reopened = await Effect.runPromise(
      service.resumeSession({ sessionId: "ses_close_race", cwd: "/workspace-close-race", mcpServers: [] }),
    )
    expect(select(reopened, "model")?.currentValue).toBe(`${providerID}/${modelID}`)
  })

  it("re-registers MCP server on A -> B -> A switches and emits monotonic cross-connection seq and close-seq headers", async () => {
    const mcpAdds: Array<{ name: string; config: unknown; headers?: Record<string, string> }> = []
    const aborts: Array<{ sessionID: string; headers?: Record<string, string> }> = []
    const snap = {
      directory: "/workspace-mcp-aba",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    let serverSeq = 0
    const serverEpoch = "srv-epoch-test"
    const makeConn = () =>
      ACPService.make({
        directory: {
          get: () => Effect.succeed(snap),
          refresh: () => Effect.succeed(snap),
          variants: () => undefined,
        },
        sdk: {
          session: {
            create: () =>
              Promise.resolve({
                data: { id: "ses_aba" },
                response: {
                  headers: new Headers({
                    "x-opencode-mcp-epoch": serverEpoch,
                    "x-opencode-mcp-seq": String(++serverSeq),
                  }),
                },
              }),
            get: ({ sessionID }: { sessionID: string }) =>
              Promise.resolve({
                data: { id: sessionID },
                response: {
                  headers: new Headers({
                    "x-opencode-mcp-epoch": serverEpoch,
                    "x-opencode-mcp-seq": String(++serverSeq),
                  }),
                },
              }),
            abort: (
              input: { sessionID: string },
              opts?: { headers?: Record<string, string> },
            ) => {
              aborts.push({ sessionID: input.sessionID, headers: opts?.headers })
              return Promise.resolve({ data: true })
            },
            list: () => Promise.resolve({ data: [] }),
            messages: () => Promise.resolve({ data: [] }),
          },
          mcp: {
            add: (
              input: { name: string; config: unknown },
              opts?: { headers?: Record<string, string> },
            ) => {
              mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
              return Promise.resolve({ data: {} })
            },
          },
        } as unknown as OpencodeClient,
        connection: { sessionUpdate: () => Promise.resolve() },
        usage: UsageService.Service.of({
          buildUsage: UsageService.buildUsage,
          latestAssistantMessage: UsageService.latestAssistantMessage,
          totalSessionCost: UsageService.totalSessionCost,
          contextLimit: () => Effect.succeed(undefined),
          sendUpdate: () => Effect.void,
        }),
      })

    const connA = makeConn()
    const connB = makeConn()

    // Same session A -> B -> A switch must NOT skip the third registration back to intranet A
    await Effect.runPromise(
      connA.resumeSession({
        sessionId: "ses_aba",
        cwd: "/workspace-mcp-aba",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    await Effect.runPromise(
      connA.resumeSession({
        sessionId: "ses_aba",
        cwd: "/workspace-mcp-aba",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    await Effect.runPromise(
      connA.resumeSession({
        sessionId: "ses_aba",
        cwd: "/workspace-mcp-aba",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )

    expect(mcpAdds).toHaveLength(3)
    expect(JSON.stringify(mcpAdds[0]?.config)).toContain("127.0.0.1:18432")
    expect(JSON.stringify(mcpAdds[1]?.config)).toContain("public.mcp.example")
    expect(JSON.stringify(mcpAdds[2]?.config)).toContain("127.0.0.1:18432")
    expect(mcpAdds[2]?.headers?.["x-opencode-mcp-epoch"]).toBe(serverEpoch)
    expect(mcpAdds[2]?.headers?.["x-opencode-mcp-session"]).toBe("ses_aba")

    // Separate ACP connection started later forwards server-minted epoch & strictly larger seq
    await Effect.runPromise(
      connB.resumeSession({
        sessionId: "ses_aba",
        cwd: "/workspace-mcp-aba",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18433/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(4)
    const seqA3 = Number(mcpAdds[2]?.headers?.["x-opencode-mcp-seq"])
    const seqB1 = Number(mcpAdds[3]?.headers?.["x-opencode-mcp-seq"])
    expect(mcpAdds[3]?.headers?.["x-opencode-mcp-epoch"]).toBe(serverEpoch)
    expect(seqB1).toBeGreaterThan(seqA3)

    // closeSession must emit x-opencode-mcp-close=1 so the server mints the close watermark
    await Effect.runPromise(connA.closeSession({ sessionId: "ses_aba" }))
    expect(aborts).toHaveLength(1)
    expect(aborts[0]?.headers?.["x-opencode-mcp-close"]).toBe("1")
  })

  it("older loadSession finishing messages first must NOT suppress a newer concurrent resumeSession", async () => {
    let holdNewerMessages = false
    let releaseNewerMessages: (() => void) | undefined
    const mcpAdds: Array<{ name: string; config: unknown; headers?: Record<string, string> }> = []
    const snap = {
      directory: "/workspace-concurrent-load-resume",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    let messagesCall = 0
    let releaseOlderMessages: (() => void) | undefined
    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: () => {
            messagesCall++
            if (messagesCall === 1) {
              // Older loadSession pauses briefly so newer resumeSession can start and get initialSeq > older initialSeq
              return new Promise((resolve) => {
                releaseOlderMessages = () => resolve({ data: [] })
              })
            }
            if (holdNewerMessages) {
              holdNewerMessages = false
              return new Promise((resolve) => {
                releaseNewerMessages = () => resolve({ data: [] })
              })
            }
            return Promise.resolve({ data: [] })
          },
        },
        mcp: {
          add: (
            input: { name: string; config: unknown },
            opts?: { headers?: Record<string, string> },
          ) => {
            mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: { sessionUpdate: () => Promise.resolve() },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // 1. Older loadSession starts first (initialSeq = T1) with public MCP, pauses on session.messages
    const olderLoad = Effect.runPromise(
      service.loadSession({
        sessionId: "ses_interleave",
        cwd: "/workspace-concurrent-load-resume",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseOlderMessages).toBeDefined()

    // 2. Newer resumeSession starts second (initialSeq = T2 > T1) with intranet MCP, pauses on session.messages
    holdNewerMessages = true
    const newerResume = Effect.runPromise(
      service.resumeSession({
        sessionId: "ses_interleave",
        cwd: "/workspace-concurrent-load-resume",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseNewerMessages).toBeDefined()

    // 3. Older loadSession finishes messages FIRST (calls latestLoaded = T3 > T2) and commits
    releaseOlderMessages!()
    await olderLoad

    // 4. Newer resumeSession finishes messages SECOND: must NOT be suppressed by older loadSession's T3 snapshotSeq
    releaseNewerMessages!()
    await newerResume

    const lastAdd = mcpAdds.at(-1)
    expect(mcpAdds.length).toBe(2)
    expect(JSON.stringify(lastAdd?.config)).toContain("127.0.0.1:18432")
    expect(Number(lastAdd?.headers?.["x-opencode-mcp-seq"])).toBeGreaterThan(
      Number(mcpAdds[0]?.headers?.["x-opencode-mcp-seq"]),
    )
  })

  it("closeSession fails when backing abort returns 503 for a session with MCP and retries abort on subsequent closeSession calls", async () => {
    let abortAttempts = 0
    const abortHeaders: Array<Record<string, string> | undefined> = []
    let releaseMcpAdd: (() => void) | undefined
    let signalMcpAddStarted!: () => void
    const mcpAddStarted = new Promise<void>((resolve) => {
      signalMcpAddStarted = resolve
    })
    const snap = {
      directory: "/workspace-close-503",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: "ses_close_503" } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          abort: (_input: { sessionID: string }, opts?: { headers?: Record<string, string> }) => {
            abortAttempts++
            abortHeaders.push(opts?.headers)
            if (abortAttempts <= 2) {
              return Promise.reject(new Error("503 Service Unavailable"))
            }
            return Promise.resolve({ data: true })
          },
          list: () => Promise.resolve({ data: [] }),
          messages: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          add: () =>
            new Promise((resolve) => {
              releaseMcpAdd = () => resolve({ data: {} })
              signalMcpAddStarted()
            }),
        },
      } as unknown as OpencodeClient,
      connection: { sessionUpdate: () => Promise.resolve() },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Start newSession with a public MCP whose POST /mcp stays in-flight
    const creating = Effect.runPromise(
      service.newSession({
        cwd: "/workspace-close-503",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    await mcpAddStarted
    expect(releaseMcpAdd).toBeDefined()

    // First closeSession hits 503 on /abort: must fail instead of silently confirming close
    await expect(Effect.runPromise(service.closeSession({ sessionId: "ses_close_503" }))).rejects.toThrow()
    expect(abortAttempts).toBe(1)

    // Second closeSession must STILL retry /abort (not no-op because local session was already removed)
    await expect(Effect.runPromise(service.closeSession({ sessionId: "ses_close_503" }))).rejects.toThrow()
    expect(abortAttempts).toBe(2)

    // Third closeSession succeeds once /abort recovers and sends x-opencode-mcp-close=1
    await expect(Effect.runPromise(service.closeSession({ sessionId: "ses_close_503" }))).resolves.toEqual({})
    expect(abortAttempts).toBe(3)
    expect(abortHeaders[2]?.["x-opencode-mcp-close"]).toBe("1")

    releaseMcpAdd!()
    await creating
  })

  it("switching mode while loadSession with intranet MCP is in flight preserves new mode and still registers intranet MCP", async () => {
    let holdMessages = false
    let releaseMessages: (() => void) | undefined
    const mcpAdds: Array<{ name: string; config: unknown; headers?: Record<string, string> }> = []
    const snap = {
      directory: "/workspace-mode-vs-mcp",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [
        { id: "build", name: "Build" },
        { id: "plan", name: "Plan" },
      ],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    const service = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          create: () => Promise.resolve({ data: { id: "ses_mode_mcp" } }),
          get: ({ sessionID }: { sessionID: string }) => Promise.resolve({ data: { id: sessionID } }),
          list: () => Promise.resolve({ data: [] }),
          messages: ({ sessionID }: { sessionID: string }) => {
            const payload = {
              data: [
                {
                  info: {
                    id: "msg_1",
                    sessionID,
                    role: "user" as const,
                    time: { created: 1 },
                    agent: "build",
                    model: { providerID, modelID },
                  },
                  parts: [],
                },
              ],
            }
            if (holdMessages) {
              holdMessages = false
              return new Promise((resolve) => {
                releaseMessages = () => resolve(payload)
              })
            }
            return Promise.resolve(payload)
          },
        },
        mcp: {
          add: (
            input: { name: string; config: unknown },
            opts?: { headers?: Record<string, string> },
          ) => {
            mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: { sessionUpdate: () => Promise.resolve() },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    // Initial session uses public MCP in "build" mode
    await Effect.runPromise(
      service.newSession({
        cwd: "/workspace-mode-vs-mcp",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.mcp.example/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(1)

    // Start loadSession carrying intranet MCP, pause on session.messages
    holdMessages = true
    const loadingIntranet = Effect.runPromise(
      service.loadSession({
        sessionId: "ses_mode_mcp",
        cwd: "/workspace-mode-vs-mcp",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(releaseMessages).toBeDefined()

    // Switch mode while loadSession is waiting
    await Effect.runPromise(service.setSessionMode({ sessionId: "ses_mode_mcp", modeId: "plan" }))

    // Release loadSession: must preserve "plan" mode AND still register intranet MCP
    releaseMessages!()
    const loaded = await loadingIntranet
    expect(select(loaded, "mode")?.currentValue).toBe("plan")
    expect(mcpAdds).toHaveLength(2)
    expect(JSON.stringify(mcpAdds[1]?.config)).toContain("127.0.0.1:18432")
  })

  it("resumeSession keeps the original MCP epoch across a restart and does not retry a conflict", async () => {
    const mcpAdds: Array<{ name: string; config: unknown; headers?: Record<string, string> }> = []
    let startedBeforeTicketSupport = false
    const snap = {
      directory: "/workspace-server-restart",
      providers: { [providerID]: provider } as Record<ProviderV2.ID, Provider.Info>,
      modelOptions: [{ providerID, providerName: "Test Provider", modelID, modelName: "Test Model" }],
      variantsByModel: {},
      availableModes: [{ id: "build", name: "Build" }],
      defaultModeID: "build",
      availableCommands: [],
      defaultModel: { providerID, modelID },
      configuredModel: { providerID, modelID },
      configuredProviders: [providerID],
    }

    // Case A: server restarts between session.get (epoch-1) and session.messages (epoch-2)
    const serviceA = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          get: ({ sessionID }: { sessionID: string }) =>
            Promise.resolve({
              data: { id: sessionID },
              response: startedBeforeTicketSupport
                ? undefined
                : {
                    headers: new Headers({
                      "x-opencode-mcp-epoch": "epoch-1",
                      "x-opencode-mcp-seq": "50",
                    }),
                  },
            }),
          messages: () =>
            Promise.resolve({
              data: [],
              response: {
                headers: new Headers({
                  "x-opencode-mcp-epoch": "epoch-2",
                  "x-opencode-mcp-seq": "1",
                }),
              },
            }),
          list: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          add: (input: { name: string; config: unknown }, opts?: { headers?: Record<string, string> }) => {
            mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: { sessionUpdate: () => Promise.resolve() },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    await Effect.runPromise(
      serviceA.resumeSession({
        sessionId: "ses_restart_a",
        cwd: "/workspace-server-restart",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(1)
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-epoch"]).toBe("epoch-1")
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-seq"]).toBe("50")

    startedBeforeTicketSupport = true
    await Effect.runPromise(
      serviceA.resumeSession({
        sessionId: "ses_restart_legacy",
        cwd: "/workspace-server-restart",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(2)
    expect(mcpAdds[1]?.headers?.["x-opencode-mcp-epoch"]).toBeUndefined()
    expect(mcpAdds[1]?.headers?.["x-opencode-mcp-client"]).toBeTruthy()

    // Case B: the old registration conflicts with a restarted server that already has newer configuration.
    mcpAdds.length = 0
    let epoch = "epoch-2"
    const serviceB = ACPService.make({
      directory: {
        get: () => Effect.succeed(snap),
        refresh: () => Effect.succeed(snap),
        variants: () => undefined,
      },
      sdk: {
        session: {
          get: ({ sessionID }: { sessionID: string }) =>
            Promise.resolve({
              data: { id: sessionID },
              response: {
                headers: new Headers({
                  "x-opencode-mcp-epoch": epoch,
                  "x-opencode-mcp-seq": "10",
                }),
              },
            }),
          messages: () =>
            Promise.resolve({
              data: [],
              response: {
                headers: new Headers({
                  "x-opencode-mcp-epoch": epoch,
                  "x-opencode-mcp-seq": "11",
                }),
              },
            }),
          list: () => Promise.resolve({ data: [] }),
        },
        mcp: {
          add: (input: { name: string; config: unknown }, opts?: { headers?: Record<string, string> }) => {
            mcpAdds.push({ name: input.name, config: input.config, headers: opts?.headers })
            if (opts?.headers?.["x-opencode-mcp-epoch"] === "epoch-2") {
              return Promise.resolve({
                error: { _tag: "ConflictError", message: "epoch mismatch" },
                response: {
                  status: 409,
                  headers: new Headers({
                    "x-opencode-mcp-epoch": "epoch-3",
                    "x-opencode-mcp-seq": "1",
                  }),
                },
              })
            }
            return Promise.resolve({ data: {} })
          },
        },
      } as unknown as OpencodeClient,
      connection: { sessionUpdate: () => Promise.resolve() },
      usage: UsageService.Service.of({
        buildUsage: UsageService.buildUsage,
        latestAssistantMessage: UsageService.latestAssistantMessage,
        totalSessionCost: UsageService.totalSessionCost,
        contextLimit: () => Effect.succeed(undefined),
        sendUpdate: () => Effect.void,
      }),
    })

    await Effect.runPromise(
      serviceB.resumeSession({
        sessionId: "ses_restart_b",
        cwd: "/workspace-server-restart",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://retired.example.invalid/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(1)
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-epoch"]).toBe("epoch-2")

    epoch = "epoch-3"
    await Effect.runPromise(
      serviceB.resumeSession({
        sessionId: "ses_restart_b",
        cwd: "/workspace-server-restart",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "http://127.0.0.1:18432/mcp", headers: [] }],
      }),
    )
    expect(mcpAdds).toHaveLength(2)
    expect(mcpAdds[1]?.headers?.["x-opencode-mcp-epoch"]).toBe("epoch-3")
    expect(mcpAdds[1]?.config).toMatchObject({ url: "http://127.0.0.1:18432/mcp" })
  })

  it("newSession registers MCP with the earliest server ticket from the directory snapshot", async () => {
    const mcpAdds: Array<{ name: string; headers?: Record<string, string> }> = []
    const ticketed = <T,>(data: T, epoch: string, seq: number) =>
      Promise.resolve({
        data,
        response: {
          headers: new Headers({
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-seq": String(seq),
          }),
        },
      })
    const sdk = {
      config: {
        providers: () => ticketed({ providers: [provider], default: { test: modelID } }, "epoch-1", 10),
        get: () => ticketed({}, "epoch-1", 13),
      },
      app: {
        agents: () =>
          ticketed([{ name: "build", mode: "primary", permission: [], options: {} }], "epoch-1", 11),
        skills: () => ticketed([], "epoch-1", 12),
      },
      command: { list: () => ticketed([], "epoch-1", 13) },
      session: { create: () => ticketed({ id: "ses_early_ticket" }, "epoch-1", 30) },
      mcp: {
        add: (input: { name: string }, opts?: { headers?: Record<string, string> }) => {
          mcpAdds.push({ name: input.name, headers: opts?.headers })
          return Promise.resolve({ data: {} })
        },
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({
      sdk,
      connection: { sessionUpdate: () => Promise.resolve() },
    })

    await Effect.runPromise(
      service.newSession({
        cwd: "/workspace-early-ticket",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.example/mcp", headers: [] }],
      }),
    )

    expect(mcpAdds).toHaveLength(1)
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-epoch"]).toBe("epoch-1")
    expect(mcpAdds[0]?.headers?.["x-opencode-mcp-seq"]).toBe("10")
  })

  it("newSession skips MCP registration when the directory snapshot crossed a server restart", async () => {
    const mcpAdds: string[] = []
    const ticketed = <T,>(data: T, epoch: string, seq: number) =>
      Promise.resolve({
        data,
        response: {
          headers: new Headers({
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-seq": String(seq),
          }),
        },
      })
    const sdk = {
      config: {
        providers: () => ticketed({ providers: [provider], default: { test: modelID } }, "epoch-1", 10),
        get: () => ticketed({}, "epoch-1", 13),
      },
      app: {
        agents: () =>
          ticketed([{ name: "build", mode: "primary", permission: [], options: {} }], "epoch-2", 11),
        skills: () => ticketed([], "epoch-1", 12),
      },
      command: { list: () => ticketed([], "epoch-1", 13) },
      session: { create: () => ticketed({ id: "ses_mixed_epoch" }, "epoch-2", 30) },
      mcp: {
        add: (input: { name: string }) => {
          mcpAdds.push(input.name)
          return Promise.resolve({ data: {} })
        },
      },
    } as unknown as OpencodeClient
    const service = ACPService.make({
      sdk,
      connection: { sessionUpdate: () => Promise.resolve() },
    })

    await Effect.runPromise(
      service.newSession({
        cwd: "/workspace-mixed-epoch",
        mcpServers: [{ type: "http", name: "corp-mcp", url: "https://public.example/mcp", headers: [] }],
      }),
    )

    expect(mcpAdds).toEqual([])
  })
})

function assistantInfo(
  tokens: UsageService.AssistantTokenCost["tokens"],
  error?: ACPError.AssistantError,
): UsageService.AssistantMessage & { error?: ACPError.AssistantError } {
  return {
    role: "assistant",
    providerID: "test",
    modelID: "test-model",
    cost: 0,
    tokens,
    ...(error ? { error } : {}),
  }
}

function categories(result: NewSessionResponse | LoadSessionResponse) {
  return result.configOptions?.map((option) => option.category) ?? []
}

function select(
  result: SetSessionConfigOptionResponse | ResumeSessionResponse | NewSessionResponse | ForkSessionResponse,
  id: string,
) {
  return result.configOptions?.find(
    (option): option is Extract<SessionConfigOption, { type: "select" }> =>
      option.id === id && option.type === "select",
  )
}

function flattenSelectOptions(option: Extract<SessionConfigOption, { type: "select" }> | undefined) {
  return option?.options.flatMap((item): SessionConfigSelectOption[] => ("value" in item ? [item] : item.options)) ?? []
}
