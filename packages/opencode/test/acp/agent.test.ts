import { describe, expect, it } from "bun:test"
import { AgentSideConnection, ClientSideConnection, ndJsonStream } from "@agentclientprotocol/sdk"
import { Effect } from "effect"
import { Agent } from "../../src/acp/agent"
import type * as ACPService from "../../src/acp/service"

function makePairStream() {
  const aToB = new TransformStream<Uint8Array, Uint8Array>()
  const bToA = new TransformStream<Uint8Array, Uint8Array>()
  return {
    agentStream: ndJsonStream(aToB.writable, bToA.readable),
    clientStream: ndJsonStream(bToA.writable, aToB.readable),
  }
}

describe("ACP Agent JSON-RPC dispatch", () => {
  it("routes session/resume, session/close, session/fork, and session/set_model advertised by initialize", async () => {
    const calls: string[] = []
    const stubService: ACPService.Interface = {
      initialize: () =>
        Effect.succeed({
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            sessionCapabilities: { close: {}, fork: {}, list: {}, resume: {} },
          },
          authMethods: [],
        }),
      authenticate: () => Effect.succeed({}),
      newSession: () => {
        calls.push("newSession")
        return Effect.succeed({ sessionId: "ses_1", configOptions: [] })
      },
      loadSession: () => {
        calls.push("loadSession")
        return Effect.succeed({ configOptions: [] })
      },
      listSessions: () => {
        calls.push("listSessions")
        return Effect.succeed({ sessions: [] })
      },
      resumeSession: (params) => {
        calls.push(`resumeSession:${params.sessionId}`)
        return Effect.succeed({ configOptions: [] })
      },
      closeSession: (params) => {
        calls.push(`closeSession:${params.sessionId}`)
        return Effect.succeed({})
      },
      forkSession: (params) => {
        calls.push(`forkSession:${params.sessionId}`)
        return Effect.succeed({ sessionId: "ses_2", configOptions: [] })
      },
      setSessionConfigOption: () => Effect.succeed({ configOptions: [] }),
      setSessionMode: () => Effect.succeed({}),
      setSessionModel: (params) => {
        calls.push(`setSessionModel:${params.sessionId}:${params.modelId}`)
        return Effect.succeed({})
      },
      prompt: () => Effect.succeed({ stopReason: "end_turn" }),
      cancel: () => Effect.void,
    }

    const { agentStream, clientStream } = makePairStream()
    new AgentSideConnection(() => new Agent(stubService), agentStream)
    const client = new ClientSideConnection(
      () => ({
        requestPermission: async () => ({ outcome: { outcome: "cancelled" as const } }),
        sessionUpdate: async () => {},
      }),
      clientStream,
    )

    const init = await client.initialize({ protocolVersion: 1, clientCapabilities: {} })
    expect(init.agentCapabilities?.sessionCapabilities?.resume).toEqual({})
    expect(init.agentCapabilities?.sessionCapabilities?.close).toEqual({})

    const created = await client.newSession({ cwd: "/workspace", mcpServers: [] })
    expect(created.sessionId).toBe("ses_1")

    const resumed = await client.unstable_resumeSession({
      sessionId: "ses_1",
      cwd: "/workspace",
      mcpServers: [],
    })
    expect(resumed).toEqual({ configOptions: [] })

    const forked = await client.unstable_forkSession({
      sessionId: "ses_1",
      cwd: "/workspace",
      mcpServers: [],
    })
    expect(forked.sessionId).toBe("ses_2")

    await client.unstable_setSessionModel({ sessionId: "ses_1", modelId: "openai/gpt-5" })

    const closed = await client.unstable_closeSession({ sessionId: "ses_1" })
    expect(closed).toEqual({})

    expect(calls).toEqual([
      "newSession",
      "resumeSession:ses_1",
      "forkSession:ses_1",
      "setSessionModel:ses_1:openai/gpt-5",
      "closeSession:ses_1",
    ])
  })
})
