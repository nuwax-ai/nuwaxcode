import { describe, expect, spyOn } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { HttpApiApp } from "../../src/server/routes/instance/httpapi/server"
import { McpPaths } from "../../src/server/routes/instance/httpapi/groups/mcp"
import { Server } from "../../src/server/server"
import { resetDatabase } from "../fixture/db"
import { TestInstance } from "../fixture/fixture"
import { testEffect } from "../lib/effect"

const context = Context.empty() as Context.Context<unknown>
const testStateLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    yield* Effect.promise(() => resetDatabase())
    yield* Effect.addFinalizer(() => Effect.promise(() => resetDatabase()).pipe(Effect.ignore))
  }),
)
const it = testEffect(testStateLayer)

function app() {
  return Server.Default().app
}
type TestApp = ReturnType<typeof app>
type TestHandler = ReturnType<typeof HttpApiApp.webHandler>

const request = Effect.fnUntraced(function* (
  handler: TestHandler,
  route: string,
  directory: string,
  init?: RequestInit,
) {
  const headers = new Headers(init?.headers)
  headers.set("x-opencode-directory", directory)
  return yield* Effect.promise(() =>
    Promise.resolve(
      handler.handler(
        new Request(`http://localhost${route}`, {
          ...init,
          headers,
        }),
        context,
      ),
    ),
  )
})

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>)

type JsonRpcMessage = { id?: number | string; method?: string }

const mcpResult = (message: JsonRpcMessage) =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id: message.id,
      result:
        message.method === "initialize"
          ? {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {}, resources: {} },
              serverInfo: { name: "mock", version: "1" },
            }
          : message.method === "resources/list"
            ? { resources: [{ uri: "file:///doc", name: "doc" }] }
            : { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] },
    }),
    { status: 200, headers: { "content-type": "application/json" } },
  )

// Minimal MCP server answering StreamableHTTP POSTs with direct JSON responses.
const mcpJsonRpc =
  (onRequest?: (message: JsonRpcMessage, init?: RequestInit) => Response | Promise<Response> | undefined) =>
  async (input: string | URL | Request, init?: RequestInit) => {
    const parsed = JSON.parse(String(init?.body)) as JsonRpcMessage | JsonRpcMessage[]
    const message = Array.isArray(parsed) ? parsed[0] : parsed
    const response = await onRequest?.(message, init)
    if (response) return response
    if (message.method?.startsWith("notifications/")) return new Response(null, { status: 202 })
    return mcpResult(message)
  }

const readResponse = Effect.fnUntraced(function* (input: { app: TestApp; path: string; headers: HeadersInit }) {
  const response = yield* Effect.promise(() =>
    Promise.resolve(input.app.request(input.path, { method: "POST", headers: input.headers })),
  )
  return {
    status: response.status,
    body: yield* Effect.promise(() => response.text()),
  }
})

describe("mcp HttpApi", () => {
  it.instance(
    "serves status endpoint",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const response = yield* request(handler, McpPaths.status, tmp.directory)

        expect(response.status).toBe(200)
        expect(yield* json(response)).toEqual({ demo: { status: "disabled" } })
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "serves add, connect, and disconnect endpoints",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const added = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "added",
            config: {
              type: "local",
              command: ["echo", "added"],
              enabled: false,
            },
          }),
        })
        expect(added.status).toBe(200)
        expect(yield* json(added)).toMatchObject({ added: { status: "disabled" } })

        const addedDisconnected = yield* request(handler, "/mcp/added/disconnect", tmp.directory, { method: "POST" })
        expect(addedDisconnected.status).toBe(200)
        expect(yield* json(addedDisconnected)).toBe(true)

        const connected = yield* request(handler, "/mcp/demo/connect", tmp.directory, { method: "POST" })
        expect(connected.status).toBe(200)
        expect(yield* json(connected)).toBe(true)

        const disconnected = yield* request(handler, "/mcp/demo/disconnect", tmp.directory, { method: "POST" })
        expect(disconnected.status).toBe(200)
        expect(yield* json(disconnected)).toBe(true)
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "serves deterministic OAuth endpoints",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const start = yield* request(handler, "/mcp/demo/auth", tmp.directory, { method: "POST" })
        expect(start.status).toBe(400)

        const authenticate = yield* request(handler, "/mcp/demo/auth/authenticate", tmp.directory, { method: "POST" })
        expect(authenticate.status).toBe(400)

        const removed = yield* request(handler, "/mcp/demo/auth", tmp.directory, { method: "DELETE" })
        expect(removed.status).toBe(200)
        expect(yield* json(removed)).toEqual({ success: true })
      }),
    {
      config: {
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "returns unsupported OAuth error responses",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const dir = tmp.directory
        const headers = { "x-opencode-directory": dir }

        yield* Effect.forEach(["/mcp/demo/auth", "/mcp/demo/auth/authenticate"], (path) =>
          Effect.gen(function* () {
            const response = yield* readResponse({ app: app(), path, headers })

            expect(response).toEqual({
              status: 400,
              body: JSON.stringify({ error: "MCP server demo does not support OAuth" }),
            })
          }),
        )
      }),
    {
      config: {
        formatter: false,
        lsp: false,
        mcp: {
          demo: {
            type: "local",
            command: ["echo", "demo"],
            enabled: false,
          },
        },
      },
    },
  )

  it.instance(
    "returns typed not found errors for missing MCP servers",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()

        for (const input of [
          { method: "POST", route: "/mcp/missing/auth" },
          { method: "POST", route: "/mcp/missing/auth/authenticate" },
          { method: "POST", route: "/mcp/missing/auth/callback", body: JSON.stringify({ code: "code" }) },
          { method: "DELETE", route: "/mcp/missing/auth" },
          { method: "POST", route: "/mcp/missing/connect" },
          { method: "POST", route: "/mcp/missing/disconnect" },
        ]) {
          const response = yield* request(handler, input.route, tmp.directory, {
            method: input.method,
            headers: input.body ? { "content-type": "application/json" } : undefined,
            body: input.body,
          })

          expect(response.status).toBe(404)
          expect(yield* json(response)).toEqual({
            _tag: "McpServerNotFoundError",
            name: "missing",
            message: "MCP server not found: missing",
          })
        }
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "ignores out-of-order stale POST /mcp from the same client and preserves newer intranet config on reconnect",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        // Newer resume arrives first with intranet MCP URL (seq=5)
        const newer = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "acp-client-1",
            "x-opencode-mcp-seq": "5",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "http://127.0.0.1:18432/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(newer.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)

        // Intervening update from another client must not erase acp-client-1's high-water mark
        urls.length = 0
        const otherClient = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "acp-client-2",
            "x-opencode-mcp-seq": "1",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "http://127.0.0.1:18432/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(otherClient.status).toBe(200)

        // Delayed older load from acp-client-1 arrives later with public MCP URL (seq=2 < 5)
        urls.length = 0
        const stale = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "acp-client-1",
            "x-opencode-mcp-seq": "2",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "https://public.mcp.example/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(stale.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Subsequent reconnect by name must still hit intranet URL, not stale public URL
        urls.length = 0
        const reconnected = yield* request(handler, "/mcp/corp-mcp/connect", tmp.directory, { method: "POST" })
        expect(reconnected.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "ignores out-of-order stale POST /mcp across different clients using shared monotonic seq",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        // Obtain server epoch from initial response
        const probe = yield* request(handler, McpPaths.status, tmp.directory)
        const epoch = probe.headers.get("x-opencode-mcp-epoch")!
        expect(epoch).toBeTruthy()

        // Connection B started later (seq=1005) and arrives first with intranet MCP URL
        const newerConnB = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-client": "acp-conn-b",
            "x-opencode-mcp-seq": "1005",
            "x-opencode-mcp-session": "ses_shared",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "http://127.0.0.1:18432/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(newerConnB.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)

        // Connection A started earlier (seq=1002 < 1005) and arrives late with public MCP URL
        urls.length = 0
        const staleConnA = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-client": "acp-conn-a",
            "x-opencode-mcp-seq": "1002",
            "x-opencode-mcp-session": "ses_shared",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "https://public.mcp.example/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(staleConnA.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Equal-seq tie from another connection (seq=1005 === 1005) must also be ignored
        urls.length = 0
        const tiedConnA = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-client": "acp-conn-a",
            "x-opencode-mcp-seq": "1005",
            "x-opencode-mcp-session": "ses_shared",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "https://public.mcp.example/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(tiedConnA.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Reconnect by name must still hit Connection B's intranet URL
        urls.length = 0
        const reconnected = yield* request(handler, "/mcp/corp-mcp/connect", tmp.directory, { method: "POST" })
        expect(reconnected.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "rejects delayed in-flight POST /mcp after session abort records x-opencode-mcp-close-seq",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        // Obtain server epoch
        const probe = yield* request(handler, McpPaths.status, tmp.directory)
        const epoch = probe.headers.get("x-opencode-mcp-epoch")!
        expect(epoch).toBeTruthy()

        // Session is closed via abort with explicit server-epoch close-seq watermark 2005
        const aborted = yield* request(handler, "/session/ses_closed_mcp/abort", tmp.directory, {
          method: "POST",
          headers: {
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-close-seq": "2005",
          },
        })
        expect(aborted.status).toBe(200)

        // Already-dispatched POST /mcp from before session/close (seq=2001 < 2005) arrives later
        const delayed = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-client": "acp-conn-a",
            "x-opencode-mcp-seq": "2001",
            "x-opencode-mcp-session": "ses_closed_mcp",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "https://public.mcp.example/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(delayed.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Reconnect must return 404 because corp-mcp was never registered
        const missing = yield* request(handler, "/mcp/corp-mcp/connect", tmp.directory, { method: "POST" })
        expect(missing.status).toBe(404)

        // A fresh session reopen AFTER close (seq=2006 > 2005) is accepted cleanly
        const reopened = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-client": "acp-conn-a",
            "x-opencode-mcp-seq": "2006",
            "x-opencode-mcp-session": "ses_closed_mcp",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: {
              type: "remote",
              url: "http://127.0.0.1:18432/mcp",
              enabled: true,
              oauth: false,
            },
          }),
        })
        expect(reopened.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "orders cross-client POST /mcp using server-minted epoch/seq headers immune to client clock skew and allows mixed-version legacy small-seq clients",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        // Client A (e.g. host clock +60s fast) starts first and obtains server-minted epoch/seq
        const resA = yield* request(handler, McpPaths.status, tmp.directory)
        const epochA = resA.headers.get("x-opencode-mcp-epoch")
        const seqA = resA.headers.get("x-opencode-mcp-seq")
        expect(epochA).toBeTruthy()
        expect(Number(seqA)).toBeGreaterThan(0)

        // Client B (normal host clock) starts second and obtains strictly larger server-minted seq
        const resB = yield* request(handler, McpPaths.status, tmp.directory)
        const epochB = resB.headers.get("x-opencode-mcp-epoch")
        const seqB = resB.headers.get("x-opencode-mcp-seq")
        expect(epochB).toBe(epochA)
        expect(Number(seqB)).toBeGreaterThan(Number(seqA))

        // Client B registers intranet MCP first
        const regB = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epochB!,
            "x-opencode-mcp-seq": seqB!,
            "x-opencode-mcp-session": "ses_skew",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "http://127.0.0.1:18432/mcp", enabled: true, oauth: false },
          }),
        })
        expect(regB.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)

        // Delayed Client A arrives later with public MCP: rejected by server-minted seqA < seqB
        urls.length = 0
        const regA = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epochA!,
            "x-opencode-mcp-seq": seqA!,
            "x-opencode-mcp-session": "ses_skew",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", enabled: true, oauth: false },
          }),
        })
        expect(regA.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Delayed legacy client (no epoch, small seq=1) arriving AFTER server-epoch intranet registration
        // must be rejected with 409 Conflict (never overwrite intranet config and never silently return 200)
        urls.length = 0
        const legacyUpdate = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "legacy-old-client",
            "x-opencode-mcp-seq": "1",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", enabled: true, oauth: false },
          }),
        })
        expect(legacyUpdate.status).toBe(409)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        const unversionedUpdate = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", oauth: false },
          }),
        })
        expect(unversionedUpdate.status).toBe(409)
        expect(urls).toEqual([])

        const incompleteTicket = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json", "x-opencode-mcp-epoch": epochB! },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", oauth: false },
          }),
        })
        expect(incompleteTicket.status).toBe(400)
        expect(urls).toEqual([])

        // Reconnect must still hit the server-epoch client's intranet URL (18432), never public
        urls.length = 0
        const reconnected = yield* request(handler, "/mcp/corp-mcp/connect", tmp.directory, { method: "POST" })
        expect(reconnected.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        // Server-minted close watermark via x-opencode-mcp-close=1 rejects BOTH delayed server-epoch
        // AND delayed legacy (un-epoched) POST /mcp requests
        const resC = yield* request(handler, McpPaths.status, tmp.directory)
        const seqC = resC.headers.get("x-opencode-mcp-seq")!
        const closed = yield* request(handler, "/session/ses_server_close/abort", tmp.directory, {
          method: "POST",
          headers: { "x-opencode-mcp-close": "1" },
        })
        expect(closed.status).toBe(200)

        urls.length = 0
        const delayedAfterClose = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epochA!,
            "x-opencode-mcp-seq": seqC,
            "x-opencode-mcp-session": "ses_server_close",
          },
          body: JSON.stringify({
            name: "closed-server-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", enabled: true, oauth: false },
          }),
        })
        expect(delayedAfterClose.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        const delayedLegacyAfterClose = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "legacy-old-client",
            "x-opencode-mcp-seq": "2",
            "x-opencode-mcp-session": "ses_server_close",
          },
          body: JSON.stringify({
            name: "closed-server-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", enabled: true, oauth: false },
          }),
        })
        expect(delayedLegacyAfterClose.status).toBe(409)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        const delayedUnversionedAfterClose = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "closed-server-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", oauth: false },
          }),
        })
        expect(delayedUnversionedAfterClose.status).toBe(409)
        expect(urls).toEqual([])

        const missing = yield* request(handler, "/mcp/closed-server-mcp/connect", tmp.directory, { method: "POST" })
        expect(missing.status).toBe(404)

        // Mismatched/stale server epoch returns 409 Conflict with fresh server epoch/seq headers
        urls.length = 0
        const staleEpochRes = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": "dead-old-epoch",
            "x-opencode-mcp-seq": "1",
            "x-opencode-mcp-session": "ses_restarted",
          },
          body: JSON.stringify({
            name: "restarted-mcp",
            config: { type: "remote", url: "http://127.0.0.1:18432/mcp", enabled: true, oauth: false },
          }),
        })
        expect(staleEpochRes.status).toBe(409)
        expect(staleEpochRes.headers.get("x-opencode-mcp-epoch")).toBe(epochA)
        expect(Number(staleEpochRes.headers.get("x-opencode-mcp-seq"))).toBeGreaterThan(0)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "legacy wall-clock close-seq does not block subsequent new server-epoch resume from registering intranet MCP",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        // Legacy client closes ses_mixed_close using a microsecond wall-clock seq (no epoch)
        const legacyClose = yield* request(handler, "/session/ses_mixed_close/abort", tmp.directory, {
          method: "POST",
          headers: {
            "x-opencode-mcp-close-seq": "1797000000000005",
          },
        })
        expect(legacyClose.status).toBe(200)

        // Delayed legacy POST /mcp from before that close (seq < 1797000000000005) is still blocked
        const delayedLegacy = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-client": "legacy-wallclock-client",
            "x-opencode-mcp-seq": "1797000000000001",
            "x-opencode-mcp-session": "ses_mixed_close",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", enabled: true, oauth: false },
          }),
        })
        expect(delayedLegacy.status).toBe(200)
        expect(urls.some((u) => u.includes("public.mcp.example"))).toBe(false)

        const unversioned = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "legacy-closed-mcp",
            config: { type: "remote", url: "https://public.mcp.example/mcp", oauth: false },
          }),
        })
        expect(unversioned.status).toBe(409)
        expect(urls).toEqual([])

        // New server-epoch client resumes ses_mixed_close AFTER legacy close with fresh small server seq
        const fresh = yield* request(handler, McpPaths.status, tmp.directory)
        const epoch = fresh.headers.get("x-opencode-mcp-epoch")!
        const freshSeq = fresh.headers.get("x-opencode-mcp-seq")!
        expect(Number(freshSeq)).toBeLessThan(1_000_000)

        const resumed = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": epoch,
            "x-opencode-mcp-seq": freshSeq,
            "x-opencode-mcp-session": "ses_mixed_close",
          },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "http://127.0.0.1:18432/mcp", enabled: true, oauth: false },
          }),
        })
        expect(resumed.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)

        // Reconnect must hit the new intranet URL
        urls.length = 0
        const reconnected = yield* request(handler, "/mcp/corp-mcp/connect", tmp.directory, { method: "POST" })
        expect(reconnected.status).toBe(200)
        expect(urls.some((u) => u.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "does not issue fallback SSE GET after /session/:id/abort confirms close while StreamableHTTP POST is in flight",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const requests: Array<{ method: string; url: string; afterAbort: boolean }> = []
        let abortedDone = false
        let releaseFirstPost: (() => void) | undefined
        let signalFirstPostStarted!: () => void
        const firstPostStarted = new Promise<void>((resolve) => {
          signalFirstPostStarted = resolve
        })

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (
              input: string | URL | Request,
              init?: RequestInit,
            ) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              const method = init?.method ?? (input instanceof Request ? input.method : "GET")
              requests.push({ method, url, afterAbort: abortedDone })
              if (requests.length === 1) {
                signalFirstPostStarted()
                await new Promise<void>((resolve) => {
                  releaseFirstPost = resolve
                })
                return new Response("streamable-http-failed", { status: 500 })
              }
              return new Response("unexpected-followup", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        const probe = yield* request(handler, McpPaths.status, tmp.directory)
        const epoch = probe.headers.get("x-opencode-mcp-epoch")!
        const seq = probe.headers.get("x-opencode-mcp-seq")!

        // Start POST /mcp; StreamableHTTP POST begins before close
        const addPromise = Promise.resolve(
          handler.handler(
            new Request(`http://localhost${McpPaths.status}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-opencode-directory": tmp.directory,
                "x-opencode-mcp-epoch": epoch,
                "x-opencode-mcp-seq": seq,
                "x-opencode-mcp-session": "ses_inflight_sse",
              },
              body: JSON.stringify({
                name: "inflight-mcp",
                config: { type: "remote", url: "http://127.0.0.1:18499/mcp", enabled: true, oauth: false },
              }),
            }),
            context,
          ),
        )

        yield* Effect.promise(() => firstPostStarted)

        // Close session via /abort while first StreamableHTTP POST is still in flight
        const abortRes = yield* request(handler, "/session/ses_inflight_sse/abort", tmp.directory, {
          method: "POST",
          headers: { "x-opencode-mcp-close": "1" },
        })
        expect(abortRes.status).toBe(200)
        abortedDone = true

        // Let the initial pre-close StreamableHTTP POST fail with 500
        releaseFirstPost?.()
        const addRes = yield* Effect.promise(() => addPromise)
        expect(addRes.status).toBe(200)

        // No fallback SSE GET or any other request may be emitted after /abort confirmed close
        expect(requests.filter((r) => r.afterAbort)).toEqual([])
        expect(requests).toHaveLength(1)

        // MCP registration must have been cleaned up
        const connectRes = yield* request(handler, "/mcp/inflight-mcp/connect", tmp.directory, { method: "POST" })
        expect(connectRes.status).toBe(404)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "keeps an already registered remote MCP client usable after its registering session is closed",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const methods: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation(
              mcpJsonRpc((message) => {
                methods.push(message.method!)
                return message.method === "notifications/initialized" ? undefined : mcpResult(message)
              }) as typeof fetch,
            ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        const probe = yield* request(handler, McpPaths.status, tmp.directory)
        const added = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-opencode-mcp-epoch": probe.headers.get("x-opencode-mcp-epoch")!,
            "x-opencode-mcp-seq": probe.headers.get("x-opencode-mcp-seq")!,
            "x-opencode-mcp-session": "ses_mcp_owner",
          },
          body: JSON.stringify({
            name: "shared-mcp",
            config: { type: "remote", url: "http://127.0.0.1:18497/mcp", enabled: true, oauth: false },
          }),
        })
        expect(added.status).toBe(200)
        expect(yield* json(added)).toMatchObject({ "shared-mcp": { status: "connected" } })

        // session/close of the registering session only fences that session's later registrations
        const closed = yield* request(handler, "/session/ses_mcp_owner/abort", tmp.directory, {
          method: "POST",
          headers: { "x-opencode-mcp-close": "1" },
        })
        expect(closed.status).toBe(200)

        // The directory-level client stays connected and keeps serving the directory's other sessions
        const status = yield* request(handler, McpPaths.status, tmp.directory)
        expect(yield* json(status)).toMatchObject({ "shared-mcp": { status: "connected" } })

        methods.length = 0
        const resources = yield* request(handler, "/experimental/resource", tmp.directory)
        expect(methods).toEqual(["resources/list"])
        expect(yield* json(resources)).toEqual({
          "shared-mcp:doc": { name: "doc", uri: "file:///doc", client: "shared-mcp" },
        })
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "aborts the in-flight tools/list request when /session/:id/abort confirms close",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const requests: Array<{ method: string; afterAbort: boolean; signal?: AbortSignal | null }> = []
        let abortedDone = false
        let releaseToolsList: (() => void) | undefined
        let signalToolsListStarted!: () => void
        const toolsListStarted = new Promise<void>((resolve) => {
          signalToolsListStarted = resolve
        })

        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation(
              mcpJsonRpc(async (message, init) => {
                requests.push({ method: message.method!, afterAbort: abortedDone, signal: init?.signal })
                if (message.method === "tools/list") {
                  signalToolsListStarted()
                  await new Promise<void>((resolve) => {
                    releaseToolsList = resolve
                  })
                }
                return mcpResult(message)
              }) as typeof fetch,
            ),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        const probe = yield* request(handler, McpPaths.status, tmp.directory)
        const addPromise = Promise.resolve(
          handler.handler(
            new Request(`http://localhost${McpPaths.status}`, {
              method: "POST",
              headers: {
                "content-type": "application/json",
                "x-opencode-directory": tmp.directory,
                "x-opencode-mcp-epoch": probe.headers.get("x-opencode-mcp-epoch")!,
                "x-opencode-mcp-seq": probe.headers.get("x-opencode-mcp-seq")!,
                "x-opencode-mcp-session": "ses_tools_list",
              },
              body: JSON.stringify({
                name: "inflight-tools",
                config: { type: "remote", url: "http://127.0.0.1:18496/mcp", enabled: true, oauth: false },
              }),
            }),
            context,
          ),
        )

        yield* Effect.promise(() => toolsListStarted)
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "notifications/initialized",
          "tools/list",
        ])

        const abortRes = yield* request(handler, "/session/ses_tools_list/abort", tmp.directory, {
          method: "POST",
          headers: { "x-opencode-mcp-close": "1" },
        })
        expect(abortRes.status).toBe(200)
        abortedDone = true

        // The tools/list request already in flight is aborted instead of running to completion
        expect(requests.at(-1)?.signal?.aborted).toBe(true)

        releaseToolsList?.()
        const addRes = yield* Effect.promise(() => addPromise)
        expect(addRes.status).toBe(200)
        expect(requests.filter((request) => request.afterAbort)).toEqual([])

        const connectRes = yield* request(handler, "/mcp/inflight-tools/connect", tmp.directory, { method: "POST" })
        expect(connectRes.status).toBe(404)
      }),
    { config: { mcp: {} } },
  )

  it.instance(
    "ignores a blank x-opencode-mcp-close-seq instead of arming a close watermark",
    () =>
      Effect.gen(function* () {
        const tmp = yield* TestInstance
        const handler = HttpApiApp.webHandler()
        const urls: string[] = []
        yield* Effect.acquireRelease(
          Effect.sync(() =>
            spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
              const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url
              urls.push(url)
              return new Response("mock-stop", { status: 500 })
            }) as typeof fetch),
          ),
          (spy) => Effect.sync(() => spy.mockRestore()),
        )

        const aborted = yield* request(handler, "/session/ses_blank_close_seq/abort", tmp.directory, {
          method: "POST",
          headers: { "x-opencode-mcp-close-seq": "" },
        })
        expect(aborted.status).toBe(200)

        // No watermark was armed, so an unversioned registration in this directory still proceeds
        const added = yield* request(handler, McpPaths.status, tmp.directory, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            name: "corp-mcp",
            config: { type: "remote", url: "http://127.0.0.1:18432/mcp", oauth: false },
          }),
        })
        expect(added.status).toBe(200)
        expect(urls.some((url) => url.startsWith("http://127.0.0.1:18432/mcp"))).toBe(true)
      }),
    { config: { mcp: {} } },
  )
})
