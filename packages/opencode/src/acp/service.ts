import {
  type AgentSideConnection,
  type AuthenticateRequest,
  type AuthenticateResponse,
  type AuthMethod,
  type CancelNotification,
  type CloseSessionRequest,
  type CloseSessionResponse,
  type ForkSessionRequest,
  type ForkSessionResponse,
  type InitializeRequest,
  type InitializeResponse,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type McpServer,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type ResumeSessionRequest,
  type ResumeSessionResponse,
  type SessionInfo,
  type SetSessionConfigOptionRequest,
  type SetSessionConfigOptionResponse,
  type SetSessionModelRequest,
  type SetSessionModelResponse,
  type SetSessionModeRequest,
  type SetSessionModeResponse,
} from "@agentclientprotocol/sdk"
import { InstallationVersion } from "@opencode-ai/core/installation/version"
import { KeyedMutex } from "@opencode-ai/core/effect/keyed-mutex"
import type { Message, OpencodeClient, SessionMessageResponse } from "@opencode-ai/sdk/v2"
import { Context, Effect, Layer, ManagedRuntime } from "effect"
import * as ACPError from "./error"
import { buildConfigOptions, parseModelSelection } from "./config-option"
import { promptContentToParts } from "./content"
import { Directory } from "./directory"
import { ACPEvent } from "./event"
import { ACPSession } from "./session"
import { UsageService } from "./usage"
import { ACPProfile } from "./profile"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import type { Command } from "@/command"

export const AuthMethodID = "opencode-login"

export type Error = ACPError.Error
type ServiceConnection = Pick<AgentSideConnection, "sessionUpdate"> &
  Partial<Pick<AgentSideConnection, "requestPermission" | "writeTextFile">>

export type Interface = {
  readonly initialize: (input: InitializeRequest) => Effect.Effect<InitializeResponse, Error>
  readonly authenticate: (input: AuthenticateRequest) => Effect.Effect<AuthenticateResponse, Error>
  readonly newSession: (input: NewSessionRequest) => Effect.Effect<NewSessionResponse, Error>
  readonly loadSession: (input: LoadSessionRequest) => Effect.Effect<LoadSessionResponse, Error>
  readonly listSessions: (input: ListSessionsRequest) => Effect.Effect<ListSessionsResponse, Error>
  readonly resumeSession: (input: ResumeSessionRequest) => Effect.Effect<ResumeSessionResponse, Error>
  readonly closeSession: (input: CloseSessionRequest) => Effect.Effect<CloseSessionResponse, Error>
  readonly forkSession: (input: ForkSessionRequest) => Effect.Effect<ForkSessionResponse, Error>
  readonly setSessionConfigOption: (
    input: SetSessionConfigOptionRequest,
  ) => Effect.Effect<SetSessionConfigOptionResponse, Error>
  readonly setSessionMode: (input: SetSessionModeRequest) => Effect.Effect<SetSessionModeResponse, Error>
  readonly setSessionModel: (input: SetSessionModelRequest) => Effect.Effect<SetSessionModelResponse, Error>
  readonly prompt: (input: PromptRequest) => Effect.Effect<PromptResponse, Error>
  readonly cancel: (input: CancelNotification) => Effect.Effect<void, Error>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/ACP/Service") {}

type McpServerTicket = {
  readonly epoch: string
  readonly seq: number
}

const snapshotTickets = new WeakMap<Directory.Snapshot, McpServerTicket>()

function extractMcpTicket(result: unknown): McpServerTicket | undefined {
  if (!result || typeof result !== "object") return undefined
  const response = (result as { response?: { headers?: Pick<Headers, "get"> } }).response
  const headers = response?.headers
  if (!headers || typeof headers.get !== "function") return undefined
  const epoch = headers.get("x-opencode-mcp-epoch")
  const seqRaw = headers.get("x-opencode-mcp-seq")
  const seq = seqRaw !== null && seqRaw !== "" ? Number(seqRaw) : NaN
  if (!epoch || !Number.isSafeInteger(seq) || seq < 0) return undefined
  return { epoch, seq }
}

function earliestMcpTicket(tickets: ReadonlyArray<McpServerTicket | undefined>): McpServerTicket | undefined {
  let best: McpServerTicket | undefined
  for (const ticket of tickets) {
    if (!ticket) continue
    // If the server restarted mid-operation (epoch changed), switch to the newer server epoch;
    // within the same epoch, keep the earliest ticket so initiation order is preserved.
    if (!best || ticket.epoch !== best.epoch || ticket.seq < best.seq) {
      best = ticket
    }
  }
  return best
}

export function make(input: {
  sdk: OpencodeClient
  connection?: ServiceConnection
  directory?: Directory.Interface
  session?: ACPSession.Interface
  usage?: UsageService.Interface
  eventSubscription?: (subscription: ACPEvent.Subscription) => void
}): Interface {
  const session = input.session ?? makeSessionService()
  const directoryService = input.directory ?? makeDirectoryService(input.sdk)
  const sessionSnapshots = new Map<
    string,
    { snapshot: Directory.Snapshot; snapshotSeq: number; stateOpSeq: number; mcpOpSeq: number }
  >()
  const inFlightSessionOps = new Map<string, Set<{ closed: boolean }>>()
  const mcpSessions = new Set<string>()
  const pendingCloseAborts = new Map<string, ACPSession.Info>()
  const sessionLocks = KeyedMutex.makeUnsafe<string>()
  const mcpClientId = crypto.randomUUID()
  let localSeq = 0
  const nextLocalSeq = () => ++localSeq

  const trackInFlightSessionOp = (sessionId: string) => {
    const token = { closed: false }
    let ops = inFlightSessionOps.get(sessionId)
    if (!ops) {
      ops = new Set()
      inFlightSessionOps.set(sessionId, ops)
    }
    ops.add(token)
    const release = () => {
      ops!.delete(token)
      if (ops!.size === 0) inFlightSessionOps.delete(sessionId)
    }
    return { token, release }
  }

  const isStaleMcpAction = (sessionId: string, mcpOpSeq: number, token?: { closed: boolean }) =>
    Boolean(token?.closed) || (sessionSnapshots.get(sessionId)?.mcpOpSeq ?? 0) > mcpOpSeq
  const invalidateDirectory = (directory?: string) => {
    const effect = directoryService.invalidate?.(directory)
    if (effect) Effect.runSync(effect)
  }
  const events = input.connection
    ? ACPEvent.start({ sdk: input.sdk, connection: input.connection, session, onDisposed: invalidateDirectory })
    : undefined
  if (events) input.eventSubscription?.(events)

  /**
   * 模式变化通知（best-effort）：set_mode / mode config option 成功后广播，
   * 客户端据此刷新本地镜像，避免重复下发 set_mode。
   */
  const sendCurrentModeUpdate = (sessionId: string, modeId: string) => {
    const connection = input.connection
    if (!connection) return Effect.void
    return Effect.promise(() =>
      connection.sessionUpdate({
        sessionId,
        update: { sessionUpdate: "current_mode_update", currentModeId: modeId },
      }),
    ).pipe(Effect.ignore)
  }

  const initialize = Effect.fn("ACP.initialize")(function* (params: InitializeRequest) {
    const started = performance.now()
    const authMethod: AuthMethod = {
      description: "Run `opencode auth login` in the terminal",
      name: "Login with opencode",
      id: AuthMethodID,
    }

    if (params.clientCapabilities?._meta?.["terminal-auth"] === true) {
      authMethod._meta = {
        "terminal-auth": {
          command: "opencode",
          args: ["auth", "login"],
          label: "OpenCode Login",
        },
      }
    }

    const response = {
      protocolVersion: 1,
      agentCapabilities: {
        loadSession: true,
        mcpCapabilities: {
          http: true,
          sse: true,
        },
        promptCapabilities: {
          embeddedContext: true,
          image: true,
        },
        sessionCapabilities: {
          close: {},
          fork: {},
          list: {},
          resume: {},
        },
      },
      authMethods: [authMethod],
      agentInfo: {
        name: "OpenCode",
        version: InstallationVersion,
      },
    }
    ACPProfile.duration("acp.initialize", started)
    return response
  })

  const authenticate = Effect.fn("ACP.authenticate")(function* (params: AuthenticateRequest) {
    if (params.methodId !== AuthMethodID) {
      return yield* new ACPError.UnknownAuthMethodError({ methodId: params.methodId })
    }
    return {}
  })

  const directorySnapshot = Effect.fn("ACP.directorySnapshot")(function* (cwd: string) {
    const started = performance.now()
    const snapshot = yield* directoryService.get(cwd)
    ACPProfile.duration("acp.directory.snapshot", started)
    return snapshot
  })

  const refreshDirectorySnapshot = Effect.fn("ACP.refreshDirectorySnapshot")(function* (cwd: string) {
    const started = performance.now()
    const snapshot = yield* directoryService.refresh(cwd)
    ACPProfile.duration("acp.directory.snapshot", started)
    return snapshot
  })

  const loadDirectorySnapshot = Effect.fn("ACP.loadDirectorySnapshot")(function* (cwd: string) {
    const seq = nextLocalSeq()
    const snapshot = yield* directorySnapshot(cwd)
    return { snapshot, seq }
  })

  const loadRefreshedDirectorySnapshot = Effect.fn("ACP.loadRefreshedDirectorySnapshot")(function* (cwd: string) {
    const seq = nextLocalSeq()
    const snapshot = yield* refreshDirectorySnapshot(cwd)
    return { snapshot, seq }
  })

  const recordSessionSnapshot = (
    sessionId: string,
    loaded: { snapshot: Directory.Snapshot; seq: number },
    seqs?: { stateOpSeq?: number; mcpOpSeq?: number },
  ) => {
    const current = sessionSnapshots.get(sessionId)
    const stateOpSeq = seqs?.stateOpSeq ?? loaded.seq
    const mcpOpSeq = seqs?.mcpOpSeq
    if (!current) {
      sessionSnapshots.set(sessionId, {
        snapshot: loaded.snapshot,
        snapshotSeq: loaded.seq,
        stateOpSeq,
        mcpOpSeq: mcpOpSeq ?? 0,
      })
      return
    }
    const nextStateOpSeq = Math.max(current.stateOpSeq, stateOpSeq)
    const nextMcpOpSeq = mcpOpSeq !== undefined ? Math.max(current.mcpOpSeq, mcpOpSeq) : current.mcpOpSeq
    if (loaded.seq >= current.snapshotSeq) {
      sessionSnapshots.set(sessionId, {
        snapshot: loaded.snapshot,
        snapshotSeq: loaded.seq,
        stateOpSeq: nextStateOpSeq,
        mcpOpSeq: nextMcpOpSeq,
      })
    } else if (nextStateOpSeq !== current.stateOpSeq || nextMcpOpSeq !== current.mcpOpSeq) {
      sessionSnapshots.set(sessionId, {
        ...current,
        stateOpSeq: nextStateOpSeq,
        mcpOpSeq: nextMcpOpSeq,
      })
    }
  }

  const reconcileSessionSnapshotLocked = Effect.fn("ACP.reconcileSessionSnapshot")(function* (
    sessionId: string,
    loaded: { snapshot: Directory.Snapshot; seq: number },
    seqs?: { stateOpSeq?: number; mcpOpSeq?: number },
  ) {
    // Re-read fresh session state inside the per-session mutex so concurrent
    // config updates/reconciliations never leave another caller using a stale model.
    const state = yield* session.get(sessionId)
    const previous = sessionSnapshots.get(sessionId)
    if (previous) {
      if (previous.snapshot === loaded.snapshot) {
        recordSessionSnapshot(sessionId, loaded, seqs)
        return { state, snapshot: previous.snapshot }
      }
      if (loaded.seq < previous.snapshotSeq) {
        recordSessionSnapshot(sessionId, { snapshot: previous.snapshot, seq: previous.snapshotSeq }, seqs)
        return { state, snapshot: previous.snapshot }
      }
    }
    const snapshot = loaded.snapshot
    let nextState = state
    if (previous) {
      const { model, fellBack } = snapshotConfigChanged(previous.snapshot, snapshot, state.model)
        ? resolveRestoredModel(state.model, snapshot)
        : resolveActiveModel(state.model, snapshot)
      if (fellBack) {
        const variant = selectVariant(snapshot, model)
        nextState = yield* session
          .setVariant(state.id, variant)
          .pipe(Effect.andThen(session.setModel(state.id, model)))
      }
    }
    recordSessionSnapshot(sessionId, loaded, seqs)
    return { state: nextState, snapshot }
  })

  const newSession = Effect.fn("ACP.newSession")(function* (params: NewSessionRequest) {
    const started = performance.now()
    const loaded = yield* loadDirectorySnapshot(params.cwd)
    const snapshot = loaded.snapshot
    const selected = selectDefaultModel(snapshot)
    const variant = selectVariant(snapshot, selected)
    const modeId = snapshot.availableModes.length > 0 ? snapshot.defaultModeID : undefined
    // Extract systemPrompt from _meta (sent by nuwaclaw client)
    const metaSystemPrompt = (params as any)._meta?.systemPrompt as import("./types").ACPSystemPromptMeta | undefined
    const createdRes = yield* profiledRequestWithTicket(
      "acp.newSession.session.create",
      () =>
        input.sdk.session.create(
          {
            directory: params.cwd,
            ...(modeId ? { agent: modeId } : {}),
            ...(isPlaceholderModel(selected)
              ? {}
              : {
                  model: {
                    providerID: selected.providerID,
                    id: selected.modelID,
                    ...(variant ? { variant } : {}),
                  },
                }),
          },
          { throwOnError: true },
        ),
      "session",
    )
    const created = createdRes.data
    const state = yield* session.create({
      id: created.id,
      cwd: params.cwd,
      mcpServers: params.mcpServers,
      model: selected,
      variant,
      modeId,
      systemPrompt: metaSystemPrompt,
    })
    pendingCloseAborts.delete(state.id)
    recordSessionSnapshot(state.id, loaded, { stateOpSeq: loaded.seq, mcpOpSeq: loaded.seq })
    const { token, release } = trackInFlightSessionOp(state.id)
    yield* Effect.gen(function* () {
      yield* registerMcpServers(
        input.sdk,
        params.cwd,
        state.id,
        params.mcpServers,
        {
          clientId: mcpClientId,
          seq: loaded.seq,
          ticket: createdRes.ticket ?? snapshotTickets.get(loaded.snapshot),
        },
        () => isStaleMcpAction(state.id, loaded.seq, token),
        () => mcpSessions.add(state.id),
      )
      yield* sendAvailableCommands(input.connection, state.id, snapshot)
    }).pipe(Effect.ensuring(Effect.sync(release)))

    const response = {
      sessionId: state.id,
      configOptions: configOptions(snapshot, {
        model: state.model ?? selected,
        variant: state.variant,
        modeId: state.modeId,
      }),
    }
    ACPProfile.duration("acp.newSession", started)
    return response
  })

  const restoreSessionState = Effect.fn("ACP.restoreSessionState")(function* (params: {
    sessionId: string
    cwd: string
    mcpServers: readonly McpServer[]
    restored: ReturnType<typeof restoreFromMessages>
    initialSeq: number
    latestLoaded: { snapshot: Directory.Snapshot; seq: number }
    token: { closed: boolean }
  }) {
    return yield* sessionLocks.withLock(params.sessionId)(
      Effect.gen(function* () {
        // A load/resume initiated before session/close must never resurrect the closed session,
        // regardless of how many other sessions are closed in the meantime.
        if (params.token.closed) {
          return yield* new ACPError.SessionNotFoundError({ sessionId: params.sessionId })
        }
        const previous = sessionSnapshots.get(params.sessionId)
        const existing = yield* session.tryGet(params.sessionId)
        const stateSuperseded = Boolean(existing && previous && params.initialSeq < previous.stateOpSeq)
        const mcpSuperseded = Boolean(existing && previous && params.initialSeq < previous.mcpOpSeq)
        // A late load/resume that started before a newer model/mode update must not revert session state,
        // while its MCP registration stays governed independently by mcpOpSeq so mode/effort/prompt updates
        // never suppress a newer MCP configuration.
        if (stateSuperseded && previous) {
          const nextMcpOpSeq = mcpSuperseded ? previous.mcpOpSeq : Math.max(previous.mcpOpSeq, params.initialSeq)
          const reconciled = yield* reconcileSessionSnapshotLocked(params.sessionId, params.latestLoaded, {
            stateOpSeq: previous.stateOpSeq,
            mcpOpSeq: nextMcpOpSeq,
          })
          return {
            ...reconciled,
            stateSuperseded: true,
            mcpSuperseded,
            mcpOpSeq: params.initialSeq,
          }
        }
        const activeLoaded =
          previous && params.latestLoaded.seq < previous.snapshotSeq && previous.snapshot !== params.latestLoaded.snapshot
            ? { snapshot: previous.snapshot, seq: previous.snapshotSeq }
            : params.latestLoaded
        const activeSnapshot = activeLoaded.snapshot
        // 切模型重建进程后 session 旧模型引用可能已不在新进程注册表中——回退当前默认
        const { model, fellBack } = resolveRestoredModel(params.restored.model, activeSnapshot)
        const state = yield* session.load({
          id: params.sessionId,
          cwd: params.cwd,
          mcpServers: mcpSuperseded && existing ? existing.mcpServers : params.mcpServers,
          model,
          variant: fellBack
            ? selectVariant(activeSnapshot, model)
            : (params.restored.variant ?? selectVariant(activeSnapshot, model)),
          modeId:
            params.restored.modeId ??
            (activeSnapshot.availableModes.length > 0 ? activeSnapshot.defaultModeID : undefined),
        })
        pendingCloseAborts.delete(state.id)
        recordSessionSnapshot(state.id, activeLoaded, {
          stateOpSeq: params.initialSeq,
          mcpOpSeq: mcpSuperseded && previous ? previous.mcpOpSeq : params.initialSeq,
        })
        return {
          state,
          snapshot: activeSnapshot,
          stateSuperseded: false,
          mcpSuperseded,
          mcpOpSeq: params.initialSeq,
        }
      }),
    )
  })

  const loadSession = Effect.fn("ACP.loadSession")(function* (params: LoadSessionRequest) {
    const { token, release } = trackInFlightSessionOp(params.sessionId)
    return yield* Effect.gen(function* () {
      const initialLoaded = yield* loadRefreshedDirectorySnapshot(params.cwd)
      const sessionGet = yield* requestWithTicket(
        () => input.sdk.session.get({ directory: params.cwd, sessionID: params.sessionId }, { throwOnError: true }),
        "session",
      )
      const messagesRes = yield* requestWithTicket(
        () => input.sdk.session.messages({ directory: params.cwd, sessionID: params.sessionId }, { throwOnError: true }),
        "session",
      )
      const messages = messagesRes.data
      const ticket = earliestMcpTicket([
        snapshotTickets.get(initialLoaded.snapshot),
        sessionGet.ticket,
        messagesRes.ticket,
      ])
      const restored = restoreFromMessages(messages.map((item) => item.info))
      const latestLoaded = yield* loadDirectorySnapshot(params.cwd)
      const { state, snapshot, stateSuperseded, mcpSuperseded, mcpOpSeq } = yield* restoreSessionState({
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers,
        restored,
        initialSeq: initialLoaded.seq,
        latestLoaded,
        token,
      })

      if (!mcpSuperseded) {
        yield* registerMcpServers(
          input.sdk,
          params.cwd,
          state.id,
          params.mcpServers,
          { clientId: mcpClientId, seq: initialLoaded.seq, ticket },
          () => isStaleMcpAction(state.id, mcpOpSeq, token),
          () => mcpSessions.add(state.id),
        )
      }
      if (!stateSuperseded) {
        yield* sendAvailableCommands(input.connection, state.id, snapshot)
        yield* replayMessages(events, messages)
      }

      return {
        configOptions: configOptions(snapshot, {
          model: state.model ?? selectDefaultModel(snapshot),
          variant: state.variant,
          modeId: state.modeId,
        }),
      }
    }).pipe(Effect.ensuring(Effect.sync(release)))
  })

  const listSessions = Effect.fn("ACP.listSessions")(function* (params: ListSessionsRequest) {
    const cursor = params.cursor ? Number(params.cursor) : undefined
    const limit = 100
    const sessions = yield* request(
      () =>
        input.sdk.session.list(
          {
            ...(params.cwd ? { directory: params.cwd } : {}),
            roots: true,
          },
          { throwOnError: true },
        ),
      "session",
    )
    const serverEntries = sessions.map(
      (item): SessionInfo => ({
        sessionId: item.id,
        cwd: item.directory,
        title: item.title,
        updatedAt: new Date(item.time.updated).toISOString(),
      }),
    )
    const liveEntries = (yield* session.list(params.cwd ?? undefined))
      .filter((item) => !serverEntries.some((entry) => entry.sessionId === item.id))
      .map(
        (item): SessionInfo => ({
          sessionId: item.id,
          cwd: item.cwd,
          updatedAt: item.createdAt.toISOString(),
        }),
      )
    const sorted = [...liveEntries, ...serverEntries].toSorted(
      (a, b) => new Date(b.updatedAt ?? 0).getTime() - new Date(a.updatedAt ?? 0).getTime(),
    )
    const filtered =
      cursor === undefined || !Number.isFinite(cursor)
        ? sorted
        : sorted.filter((item) => new Date(item.updatedAt ?? 0).getTime() < cursor)
    const page = filtered.slice(0, limit)
    const last = page.at(-1)
    return {
      sessions: page,
      ...(filtered.length > limit && last ? { nextCursor: String(new Date(last.updatedAt ?? 0).getTime()) } : {}),
    }
  })

  const resumeSession = Effect.fn("ACP.resumeSession")(function* (params: ResumeSessionRequest) {
    const { token, release } = trackInFlightSessionOp(params.sessionId)
    return yield* Effect.gen(function* () {
      const initialLoaded = yield* loadRefreshedDirectorySnapshot(params.cwd)
      const sessionGet = yield* requestWithTicket(
        () => input.sdk.session.get({ directory: params.cwd, sessionID: params.sessionId }, { throwOnError: true }),
        "session",
      )
      const messagesRes = yield* requestWithTicket(
        () =>
          input.sdk.session.messages(
            { directory: params.cwd, sessionID: params.sessionId, limit: 20 },
            { throwOnError: true },
          ),
        "session",
      )
      const messages = messagesRes.data
      const ticket = earliestMcpTicket([
        snapshotTickets.get(initialLoaded.snapshot),
        sessionGet.ticket,
        messagesRes.ticket,
      ])
      const restored = restoreFromMessages(messages.map((item) => item.info))
      const latestLoaded = yield* loadDirectorySnapshot(params.cwd)
      const { state, snapshot, stateSuperseded, mcpSuperseded, mcpOpSeq } = yield* restoreSessionState({
        sessionId: params.sessionId,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        restored,
        initialSeq: initialLoaded.seq,
        latestLoaded,
        token,
      })

      if (!mcpSuperseded) {
        yield* registerMcpServers(
          input.sdk,
          params.cwd,
          state.id,
          params.mcpServers ?? [],
          { clientId: mcpClientId, seq: initialLoaded.seq, ticket },
          () => isStaleMcpAction(state.id, mcpOpSeq, token),
          () => mcpSessions.add(state.id),
        )
      }
      if (!stateSuperseded) {
        yield* sendAvailableCommands(input.connection, state.id, snapshot)
        yield* replayMessages(events, messages)
      }

      return {
        configOptions: configOptions(snapshot, {
          model: state.model ?? selectDefaultModel(snapshot),
          variant: state.variant,
          modeId: state.modeId,
        }),
      }
    }).pipe(Effect.ensuring(Effect.sync(release)))
  })

  const abortBackingSession = Effect.fn("ACP.abortBackingSession")(function* (
    current: ACPSession.Info,
    opts?: { close?: boolean; throwOnError?: boolean },
  ) {
    const effect = request(
      () =>
        input.sdk.session.abort(
          { directory: current.cwd, sessionID: current.id },
          {
            throwOnError: true,
            ...(opts?.close ? { headers: { "x-opencode-mcp-close": "1" } } : {}),
          },
        ),
      "session",
    ).pipe(Effect.as(true))
    if (opts?.throwOnError) return yield* effect
    return yield* effect.pipe(
      Effect.catch((error) =>
        Effect.logError("failed to abort ACP backing session", { error: error, sessionID: current.id }).pipe(
          Effect.as(false),
        ),
      ),
    )
  })

  const closeSession = Effect.fn("ACP.closeSession")(function* (params: CloseSessionRequest) {
    const { target, requireAbort } = yield* sessionLocks.withLock(params.sessionId)(
      Effect.gen(function* () {
        const activeOps = inFlightSessionOps.get(params.sessionId)
        if (activeOps) {
          for (const op of activeOps) op.closed = true
        }
        const state = yield* session.remove(params.sessionId)
        sessionSnapshots.delete(params.sessionId)
        const target = state ?? pendingCloseAborts.get(params.sessionId)
        const requireAbort = mcpSessions.has(params.sessionId)
        if (target) pendingCloseAborts.set(params.sessionId, target)
        return { target, requireAbort }
      }),
    )
    if (!target) return {}

    const aborted = yield* abortBackingSession(target, { close: true, throwOnError: requireAbort })
    if (aborted) {
      yield* sessionLocks.withLock(params.sessionId)(
        Effect.sync(() => {
          if (pendingCloseAborts.get(params.sessionId) === target) {
            pendingCloseAborts.delete(params.sessionId)
            mcpSessions.delete(params.sessionId)
          }
        }),
      )
    }
    return {}
  })

  const cancel = Effect.fn("ACP.cancel")(function* (params: CancelNotification) {
    const current = yield* session.get(params.sessionId)
    yield* abortBackingSession(current)
  })

  const forkSession = Effect.fn("ACP.forkSession")(function* (params: ForkSessionRequest) {
    const initialLoaded = yield* loadRefreshedDirectorySnapshot(params.cwd)
    const forkedRes = yield* requestWithTicket(
      () =>
        input.sdk.session.fork(
          {
            directory: params.cwd,
            sessionID: params.sessionId,
          },
          { throwOnError: true },
        ),
      "session",
    )
    const forked = forkedRes.data
    const { token, release } = trackInFlightSessionOp(forked.id)
    return yield* Effect.gen(function* () {
      const messagesRes = yield* requestWithTicket(
        () =>
          input.sdk.session.messages(
            { directory: params.cwd, sessionID: forked.id, limit: 20 },
            { throwOnError: true },
          ),
        "session",
      )
      const messages = messagesRes.data
      const ticket = earliestMcpTicket([
        snapshotTickets.get(initialLoaded.snapshot),
        forkedRes.ticket,
        messagesRes.ticket,
      ])
      const restored = restoreFromMessages(messages.map((item) => item.info))
      const latestLoaded = yield* loadDirectorySnapshot(params.cwd)
      const { state, snapshot, stateSuperseded, mcpSuperseded, mcpOpSeq } = yield* restoreSessionState({
        sessionId: forked.id,
        cwd: params.cwd,
        mcpServers: params.mcpServers ?? [],
        restored,
        initialSeq: initialLoaded.seq,
        latestLoaded,
        token,
      })

      if (!mcpSuperseded) {
        yield* registerMcpServers(
          input.sdk,
          params.cwd,
          state.id,
          params.mcpServers ?? [],
          { clientId: mcpClientId, seq: initialLoaded.seq, ticket },
          () => isStaleMcpAction(state.id, mcpOpSeq, token),
          () => mcpSessions.add(state.id),
        )
      }
      if (!stateSuperseded) {
        yield* sendAvailableCommands(input.connection, state.id, snapshot)
        yield* replayMessages(events, messages)
      }

      return {
        sessionId: state.id,
        configOptions: configOptions(snapshot, {
          model: state.model ?? selectDefaultModel(snapshot),
          variant: state.variant,
          modeId: state.modeId,
        }),
      }
    }).pipe(Effect.ensuring(Effect.sync(release)))
  })

  const setSessionConfigOption = Effect.fn("ACP.setSessionConfigOption")(function* (
    params: SetSessionConfigOptionRequest,
  ) {
    const current = yield* session.get(params.sessionId)
    if (typeof params.value !== "string") {
      return yield* new ACPError.InvalidConfigOptionError({ configId: params.configId })
    }

    const loaded = yield* loadDirectorySnapshot(current.cwd)

    if (params.configId === "model") {
      return yield* sessionLocks.withLock(params.sessionId)(
        Effect.gen(function* () {
          const previous = sessionSnapshots.get(params.sessionId)
          const activeLoaded =
            previous && loaded.seq < previous.snapshotSeq && previous.snapshot !== loaded.snapshot
              ? { snapshot: previous.snapshot, seq: previous.snapshotSeq }
              : loaded
          const snapshot = activeLoaded.snapshot
          const selected = yield* parseSelectedModel(snapshot, params.value as string)
          const variant = selected.variant ?? selectVariant(snapshot, selected.model)
          const state = yield* session
            .setVariant(params.sessionId, Directory.variants(snapshot, selected.model) ? variant : undefined)
            .pipe(Effect.andThen(session.setModel(params.sessionId, selected.model)))
          recordSessionSnapshot(params.sessionId, activeLoaded, { stateOpSeq: loaded.seq })
          return {
            configOptions: configOptions(snapshot, {
              model: state.model ?? selected.model,
              variant: state.variant,
              modeId: state.modeId,
            }),
          }
        }),
      )
    }

    if (params.configId === "effort") {
      return yield* sessionLocks.withLock(params.sessionId)(
        Effect.gen(function* () {
          const { state: synced, snapshot } = yield* reconcileSessionSnapshotLocked(params.sessionId, loaded)
          const model = synced.model ?? selectDefaultModel(snapshot)
          const variants = Directory.variants(snapshot, model)
          if (!variants || !Object.keys(variants).includes(params.value as string)) {
            return yield* new ACPError.InvalidEffortError({ effort: params.value as string })
          }
          const state = yield* session.setVariant(params.sessionId, params.value as string)
          return {
            configOptions: configOptions(snapshot, {
              model: state.model ?? model,
              variant: state.variant,
              modeId: state.modeId,
            }),
          }
        }),
      )
    }

    if (params.configId === "mode") {
      const result = yield* sessionLocks.withLock(params.sessionId)(
        Effect.gen(function* () {
          const { snapshot } = yield* reconcileSessionSnapshotLocked(params.sessionId, loaded)
          if (!snapshot.availableModes.some((mode) => mode.id === params.value)) {
            return yield* new ACPError.InvalidModeError({ mode: params.value as string })
          }
          const state = yield* session.setMode(params.sessionId, params.value as string)
          return { state, snapshot }
        }),
      )
      yield* sendCurrentModeUpdate(params.sessionId, params.value)
      return {
        configOptions: configOptions(result.snapshot, {
          model: result.state.model ?? selectDefaultModel(result.snapshot),
          variant: result.state.variant,
          modeId: result.state.modeId,
        }),
      }
    }

    return yield* new ACPError.InvalidConfigOptionError({ configId: params.configId })
  })

  const setSessionMode = Effect.fn("ACP.setSessionMode")(function* (params: SetSessionModeRequest) {
    const current = yield* session.get(params.sessionId)
    const loaded = yield* loadDirectorySnapshot(current.cwd)
    yield* sessionLocks.withLock(params.sessionId)(
      Effect.gen(function* () {
        const { snapshot } = yield* reconcileSessionSnapshotLocked(params.sessionId, loaded)
        if (!snapshot.availableModes.some((mode) => mode.id === params.modeId)) {
          return yield* new ACPError.InvalidModeError({ mode: params.modeId })
        }
        yield* session.setMode(params.sessionId, params.modeId)
      }),
    )
    yield* sendCurrentModeUpdate(params.sessionId, params.modeId)
    return {}
  })

  const setSessionModel = Effect.fn("ACP.setSessionModel")(function* (params: SetSessionModelRequest) {
    const current = yield* session.get(params.sessionId)
    const loaded = yield* loadDirectorySnapshot(current.cwd)
    yield* sessionLocks.withLock(params.sessionId)(
      Effect.gen(function* () {
        const previous = sessionSnapshots.get(params.sessionId)
        const activeLoaded =
          previous && loaded.seq < previous.snapshotSeq && previous.snapshot !== loaded.snapshot
            ? { snapshot: previous.snapshot, seq: previous.snapshotSeq }
            : loaded
        const snapshot = activeLoaded.snapshot
        const selected = yield* parseSelectedModel(snapshot, params.modelId)
        yield* session
          .setVariant(
            params.sessionId,
            Directory.variants(snapshot, selected.model)
              ? (selected.variant ?? selectVariant(snapshot, selected.model))
              : undefined,
          )
          .pipe(Effect.andThen(session.setModel(params.sessionId, selected.model)))
        recordSessionSnapshot(params.sessionId, activeLoaded, { stateOpSeq: loaded.seq })
      }),
    )
    return {}
  })

  return {
    initialize,
    authenticate,
    newSession,
    loadSession,
    listSessions,
    resumeSession,
    closeSession,
    forkSession,
    setSessionConfigOption,
    setSessionMode,
    setSessionModel,
    prompt: Effect.fn("ACP.prompt")(function* (params: PromptRequest) {
      const initial = yield* session.get(params.sessionId)
      const loaded = yield* loadDirectorySnapshot(initial.cwd)
      const { current, snapshot, selected } = yield* sessionLocks.withLock(params.sessionId)(
        Effect.gen(function* () {
          const reconciled = yield* reconcileSessionSnapshotLocked(params.sessionId, loaded)
          const resolved = resolveActiveModel(reconciled.state.model, reconciled.snapshot)
          let state = reconciled.state
          if (!state.model || resolved.fellBack) {
            // 首次或旧引用失效（切模型重建）：把 session 引用切到当前生效模型，
            // 后续 prompt 不再走回退分支
            state = yield* session.setModel(params.sessionId, resolved.model)
          }
          return { current: state, snapshot: reconciled.snapshot, selected: resolved.model }
        }),
      )
      const variant = current.variant ?? selectVariant(snapshot, selected)
      const modeId = current.modeId ?? (snapshot.availableModes.length > 0 ? snapshot.defaultModeID : undefined)
      const parts = promptContentToParts(params.prompt)
      const command = detectSlashCommand(parts)
      // Omit the empty-catalog placeholder so the server surfaces ProviderNoProvidersError instead of looking up "unknown/unknown".
      const model = isPlaceholderModel(selected)
        ? undefined
        : {
            providerID: selected.providerID,
            modelID: selected.modelID,
          }

      if (!command) {
        // Build system prompt from session state (set during newSession from _meta.systemPrompt)
        const systemField = (() => {
          const sp = current.systemPrompt
          if (!sp) return undefined
          if (typeof sp === "string") return sp
          return sp.append
        })()
        const response = yield* request(
          () =>
            input.sdk.session.prompt(
              {
                sessionID: current.id,
                ...(model ? { model } : {}),
                ...(variant ? { variant } : {}),
                parts,
                ...(modeId ? { agent: modeId } : {}),
                directory: current.cwd,
                ...(systemField ? { system: systemField } : {}),
              },
              { throwOnError: true },
            ),
          "session",
        )
        yield* sendUsageUpdate(input.usage, input.sdk, input.connection, current.id, current.cwd)
        return yield* promptResponse(
          response.info.role === "assistant" ? response.info : undefined,
          params.messageId,
        )
      }

      const known = snapshot.availableCommands.find((item) => item.name === command.name)
      if (known) {
        const response = yield* request(
          () =>
            input.sdk.session.command(
              {
                sessionID: current.id,
                command: known.name,
                arguments: command.args,
                ...(model ? { model: `${model.providerID}/${model.modelID}` } : {}),
                ...(variant ? { variant } : {}),
                ...(modeId ? { agent: modeId } : {}),
                directory: current.cwd,
              },
              { throwOnError: true },
            ),
          "session",
        )
        yield* sendUsageUpdate(input.usage, input.sdk, input.connection, current.id, current.cwd)
        return yield* promptResponse(
          response.info.role === "assistant" ? response.info : undefined,
          params.messageId,
        )
      }

      if (command.name === "compact") {
        if (!model) {
          return yield* new ACPError.ServiceFailureError({
            service: "session",
            safeMessage: Provider.NO_PROVIDERS_MESSAGE,
          })
        }
        yield* request(
          () =>
            input.sdk.session.summarize(
              {
                sessionID: current.id,
                directory: current.cwd,
                providerID: model.providerID,
                modelID: model.modelID,
              },
              { throwOnError: true },
            ),
          "session",
        )
      }

      yield* sendUsageUpdate(input.usage, input.sdk, input.connection, current.id, current.cwd)
      return yield* promptResponse(undefined, params.messageId)
    }),
    cancel,
  }
}

function makeSessionService() {
  return ManagedRuntime.make(ACPSession.defaultLayer).runSync(
    ACPSession.Service.use((service) => Effect.succeed(service)),
  )
}

function makeDirectoryService(sdk: OpencodeClient) {
  return ManagedRuntime.make(
    Directory.layer.pipe(
      Layer.provide(
        Layer.succeed(
          Directory.Loader,
          Directory.Loader.of({
            load: (directory) => request(() => loadDirectorySnapshot(sdk, directory), "directory"),
          }),
        ),
      ),
    ),
  ).runSync(Directory.Service.use((service) => Effect.succeed(service)))
}

function makeUsageService(sdk: OpencodeClient) {
  const limits = new Map<string, Promise<number | undefined>>()
  const contextLimit: UsageService.Interface["contextLimit"] = Effect.fn("ACP.promptUsage.contextLimit")(
    function* (params) {
      const key = `${params.directory}\u0000${params.providerID}\u0000${params.modelID}`
      const current = limits.get(key)
      if (current) return yield* Effect.promise(() => current)

      const next = sdk.config
        .providers({ directory: params.directory }, { throwOnError: true })
        .then((response) => {
          const providers = Object.fromEntries(
            (response.data?.providers ?? []).map((provider) => [provider.id, provider]),
          ) as Record<ProviderV2.ID, Provider.Info>
          return UsageService.findContextLimit(providers, params.providerID, params.modelID)
        })
        .catch(() => undefined)
      limits.set(key, next)
      return yield* Effect.promise(() => next)
    },
  )

  const sendUpdate: UsageService.Interface["sendUpdate"] = Effect.fn("ACP.promptUsage.sendUpdate")(function* (params) {
    const messages = yield* request(
      () =>
        sdk.session.messages(
          {
            sessionID: params.sessionID,
            directory: params.directory,
          },
          { throwOnError: true },
        ),
      "session",
    ).pipe(
      Effect.map((messages) => messages as readonly UsageService.SessionMessage[]),
      Effect.catch((error) =>
        Effect.logError("failed to fetch messages for usage update", { error: error }).pipe(Effect.as(undefined)),
      ),
    )
    if (!messages) return

    const message = UsageService.latestAssistantMessage(messages)
    if (!message?.providerID || !message.modelID) return

    const size = yield* contextLimit({
      directory: params.directory,
      providerID: ProviderV2.ID.make(message.providerID),
      modelID: ModelV2.ID.make(message.modelID),
    })
    if (!size) return

    yield* Effect.promise(() =>
      params.connection
        .sessionUpdate({
          sessionId: params.sessionID,
          update: {
            sessionUpdate: "usage_update",
            used: message.tokens.input + message.tokens.cache.read,
            size,
            cost: { amount: UsageService.totalSessionCost(messages), currency: "USD" },
          },
        })
        .catch(() => {}),
    )
  })

  return UsageService.Service.of({
    buildUsage: UsageService.buildUsage,
    latestAssistantMessage: UsageService.latestAssistantMessage,
    totalSessionCost: UsageService.totalSessionCost,
    contextLimit,
    sendUpdate,
  })
}

function replayMessages(subscription: ACPEvent.Subscription | undefined, messages: SessionMessageResponse[]) {
  if (!subscription) return Effect.void
  return Effect.promise(async () => {
    for (const message of messages) {
      await subscription.replayMessage(message).catch(() => {})
    }
  })
}

type ConfigState = {
  readonly model: Directory.DefaultModel
  readonly variant?: string
  readonly modeId?: string
}

type SdkResponse<T> = {
  readonly data?: T
  readonly error?: unknown
  readonly response?: { readonly headers?: Pick<Headers, "get"> }
}

type MessageInfo = {
  readonly role?: Message["role"]
  readonly model?: Extract<Message, { role: "user" }>["model"]
  readonly providerID?: Extract<Message, { role: "assistant" }>["providerID"]
  readonly modelID?: Extract<Message, { role: "assistant" }>["modelID"]
  readonly variant?: Extract<Message, { role: "assistant" }>["variant"]
  readonly mode?: Extract<Message, { role: "assistant" }>["mode"]
  readonly agent?: Message["agent"]
}

type AssistantInfo =
  | (UsageService.AssistantTokenCost & {
      readonly providerID?: string
      readonly error?: ACPError.AssistantError
    })
  | undefined

function requestWithTicket<T>(fn: () => Promise<T | SdkResponse<T>>, service?: string) {
  return Effect.tryPromise({
    try: async () => {
      const result = await fn()
      const ticket = extractMcpTicket(result)
      if (isSdkResponse<T>(result)) {
        if (result.error) throw result.error
        if (result.data !== undefined) return { data: result.data, ticket }
      }
      return { data: result as T, ticket }
    },
    catch: (error) => fromUnknownError(error, service),
  })
}

function request<T>(fn: () => Promise<T | SdkResponse<T>>, service?: string) {
  return requestWithTicket(fn, service).pipe(Effect.map((item) => item.data))
}

function profiledRequestWithTicket<T>(name: string, fn: () => Promise<T | SdkResponse<T>>, service?: string) {
  return requestWithTicket(() => ACPProfile.measure(name, fn), service)
}

function profiledRequest<T>(name: string, fn: () => Promise<T | SdkResponse<T>>, service?: string) {
  return request(() => ACPProfile.measure(name, fn), service)
}

async function loadDirectorySnapshot(sdk: OpencodeClient, directory: string) {
  return ACPProfile.measure("acp.directory.load", async () => {
    const [providersResponse, agentsResponse, commandsResponse, skillsResponse, configResponse] = await Promise.all([
      ACPProfile.measure("acp.directory.provider.list", () =>
        sdk.config.providers({ directory }, { throwOnError: true }),
      ),
      ACPProfile.measure("acp.directory.mode.defaultAgent.load", () =>
        sdk.app.agents({ directory }, { throwOnError: true }),
      ),
      ACPProfile.measure("acp.directory.command.list", () => sdk.command.list({ directory }, { throwOnError: true })),
      ACPProfile.measure("acp.directory.skill.list", () => sdk.app.skills({ directory }, { throwOnError: true })),
      ACPProfile.measure("acp.directory.defaultModel.config", () =>
        sdk.config.get({ directory }, { throwOnError: true }).catch(() => undefined),
      ),
    ])
    const providersData = providersResponse.data!
    const agents = agentsResponse.data!
    const commandsData = commandsResponse.data!
    const skills = skillsResponse.data!
    const providers = Object.fromEntries(providersData.providers.map((provider) => [provider.id, provider])) as Record<
      ProviderV2.ID,
      Provider.Info
    >
    const configuredModelRaw = configResponse?.data?.model
    const configuredModel = configuredModelRaw ? Provider.parseModel(configuredModelRaw) : undefined
    const declared = Array.from(
      new Set([...Object.keys(configResponse?.data?.provider ?? {}), ...(configResponse?.data?.enabled_providers ?? [])]),
    )
    const configuredProviders = Array.from(
      new Set([...declared, ...(configuredModel ? [configuredModel.providerID] : [])]),
    ).map((id) => ProviderV2.ID.make(id))
    const customEndpointModels = Directory.customEndpointModelsFromConfig(
      configResponse?.data?.provider as Record<
        string,
        {
          api?: string
          npm?: string
          options?: Record<string, unknown>
          models?: Record<string, { provider?: { api?: string; npm?: string } }>
        }
      >,
    )
    const defaultModelStarted = performance.now()
    const defaultModel = defaultModelFromConfig(configuredModelRaw, providers, declared, customEndpointModels)
    ACPProfile.duration("acp.directory.defaultModel.resolve", defaultModelStarted, { configured: !!defaultModel })
    const modes = agents
      .filter((agent) => agent.mode !== "subagent" && agent.hidden !== true)
      .map((agent) => ({
        id: agent.name,
        name: agent.name,
        ...(agent.description ? { description: agent.description } : {}),
      }))
    const commands = [
      ...commandsData,
      ...skills
        .filter((skill) => !commandsData.some((command) => command.name === skill.name))
        .map((skill) => ({
          name: skill.name,
          description: skill.description,
          source: "skill" as const,
          template: skill.content,
          hints: [],
        })),
    ] as Command.Info[]

    const snapshot = Directory.build({
      directory,
      providers,
      modes,
      defaultModeID: agents.find((agent) => agent.mode === "primary" && agent.hidden !== true)?.name ?? "build",
      commands: commands.toSorted((a, b) => a.name.localeCompare(b.name)),
      ...(defaultModel ? { defaultModel } : {}),
      ...(configuredModel ? { configuredModel } : {}),
      ...(configuredProviders.length ? { configuredProviders } : {}),
      ...(Object.keys(customEndpointModels).length ? { customEndpointModels } : {}),
    })
    const ticket = earliestMcpTicket(
      [providersResponse, agentsResponse, commandsResponse, skillsResponse, configResponse].map(extractMcpTicket),
    )
    if (ticket) snapshotTickets.set(snapshot, ticket)
    return snapshot
  })
}

function placeholderModel(): Directory.DefaultModel {
  return { providerID: "unknown" as ProviderV2.ID, modelID: "unknown" as ModelV2.ID }
}

function defaultModelFromConfig(
  configuredModel: string | undefined,
  providers: Record<ProviderV2.ID, Provider.Info>,
  declared: readonly string[],
  customEndpointModels: Readonly<Record<string, readonly string[]>> = {},
): Directory.DefaultModel | undefined {
  const configured = configuredModel ? Provider.parseModel(configuredModel) : undefined
  // 直接信任 config 下发的模型（v1.2.0 行为）：provider 由 custom loader 从 env 按需实例化，
  // 不要求模型项预注册——否则 openai-compatible/<custom-model> 等未预置模型会回退到 opencode/big-pickle。
  if (configured) return configured

  // Same rule as the server's Provider.defaultModel(): once config declares providers, only they are
  // default candidates; with empty config, only config/env providers qualify (never historical auth.json logins).
  const candidates = declared.length
    ? Object.values(providers).filter((provider) => declared.includes(provider.id))
    : Object.values(providers).filter((provider) => provider.source === "config" || provider.source === "env")

  // First-session ACP startup must not scan historical sessions just to infer
  // a default. Configured model, then sorted best model keep the protocol
  // response deterministic without extra session/message reads.
  const best = Provider.sort(
    candidates.flatMap((provider) => {
      const restricted = customEndpointModels[provider.id]
      return Object.values(provider.models).filter((model) => !restricted || restricted.includes(model.id))
    }),
  )[0]
  if (best) return { providerID: best.providerID, modelID: best.id }
  // No eligible provider has a model: leave the choice to the server, which reports why.
  return placeholderModel()
}

function selectDefaultModel(snapshot: Directory.Snapshot) {
  if (snapshot.defaultModel) return snapshot.defaultModel
  const model = snapshot.modelOptions.find((item) => {
    const p = snapshot.providers[item.providerID]
    return p?.source === "config" || p?.source === "env"
  })
  if (model) return { providerID: model.providerID, modelID: model.modelID }
  return placeholderModel()
}

function isPlaceholderModel(ref: { providerID: ProviderV2.ID; modelID: ModelV2.ID }) {
  return ref.providerID === "unknown" && ref.modelID === "unknown"
}

function sameModel(
  a: { providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined,
  b: { providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined,
) {
  return Boolean(a && b && a.providerID === b.providerID && a.modelID === b.modelID)
}

function snapshotConfigSignature(snapshot: Directory.Snapshot): string {
  return JSON.stringify({
    configuredModel: snapshot.configuredModel ?? null,
    configuredModelOrigin: snapshot.configuredModel
      ? (Provider.modelEndpointOrigin(snapshot.providers, snapshot.configuredModel) ?? null)
      : null,
    configuredProviders: snapshot.configuredProviders ?? null,
    customEndpointModels: snapshot.customEndpointModels ?? null,
    defaultModel: snapshot.defaultModel ?? null,
    defaultModelOrigin: snapshot.defaultModel
      ? (Provider.modelEndpointOrigin(snapshot.providers, snapshot.defaultModel) ?? null)
      : null,
  })
}

function snapshotConfigChanged(
  prev: Directory.Snapshot,
  next: Directory.Snapshot,
  activeModel: Directory.DefaultModel | undefined,
): boolean {
  if (snapshotConfigSignature(prev) !== snapshotConfigSignature(next)) return true
  if (!activeModel) return false
  if (prev.providers[activeModel.providerID]?.source !== next.providers[activeModel.providerID]?.source) {
    return true
  }
  return (
    Provider.modelEndpointOrigin(prev.providers, activeModel) !==
    Provider.modelEndpointOrigin(next.providers, activeModel)
  )
}

/**
 * 恢复历史会话（load/resume/fork）时解析模型引用：仅允许沿用已授权提供方且与配置默认模型
 * 同端点来源的模型，否则回退当前默认模型，防止历史会话向公网发送请求。
 */
function resolveRestoredModel(
  ref: { providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined,
  snapshot: Directory.Snapshot,
) {
  if (!ref) return { model: selectDefaultModel(snapshot), fellBack: false }
  if (snapshot.configuredProviders?.length) {
    if (!snapshot.configuredProviders.includes(ref.providerID)) {
      return { model: selectDefaultModel(snapshot), fellBack: true }
    }
  } else {
    const refProvider = snapshot.providers[ref.providerID]
    if (!refProvider || (refProvider.source !== "config" && refProvider.source !== "env")) {
      return { model: selectDefaultModel(snapshot), fellBack: true }
    }
  }
  const restricted = snapshot.customEndpointModels?.[ref.providerID]
  if (restricted && !restricted.includes(ref.modelID)) {
    return { model: selectDefaultModel(snapshot), fellBack: true }
  }
  if (snapshot.configuredModel && !sameModel(ref, snapshot.configuredModel)) {
    const refOrigin = Provider.modelEndpointOrigin(snapshot.providers, ref)
    const configuredOrigin = Provider.modelEndpointOrigin(snapshot.providers, snapshot.configuredModel)
    if (
      ref.providerID !== snapshot.configuredModel.providerID ||
      refOrigin === undefined ||
      configuredOrigin === undefined ||
      refOrigin !== configuredOrigin
    ) {
      return { model: selectDefaultModel(snapshot), fellBack: true }
    }
  }
  const exists = snapshot.modelOptions.some((m) => m.providerID === ref.providerID && m.modelID === ref.modelID)
  if (exists) return { model: ref, fellBack: false }
  return { model: selectDefaultModel(snapshot), fellBack: true }
}

/**
 * 执行 prompt 时校验当前会话模型：会话启动/恢复后已由 resolveRestoredModel 规范化，
 * 若用户在会话中通过 set_config_option / set_model 显式切换过模型，只要仍在可用列表中就必须遵守。
 */
function resolveActiveModel(
  ref: { providerID: ProviderV2.ID; modelID: ModelV2.ID } | undefined,
  snapshot: Directory.Snapshot,
) {
  if (!ref) return { model: selectDefaultModel(snapshot), fellBack: false }
  if (sameModel(ref, snapshot.defaultModel)) return { model: ref, fellBack: false }
  const exists = snapshot.modelOptions.some((m) => m.providerID === ref.providerID && m.modelID === ref.modelID)
  if (exists) return { model: ref, fellBack: false }
  return { model: selectDefaultModel(snapshot), fellBack: true }
}

function detectSlashCommand(parts: ReturnType<typeof promptContentToParts>) {
  const text = parts
    .filter((part): part is Extract<(typeof parts)[number], { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("")
    .trim()
  if (!text.startsWith("/")) return

  const [name, ...rest] = text.slice(1).split(/\s+/)
  if (!name) return
  return { name, args: rest.join(" ").trim() }
}

function promptResponse(
  info: AssistantInfo,
  messageId: string | null | undefined,
): Effect.Effect<PromptResponse, ACPError.Error> {
  return Effect.gen(function* () {
    const error = info?.error
    if (!error) {
      return {
        stopReason: "end_turn",
        ...(info ? { usage: UsageService.buildUsage(info) } : {}),
        ...(messageId ? { userMessageId: messageId } : {}),
        _meta: {},
      }
    }
    // A turn ends with EITHER a response (stopReason) OR a JSON-RPC error —
    // never both. Map the provider error to the semantically-matching
    // termination so clients can tell a billing failure from a normal turn.
    const mapped = ACPError.mapAssistantError(error, { providerID: info?.providerID })
    if (mapped.kind === "stop") {
      return {
        stopReason: mapped.stopReason,
        ...(info ? { usage: UsageService.buildUsage(info) } : {}),
        ...(messageId ? { userMessageId: messageId } : {}),
        _meta: { error: { ...mapped.meta } },
      }
    }
    return yield* Effect.fail(mapped.error)
  })
}

function sendUsageUpdate(
  usage: UsageService.Interface | undefined,
  sdk: OpencodeClient,
  connection: ServiceConnection | undefined,
  sessionID: string,
  directory: string,
) {
  if (!connection) return Effect.void
  return (usage ?? makeUsageService(sdk)).sendUpdate({
    connection,
    sessionID,
    directory,
  })
}

function selectVariant(snapshot: Directory.Snapshot, model: Directory.DefaultModel) {
  const variants = Directory.variants(snapshot, model)
  if (!variants) return
  if (variants.default) return "default"
  return Object.keys(variants)[0]
}

function configOptions(snapshot: Directory.Snapshot, session: ConfigState) {
  return buildConfigOptions({
    providers: Object.values(snapshot.providers),
    currentModel: session.model,
    currentVariant: session.variant,
    modes: snapshot.availableModes,
    currentModeId: session.modeId,
  })
}

function parseSelectedModel(snapshot: Directory.Snapshot, modelId: string) {
  const selected = parseModelSelection(modelId, Object.values(snapshot.providers))
  const provider = snapshot.providers[ProviderV2.ID.make(selected.model.providerID)]
  const model = provider?.models[ModelV2.ID.make(selected.model.modelID)]
  if (!model) {
    return Effect.fail(
      new ACPError.InvalidModelError({
        providerId: selected.model.providerID,
        modelId,
      }),
    )
  }
  if (selected.variant && !model.variants?.[selected.variant]) {
    return Effect.fail(new ACPError.InvalidEffortError({ effort: selected.variant }))
  }
  return Effect.succeed({
    model: {
      providerID: provider.id,
      modelID: model.id,
    },
    variant: selected.variant,
  })
}

function sendAvailableCommands(
  connection: Pick<AgentSideConnection, "sessionUpdate"> | undefined,
  sessionId: string,
  snapshot: Directory.Snapshot,
) {
  if (!connection) return Effect.void
  return Effect.sync(() => {
    setTimeout(() => {
      void connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "available_commands_update",
          availableCommands: snapshot.availableCommands.map((command) => ({
            name: command.name,
            description: command.description ?? "",
          })),
        },
      })
    }, 0)
  })
}

function registerMcpServers(
  sdk: OpencodeClient,
  directory: string,
  sessionId: string,
  servers: readonly McpServer[],
  mcpVersion?: { clientId: string; seq: number; ticket?: McpServerTicket },
  isStale?: () => boolean,
  onDispatch?: () => void,
) {
  if (isStale?.()) return Effect.void
  const started = performance.now()
  const deduped = new Map<string, { server: McpServer; config: ReturnType<typeof mcpConfig> }>()
  for (const server of servers) {
    deduped.set(server.name, { server, config: mcpConfig(server) })
  }
  const entries = Array.from(deduped.values())
  const buildHeaders = (ticket?: McpServerTicket) =>
    mcpVersion
      ? {
          ...(ticket ? { "x-opencode-mcp-epoch": ticket.epoch } : {}),
          "x-opencode-mcp-client": mcpVersion.clientId,
          "x-opencode-mcp-seq": String(ticket ? ticket.seq : mcpVersion.seq),
          "x-opencode-mcp-session": sessionId,
        }
      : undefined

  return Effect.all(
    entries.map((entry) =>
      Effect.suspend(() => {
        if (isStale?.()) return Effect.void
        onDispatch?.()
        const initialTicket = mcpVersion?.ticket
        const send = (ticket?: McpServerTicket) => {
          const headers = buildHeaders(ticket)
          return sdk.mcp.add(
            {
              directory,
              name: entry.server.name,
              config: entry.config,
            },
            {
              throwOnError: false,
              ...(headers ? { headers } : {}),
            },
          )
        }
        return Effect.tryPromise({
          try: async () => {
            const result = await send(initialTicket)
            if (isSdkResponse(result) && result.error) {
              const status = (result as { response?: { status?: number } }).response?.status
              const retryTicket = extractMcpTicket(result)
              if (
                status === 409 &&
                initialTicket &&
                retryTicket &&
                retryTicket.epoch !== initialTicket.epoch &&
                !isStale?.()
              ) {
                await send(retryTicket)
              }
            }
          },
          catch: (error) => fromUnknownError(error, "mcp"),
        }).pipe(Effect.ignore)
      }),
    ),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.tap(() =>
      Effect.sync(() =>
        ACPProfile.duration("acp.mcp.register", started, {
          count: entries.length,
        }),
      ),
    ),
    Effect.asVoid,
  )
}

function mcpConfig(server: McpServer) {
  if ("type" in server) {
    return {
      type: "remote" as const,
      url: server.url,
      headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
    }
  }
  return {
    type: "local" as const,
    command: [server.command, ...server.args],
    environment: Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])),
  }
}

function restoreFromMessages(messages: readonly MessageInfo[]) {
  const user = messages.findLast(
    (message) => message.role === "user" && message.model?.providerID && message.model.modelID,
  )
  if (user?.model?.providerID && user.model.modelID) {
    return {
      model: { providerID: user.model.providerID as ProviderV2.ID, modelID: user.model.modelID as ModelV2.ID },
      variant: user.model.variant,
      modeId: user.agent,
    }
  }

  const assistant = messages.findLast((message) => message.providerID && message.modelID)
  if (assistant?.providerID && assistant.modelID) {
    return {
      model: { providerID: assistant.providerID as ProviderV2.ID, modelID: assistant.modelID as ModelV2.ID },
      variant: assistant.variant,
      modeId: assistant.mode ?? assistant.agent,
    }
  }

  return {}
}

function isSdkResponse<T>(value: T | SdkResponse<T>): value is SdkResponse<T> {
  return typeof value === "object" && value !== null && ("data" in value || "error" in value)
}

function fromUnknownError(error: unknown, service?: string): Error {
  if (isACPError(error)) return error
  if (isAuthRequired(error)) {
    return new ACPError.AuthRequiredError({ providerId: findProviderID(error) })
  }
  return ACPError.sessionFailure(error, service)
}

function isACPError(error: unknown): error is Error {
  return (
    typeof error === "object" &&
    error !== null &&
    "_tag" in error &&
    typeof error._tag === "string" &&
    error._tag.startsWith("ACP")
  )
}

function isAuthRequired(value: unknown): boolean {
  if (typeof value !== "object" || value === null) return false
  if (value instanceof Error && (value.name === "ProviderAuthError" || value.name === "LoadAPIKeyError")) return true
  if (
    value instanceof Error &&
    (value.message.includes("ProviderAuthError") || value.message.includes("LoadAPIKeyError"))
  ) {
    return true
  }
  if ("name" in value && (value.name === "ProviderAuthError" || value.name === "LoadAPIKeyError")) return true
  if ("_tag" in value && (value._tag === "ProviderAuthError" || value._tag === "LoadAPIKeyError")) return true
  if ("error" in value && isAuthRequired(value.error)) return true
  if ("data" in value && isAuthRequired(value.data)) return true
  return false
}

function findProviderID(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null) return
  if ("providerID" in value && typeof value.providerID === "string") return value.providerID
  if ("providerId" in value && typeof value.providerId === "string") return value.providerId
  if ("data" in value) return findProviderID(value.data)
  if ("error" in value) return findProviderID(value.error)
}
