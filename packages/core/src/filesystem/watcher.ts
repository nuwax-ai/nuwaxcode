export * as Watcher from "./watcher"

// @ts-ignore
import { createWrapper } from "@parcel/watcher/wrapper"
import type ParcelWatcher from "@parcel/watcher"
import { Cause, Context, Effect, Layer, Schema } from "effect"
import { watch } from "fs"
import path from "path"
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
  /** Resolves with the error that rules the native watcher out for a directory, if there is one. */
  readonly check: (directory: string) => Effect.Effect<Error | undefined>
  /** Only safe to call once `check` resolved without an error. */
  readonly subscribe: (
    directory: string,
    callback: ParcelWatcher.SubscribeCallback,
    ignore: string[],
  ) => Promise<ParcelWatcher.AsyncSubscription>
}

export class Native extends Context.Service<Native, NativeInterface>()("@opencode/v2/FileWatcher/Native") {}

// @parcel/watcher's subscribe hangs its calling thread when inotify fails to start; fs.watch reports the failure
function inotifyFailure(directory: string) {
  try {
    const probe = watch(directory, { recursive: false }, () => {})
    probe.on("error", () => {})
    probe.close()
  } catch (error) {
    const code = error instanceof Error && "code" in error ? error.code : undefined
    if (code === "EMFILE" || code === "ENOSPC") {
      const limit = code === "EMFILE" ? "fs.inotify.max_user_instances" : "fs.inotify.max_user_watches"
      return new Error(`inotify limit ${limit} reached on this host`, { cause: error })
    }
  }
  return undefined
}

export const nativeLayer = Layer.succeed(
  Native,
  Native.of({
    check: (directory) =>
      getBackend() === "inotify" ? Effect.sync(() => inotifyFailure(directory)) : Effect.succeed(undefined),
    subscribe: (directory, callback, ignore) => {
      const w = watcher()
      if (!w) throw new Error("no native file watcher binding")
      return w.subscribe(directory, callback, { ignore, backend: getBackend() })
    },
  }),
)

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

    // Same conditions as the subscriptions below, so directories with nothing to watch stay silent
    const workdir = yield* Flag.OPENCODE_EXPERIMENTAL_FILEWATCHER
    if (workdir || location.vcs?.type === "git") {
      const failure = yield* (yield* Native).check(location.directory)
      if (failure) {
        yield* Effect.logError("watcher backend unavailable, file watching is disabled", {
          directory: location.directory,
          platform: process.platform,
          backend,
          error: failure,
        })
        return Service.of({})
      }
    }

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
      const pending = native.subscribe(directory, callback, ignore)
      return Effect.promise(() => pending).pipe(
        Effect.tap((subscription) => Effect.sync(() => subscriptions.push(subscription))),
        Effect.timeout(SUBSCRIBE_TIMEOUT_MS),
        Effect.catchCause((cause) => {
          pending.then((subscription) => subscription.unsubscribe()).catch(() => {})
          return Effect.logError("failed to subscribe", { directory, cause: Cause.pretty(cause) })
        }),
      )
    }

    const config = (yield* (yield* Config.Service).entries())
      .filter((entry): entry is Config.Document => entry.type === "document")
      .flatMap((item) => item.info.watcher?.ignore ?? [])
    if (workdir) {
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
