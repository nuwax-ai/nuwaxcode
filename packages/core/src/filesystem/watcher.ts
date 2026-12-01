export * as Watcher from "./watcher"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import { Cause, Context, Effect, Layer, Schema } from "effect"
import path from "path"
import { getSystemErrorName } from "util"
import { Config } from "../config"
import { EventV2 } from "../event"
import { Flag } from "../flag/flag"
import { FSUtil } from "../fs-util"
import { Git } from "../git"
import { Location } from "../location"
import { lazy } from "../util/lazy"
import { Ignore } from "./ignore"
import { Protected } from "./protected"

declare const OPENCODE_LIBC: string | undefined

const SUBSCRIBE_TIMEOUT_MS = 10_000

export const Event = {
  Updated: EventV2.define({
    type: "file.watcher.updated",
    schema: {
      file: Schema.String,
      event: Schema.Literals(["add", "change", "unlink"]),
    },
  }),
}

const watcher = lazy((): typeof import("@parcel/watcher") | undefined => {
  try {
    // Keep the name a constant expression: the bundler resolves the binding from it and embeds it in the executable
    const libc = typeof OPENCODE_LIBC === "undefined" ? undefined : OPENCODE_LIBC
    const binding = require(
      `@parcel/watcher-${process.platform}-${process.arch}${process.platform === "linux" ? `-${libc || "glibc"}` : ""}`,
    )
    return createWrapper(binding) as typeof import("@parcel/watcher")
  } catch {
    return
  }
})

function getBackend() {
  if (process.platform === "win32") return "windows"
  if (process.platform === "darwin") return "fs-events"
  if (process.platform === "linux") return "inotify"
}

function protecteds(dir: string) {
  return Protected.paths().filter((item) => {
    const relative = path.relative(dir, item)
    return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative)
  })
}

export const hasNativeBinding = () => !!watcher()

export interface Interface {}

export class Service extends Context.Service<Service, Interface>()("@opencode/v2/FileWatcher") {}

export interface NativeInterface {
  /** Rejects instead of hanging when the platform watcher cannot be started on this host. */
  readonly subscribe: (
    directory: string,
    callback: ParcelWatcher.SubscribeCallback,
    ignore: string[],
  ) => Promise<ParcelWatcher.AsyncSubscription>
}

export class Native extends Context.Service<Native, NativeInterface>()("@opencode/v2/FileWatcher/Native") {}

type InotifyProbe = () => Error | undefined

// @parcel/watcher's inotify backend never answers once one of these calls has failed, so each is tried before it runs
export function startFailure(call: "pipe2" | "inotify_init1", errno: number) {
  const code = getSystemErrorName(-errno)
  const causes: Record<string, string | undefined> = {
    EPERM: `${call} is denied by the sandbox policy`,
    ENFILE: "the system has run out of file descriptors",
    ENOMEM: "the kernel is out of memory",
    EMFILE:
      call === "pipe2"
        ? "the process has no file descriptor left"
        : "this user's inotify instances or the process' file descriptors are exhausted (see fs.inotify.max_user_instances)",
    ENOSYS: `${call} is not provided by this kernel`,
  }
  return new Error(`${call} failed with ${code}: ${causes[code] ?? "the watcher cannot start on this host"}`)
}

// O_CLOEXEC, O_NONBLOCK and their IN_ counterparts share these bits on Linux
const CLOEXEC = 0x80000
const NONBLOCK = 0x800

// Bun's fs.watch never releases its inotify instance, so the probe makes the calls itself and closes the descriptors again
async function loadInotifyProbe(name: string): Promise<InotifyProbe> {
  const { dlopen, FFIType, read } = await import("bun:ffi")
  const libc = dlopen(name, {
    pipe2: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    inotify_init1: { args: [FFIType.i32], returns: FFIType.i32 },
    close: { args: [FFIType.i32], returns: FFIType.i32 },
    __errno_location: { args: [], returns: FFIType.ptr },
  })
  return () => {
    const errno = () => read.i32(libc.symbols.__errno_location()!, 0)
    // The same calls with the same flags in the same order as the backend's start()
    const pipe = new Int32Array(2)
    if (libc.symbols.pipe2(pipe, CLOEXEC | NONBLOCK) === -1) return startFailure("pipe2", errno())
    const fd = libc.symbols.inotify_init1(CLOEXEC | NONBLOCK)
    const failure = fd === -1 ? startFailure("inotify_init1", errno()) : undefined
    for (const open of fd === -1 ? pipe : [...pipe, fd]) libc.symbols.close(open)
    return failure
  }
}

const unchecked =
  (cause: unknown): InotifyProbe =>
  () =>
    new Error("inotify cannot be checked on this host, so its watcher is not started", { cause })

const musl: Record<string, string> = { arm64: "aarch64", x64: "x86_64" }

// Bun's dlopen falls back to <cwd>/<name> when a bare name is not found, where a project could plant a library. So only
// the running libc's own soname is ever passed to it, chosen by the same rule as the binding above.
export function libcSoname() {
  const arch = musl[process.arch]
  const libc = typeof OPENCODE_LIBC === "undefined" ? undefined : OPENCODE_LIBC
  return arch && libc === "musl" ? `libc.musl-${arch}.so.1` : "libc.so.6"
}

// Resolves to the probe, or to one that reports why inotify cannot be checked here
export const inotifyProbe = (name: string = libcSoname()): Promise<InotifyProbe> =>
  loadInotifyProbe(name).catch(unchecked)

const inotifyInit = lazy(() => inotifyProbe())

export const makeNativeLayer = (
  load: () => Promise<InotifyProbe>,
  backend: ParcelWatcher.BackendType | undefined = getBackend(),
) =>
  Layer.succeed(
    Native,
    Native.of({
      subscribe: (directory, callback, ignore) =>
        Effect.gen(function* () {
          if (backend === "inotify") {
            // @parcel/watcher's subscribe never returns when its backend fails to start
            const failure = (yield* Effect.promise(load))()
            if (failure) return yield* Effect.fail(failure)
          }
          const w = watcher()
          if (!w) return yield* Effect.fail(new Error("no native file watcher binding"))
          return yield* Effect.promise(() => w.subscribe(directory, callback, { ignore, backend }))
        }).pipe(Effect.runPromise),
    }),
  )

export const nativeLayer = makeNativeLayer(inotifyInit)

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    if (yield* Flag.OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER) return Service.of({})

    const backend = getBackend()
    const location = yield* Location.Service
    if (!backend) {
      yield* Effect.logError("watcher backend not supported", {
        directory: location.directory,
        platform: process.platform,
      })
      return Service.of({})
    }

    if (!watcher()) return Service.of({})

    const native = yield* Native
    yield* Effect.logInfo("watcher backend", { directory: location.directory, platform: process.platform, backend })
    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const git = yield* Git.Service
    const context = yield* Effect.context()
    const runFork = Effect.runForkWith(context)
    const subscriptions: ParcelWatcher.AsyncSubscription[] = []
    yield* Effect.addFinalizer(() =>
      Effect.promise(() => Promise.allSettled(subscriptions.map((subscription) => subscription.unsubscribe()))),
    )

    const callback: ParcelWatcher.SubscribeCallback = (_error, updates) => {
      for (const update of updates) {
        if (update.type === "create") runFork(events.publish(Event.Updated, { file: update.path, event: "add" }))
        if (update.type === "update") runFork(events.publish(Event.Updated, { file: update.path, event: "change" }))
        if (update.type === "delete") runFork(events.publish(Event.Updated, { file: update.path, event: "unlink" }))
      }
    }

    const subscribe = (directory: string, ignore: string[]) => {
      // Started inside the effect: a promise rejected before the effect observes it is reported by Bun as unhandled
      let pending: Promise<ParcelWatcher.AsyncSubscription> | undefined
      return Effect.promise(() => (pending ??= native.subscribe(directory, callback, ignore))).pipe(
        Effect.tap((subscription) => Effect.sync(() => subscriptions.push(subscription))),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
        Effect.catchCause((cause) => {
          pending?.then((subscription) => subscription.unsubscribe()).catch(() => {})
          return Effect.logError("failed to subscribe", { directory, cause: Cause.pretty(cause) })
        }),
      )
    }

    const config = (yield* (yield* Config.Service).entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((item) => item.info.watcher?.ignore ?? [])
    if (yield* Flag.OPENCODE_EXPERIMENTAL_FILEWATCHER) {
      yield* Effect.forkScoped(
        subscribe(location.directory, [...Ignore.PATTERNS, ...config, ...protecteds(location.directory)]),
      )
    }

    if (location.vcs?.type === "git") {
      const resolved = yield* git.dir(location.directory)
      const vcs = resolved ? yield* fs.realPath(resolved).pipe(Effect.catch(() => Effect.succeed(resolved))) : undefined
      if (vcs && !config.includes(".git") && !config.includes(vcs) && (!resolved || !config.includes(resolved))) {
        const ignore = (yield* fs.readDirectoryEntries(vcs).pipe(Effect.catch(() => Effect.succeed([])))).flatMap(
          (entry) => (entry.name === "HEAD" ? [] : [entry.name]),
        )
        yield* Effect.forkScoped(subscribe(vcs, ignore))
      }
    }

    return Service.of({})
  }).pipe(
    Effect.catchCause((cause) => {
      return Effect.logError("failed to init watcher service", { cause: Cause.pretty(cause) }).pipe(
        Effect.as(Service.of({})),
      )
    }),
  ),
)

export const locationLayer = layer.pipe(
  Layer.provide(Config.locationLayer),
  Layer.provide(Git.defaultLayer),
  Layer.provide(nativeLayer),
)
