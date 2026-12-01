import { $ } from "bun"
import { describe, expect, test } from "bun:test"
import type ParcelWatcher from "@parcel/watcher"
import { readdirSync, readlinkSync } from "fs"
import fs from "fs/promises"
import path from "path"
import { Cause, ConfigProvider, Deferred, Duration, Effect, Fiber, Layer, Logger, Option, Stream } from "effect"
import { Config } from "@opencode-ai/core/config"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Watcher } from "@opencode-ai/core/filesystem/watcher"
import { Git } from "@opencode-ai/core/git"
import { Location } from "@opencode-ai/core/location"
import { AbsolutePath } from "@opencode-ai/core/schema"
import { location } from "../fixture/location"
import { tmpdir } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"

const describeWatcher = Watcher.hasNativeBinding() && !process.env.CI ? describe : describe.skip
// These need the binding but no file events, so they also run on CI
const describeBinding = Watcher.hasNativeBinding() ? describe : describe.skip
const describeLinux = process.platform === "linux" ? describe : describe.skip

type WatcherEvent = { file: string; event: "add" | "change" | "unlink" }

const it = testEffect(Layer.mergeAll(FSUtil.defaultLayer, EventV2.defaultLayer))

const inotifyInstances = () =>
  readdirSync("/proc/self/fd").filter((fd) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`).includes("anon_inode:inotify")
    } catch {
      return false
    }
  }).length

const configLayer = Layer.succeed(
  Config.Service,
  Config.Service.of({
    entries: () => Effect.succeed([]),
  }),
)

const defaultFlags = {
  OPENCODE_EXPERIMENTAL_FILEWATCHER: "true",
  OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "false",
}

type ProvideOptions = {
  native?: Layer.Layer<Watcher.Native>
  flags?: Record<string, string>
}

function provide(directory: string, vcs?: Location.Interface["vcs"], options: ProvideOptions = {}) {
  const locationLayer = Layer.succeed(
    Location.Service,
    Location.Service.of(location({ directory: AbsolutePath.make(directory) }, { vcs })),
  )
  return Effect.provide(
    Watcher.layer.pipe(
      Layer.provide(configLayer),
      Layer.provide(Git.defaultLayer),
      Layer.provide(locationLayer),
      Layer.provide(options.native ?? Watcher.nativeLayer),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({ ...defaultFlags, ...options.flags }))),
    ),
  )
}

function withTmp<A, E, R>(
  f: (directory: string, vcs?: Location.Interface["vcs"]) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; init?: (directory: string) => Promise<void> } & ProvideOptions,
) {
  return Effect.acquireRelease(
    Effect.promise(async () => {
      const tmp = await tmpdir()
      if (!options?.git) return { tmp, vcs: undefined }
      await $`git init`.cwd(tmp.path).quiet()
      await $`git config core.fsmonitor false`.cwd(tmp.path).quiet()
      await $`git config commit.gpgsign false`.cwd(tmp.path).quiet()
      await $`git config user.email test@opencode.test`.cwd(tmp.path).quiet()
      await $`git config user.name Test`.cwd(tmp.path).quiet()
      await $`git commit --allow-empty -m root`.cwd(tmp.path).quiet()
      await options.init?.(tmp.path)
      return { tmp, vcs: { type: "git" as const, store: AbsolutePath.make(path.join(tmp.path, ".git")) } }
    }),
    ({ tmp }) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  ).pipe(Effect.flatMap(({ tmp, vcs }) => f(tmp.path, vcs).pipe(provide(tmp.path, vcs, options))))
}

// A temporary directory that lives as long as the effect's scope
const scopedTmp = () =>
  Effect.acquireRelease(
    Effect.promise(() => tmpdir()),
    (tmp) => Effect.promise(() => tmp[Symbol.asyncDispose]()),
  )

function wait(check: (event: WatcherEvent) => boolean) {
  return Effect.gen(function* () {
    const events = yield* EventV2.Service
    const deferred = yield* Deferred.make<WatcherEvent>()
    const fiber = yield* events.subscribe(Watcher.Event.Updated).pipe(
      Stream.runForEach((event) => {
        if (!check(event.data)) return Effect.void
        return Deferred.succeed(deferred, event.data).pipe(Effect.asVoid)
      }),
      Effect.forkScoped,
    )
    yield* Effect.yieldNow
    return { deferred, fiber }
  })
}

function maybeNextUpdate<E>(
  check: (event: WatcherEvent) => boolean,
  trigger: Effect.Effect<void, E>,
  timeout: Duration.Input = "5 seconds",
) {
  return Effect.acquireUseRelease(
    wait(check),
    ({ deferred }) => trigger.pipe(Effect.andThen(Deferred.await(deferred)), Effect.timeoutOption(timeout)),
    ({ fiber }) => Fiber.interrupt(fiber),
  )
}

function nextUpdate<E>(check: (event: WatcherEvent) => boolean, trigger: Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    const result = yield* maybeNextUpdate(check, trigger)
    if (Option.isSome(result)) return result.value
    return yield* Effect.fail(new Error("timed out waiting for file watcher update"))
  })
}

function eventuallyUpdate<E>(check: (event: WatcherEvent) => boolean, trigger: () => Effect.Effect<void, E>) {
  return Effect.gen(function* () {
    while (true) {
      const result = yield* maybeNextUpdate(check, trigger(), "250 millis")
      if (Option.isSome(result)) return result.value
    }
  }).pipe(
    Effect.timeoutOrElse({
      duration: "5 seconds",
      orElse: () => Effect.fail(new Error("timed out waiting for file watcher readiness")),
    }),
  )
}

function noUpdate<E>(check: (event: WatcherEvent) => boolean, trigger: Effect.Effect<void, E>, timeout = 500) {
  return Effect.acquireUseRelease(
    wait(check),
    ({ deferred }) =>
      trigger.pipe(
        Effect.andThen(Deferred.await(deferred)),
        Effect.timeoutOption(`${timeout} millis`),
        Effect.tap((result) => Effect.sync(() => expect(result).toEqual(Option.none()))),
      ),
    ({ fiber }) => Fiber.interrupt(fiber),
  )
}

function ready(directory: string) {
  const file = path.join(directory, `.watcher-${Math.random().toString(36).slice(2)}`)
  return Effect.gen(function* () {
    const fs = yield* FSUtil.Service
    yield* eventuallyUpdate(
      (event) => event.file === file,
      () => fs.writeFileString(file, `ready-${Math.random()}`),
    ).pipe(Effect.ensuring(fs.remove(file, { force: true }).pipe(Effect.ignore)), Effect.asVoid)
  })
}

// Replaces the platform watcher so these cases make no real subscription.
function fakeNative(rejection?: Error) {
  const subscriptions: { directory: string; ignore: string[] }[] = []
  const native = Layer.mock(Watcher.Native, {
    subscribe: (directory, _callback, ignore) => {
      subscriptions.push({ directory, ignore })
      // Rejects without yielding first: the probe knows synchronously when inotify is unavailable
      return rejection
        ? Promise.reject<ParcelWatcher.AsyncSubscription>(rejection)
        : Promise.resolve({ unsubscribe: () => Promise.resolve() })
    },
  })
  return { native, subscriptions }
}

// Polls instead of sleeping for a fixed time, so a slow machine cannot fail the test
function eventually(condition: () => boolean) {
  return Effect.gen(function* () {
    while (!condition()) yield* Effect.sleep("5 millis")
  }).pipe(Effect.timeout("2 seconds"))
}

// Subscriptions are forked, so they reach the native watcher only after this effect has yielded for a while
const settled = () => Effect.sleep("20 millis")

type LogEntry = ReturnType<typeof Logger.formatStructured.log>

// Attributes passed as the second argument of a log call end up next to the text inside `message`
function isLogMessage(value: unknown): value is [string, Record<string, unknown>] {
  return Array.isArray(value) && typeof value[0] === "string" && typeof value[1] === "object" && value[1] !== null
}

function captureLogs() {
  const entries: LogEntry[] = []
  const layer = Logger.layer([
    Logger.formatStructured.pipe(
      Logger.map((entry): void => {
        entries.push(entry)
      }),
    ),
  ])
  const errors = () =>
    entries.flatMap((entry) => {
      if (entry.level !== "ERROR" || !isLogMessage(entry.message)) return []
      return [{ text: entry.message[0], attributes: entry.message[1] }]
    })
  return { layer, errors }
}

// What the watcher layer does when the subscription of a git repository's .git directory is rejected. The errno is named
// after the platform's own table, so only the call is asserted by default.
function failedGitSubscription(options: ProvideOptions = {}, failure = "inotify_init1 failed") {
  const logs = captureLogs()
  return withTmp(
    (directory) =>
      Effect.gen(function* () {
        yield* Watcher.Service
        yield* eventually(() => logs.errors().length === 1)
        const [entry] = logs.errors()
        expect(entry.text).toBe("failed to subscribe")
        expect(entry.attributes.directory).toBe(path.join(directory, ".git"))
        expect(String(entry.attributes.cause)).toContain(failure)
      }),
    { git: true, flags: { OPENCODE_EXPERIMENTAL_FILEWATCHER: "false" }, ...options },
  ).pipe(Effect.provide(logs.layer))
}

// Only Linux reports these errno numbers under these names; elsewhere the probe never runs
describeLinux("Watcher.startFailure", () => {
  test("names the call, the errno and the usual causes", () => {
    expect(Watcher.startFailure("inotify_init1", 1).message).toBe(
      "inotify_init1 failed with EPERM: inotify_init1 is denied by the sandbox policy",
    )
    expect(Watcher.startFailure("pipe2", 1).message).toBe(
      "pipe2 failed with EPERM: pipe2 is denied by the sandbox policy",
    )
    expect(Watcher.startFailure("inotify_init1", 12).message).toBe(
      "inotify_init1 failed with ENOMEM: the kernel is out of memory",
    )
    expect(Watcher.startFailure("inotify_init1", 23).message).toBe(
      "inotify_init1 failed with ENFILE: the system has run out of file descriptors",
    )
    expect(Watcher.startFailure("inotify_init1", 24).message).toBe(
      "inotify_init1 failed with EMFILE: this user's inotify instances or the process' file descriptors are exhausted (see fs.inotify.max_user_instances)",
    )
    expect(Watcher.startFailure("pipe2", 24).message).toBe(
      "pipe2 failed with EMFILE: the process has no file descriptor left",
    )
    expect(Watcher.startFailure("inotify_init1", 38).message).toBe(
      "inotify_init1 failed with ENOSYS: inotify_init1 is not provided by this kernel",
    )
  })

  test("stays accurate for an errno it does not know", () => {
    expect(Watcher.startFailure("pipe2", 9999).message).toMatch(
      /^pipe2 failed with .+: the watcher cannot start on this host$/,
    )
  })
})

describeBinding("Watcher subscriptions", () => {
  it.live("subscribes to the .git directory of a git repository through the native watcher", () => {
    const fake = fakeNative()
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* Watcher.Service
          yield* eventually(() => fake.subscriptions.length === 1)
          const [subscription] = fake.subscriptions
          expect(subscription.directory).toBe(path.join(directory, ".git"))
          expect(subscription.ignore).toContain("config")
          expect(subscription.ignore).not.toContain("HEAD")
        }),
      { git: true, flags: { OPENCODE_EXPERIMENTAL_FILEWATCHER: "false" }, native: fake.native },
    )
  })

  it.live("subscribes to the working directory only under the experimental flag", () => {
    const fake = fakeNative()
    return withTmp(
      (directory) =>
        Effect.gen(function* () {
          yield* Watcher.Service
          yield* eventually(() => fake.subscriptions.length === 1)
          expect(fake.subscriptions[0].directory).toBe(directory)
        }),
      { native: fake.native },
    )
  })

  it.live("leaves a plain directory alone when the experimental flag is off", () => {
    const fake = fakeNative()
    return withTmp(
      (_directory) =>
        Effect.gen(function* () {
          yield* Watcher.Service
          yield* settled()
          expect(fake.subscriptions).toEqual([])
        }),
      { flags: { OPENCODE_EXPERIMENTAL_FILEWATCHER: "false" }, native: fake.native },
    )
  })

  it.live("subscribes to nothing while the watcher is disabled by its flag", () => {
    const fake = fakeNative()
    return withTmp(
      (_directory) =>
        Effect.gen(function* () {
          yield* Watcher.Service
          yield* settled()
          expect(fake.subscriptions).toEqual([])
        }),
      { git: true, flags: { OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER: "true" }, native: fake.native },
    )
  })

  it.live("logs and keeps running when the native watcher cannot be started", () =>
    failedGitSubscription({ native: fakeNative(Watcher.startFailure("inotify_init1", 24)).native }),
  )
})

describe("Watcher.libcSoname", () => {
  test("is the bare name of a libc, never a path", () => {
    expect(Watcher.libcSoname()).toMatch(/^libc\.(so\.6|musl-[a-z0-9_]+\.so\.1)$/)
  })
})

describe("Watcher.makeNativeLayer", () => {
  // The error a subscription ends with; a subscription that succeeds fails the test instead
  const subscribeFailure = (load: Parameters<typeof Watcher.makeNativeLayer>[0]) =>
    Effect.gen(function* () {
      const tmp = yield* scopedTmp()
      const native = yield* Watcher.Native.pipe(Effect.provide(Watcher.makeNativeLayer(load, "inotify")))
      return yield* Effect.promise(() => native.subscribe(tmp.path, () => {}, []))
    }).pipe(Effect.sandbox, Effect.flip, Effect.map(Cause.squash))

  it.live("refuses to subscribe when inotify cannot be initialized", () => {
    const failure = Watcher.startFailure("inotify_init1", 1)
    return subscribeFailure(() => Promise.resolve(() => failure)).pipe(
      Effect.map((error) => expect(error).toMatchObject({ message: failure.message })),
    )
  })

  it.live("refuses to subscribe when inotify cannot be checked on this host, naming the reason", () =>
    subscribeFailure(() => Watcher.inotifyProbe("libc.not-installed.so.9")).pipe(
      Effect.map((error) =>
        expect(error).toMatchObject({
          message: "inotify cannot be checked on this host, so its watcher is not started",
          cause: { message: expect.stringContaining("libc.not-installed.so.9") },
        }),
      ),
    ),
  )
})

// Set to 1 only in a container where inotify_init1 fails; see docs/FILEWATCHER-INOTIFY-HANG-2026-12-01.md
const describeExhausted = process.env.OPENCODE_TEST_INOTIFY_EXHAUSTED === "1" ? describe : describe.skip

describeExhausted("Watcher with an exhausted inotify backend", () => {
  it.live("rejects the subscription instead of hanging", () =>
    failedGitSubscription({}, "inotify_init1 failed with EMFILE"),
  )
})

describeWatcher("Watcher", () => {
  it.live("publishes root create, update, and delete events", () =>
    withTmp(
      (directory) =>
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          const file = path.join(directory, "watch.txt")
          yield* ready(directory)
          for (const item of [
            { event: "add" as const, trigger: fs.writeFileString(file, "a") },
            { event: "change" as const, trigger: fs.writeFileString(file, "b") },
            { event: "unlink" as const, trigger: fs.remove(file) },
          ]) {
            expect(
              yield* nextUpdate((event) => event.file === file && event.event === item.event, item.trigger),
            ).toEqual({
              file,
              event: item.event,
            })
          }
        }),
      { git: true },
    ),
  )

  it.live("watches non-git roots", () =>
    withTmp((directory) =>
      Effect.gen(function* () {
        const fs = yield* FSUtil.Service
        const file = path.join(directory, "plain.txt")
        yield* ready(directory)
        expect(yield* nextUpdate((event) => event.file === file, fs.writeFileString(file, "plain"))).toEqual({
          file,
          event: "add",
        })
      }),
    ),
  )

  it.live("cleanup stops publishing events", () =>
    Effect.gen(function* () {
      const events = yield* EventV2.Service
      const fs = yield* FSUtil.Service
      const tmp = yield* scopedTmp()
      yield* ready(tmp.path).pipe(provide(tmp.path), Effect.scoped)
      const file = path.join(tmp.path, "after-dispose.txt")
      yield* noUpdate((event) => event.file === file, fs.writeFileString(file, "gone")).pipe(
        Effect.provideService(EventV2.Service, events),
      )
    }).pipe(Effect.provide(Layer.mergeAll(FSUtil.defaultLayer, EventV2.defaultLayer))),
  )

  it.live("ignores .git/index changes", () =>
    withTmp(
      (directory) =>
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          const index = path.join(directory, ".git", "index")
          yield* ready(directory)
          yield* noUpdate(
            (event) => event.file === index,
            fs
              .writeFileString(path.join(directory, "tracked.txt"), "a")
              .pipe(Effect.andThen(Effect.promise(() => $`git add .`.cwd(directory).quiet())), Effect.asVoid),
          )
        }),
      { git: true },
    ),
  )

  it.live("publishes .git/HEAD events", () =>
    withTmp(
      (directory) =>
        Effect.gen(function* () {
          const fs = yield* FSUtil.Service
          const head = path.join(directory, ".git", "HEAD")
          const branch = `watch-${Math.random().toString(36).slice(2)}`
          yield* ready(directory)
          yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
          expect(
            yield* nextUpdate((event) => event.file === head, fs.writeFileString(head, `ref: refs/heads/${branch}\n`)),
          ).toEqual({
            file: head,
            event: "change",
          })
        }),
      { git: true },
    ),
  )

  const describeSymlink = process.platform !== "win32" ? describe : describe.skip
  describeSymlink("symlinked .git", () => {
    it.live("publishes .git/HEAD events through a symlinked .git directory", () =>
      withTmp(
        (directory) =>
          Effect.gen(function* () {
            const afs = yield* FSUtil.Service
            const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
            yield* Effect.addFinalizer(() => Effect.promise(() => fs.rm(actual, { recursive: true, force: true })))
            yield* ready(directory)
            const head = path.join(directory, ".git", "HEAD")
            const branch = `watch-${Math.random().toString(36).slice(2)}`
            yield* Effect.promise(() => $`git branch ${branch}`.cwd(directory).quiet())
            expect(
              yield* nextUpdate(
                (event) => event.file === path.join(actual, "HEAD"),
                afs.writeFileString(head, `ref: refs/heads/${branch}\n`),
              ),
            ).toEqual({ file: path.join(actual, "HEAD"), event: "change" })
          }),
        {
          git: true,
          init: async (directory) => {
            const actual = path.join(directory, "..", `actual_${path.basename(directory)}`)
            await fs.rename(path.join(directory, ".git"), actual)
            await fs.symlink(actual, path.join(directory, ".git"))
          },
        },
      ),
    )
  })
})

describeBinding("Watcher native layer", () => {
  it.live("asks the probe before every subscription", () =>
    scopedTmp().pipe(
      Effect.flatMap((tmp) =>
        Effect.gen(function* () {
          let probes = 0
          const native = yield* Watcher.Native.pipe(
            Effect.provide(Watcher.makeNativeLayer(() => Promise.resolve(() => void probes++), "inotify")),
          )
          const other = path.join(tmp.path, "other")
          yield* Effect.promise(() => fs.mkdir(other))
          const first = yield* Effect.promise(() => native.subscribe(tmp.path, () => {}, []))
          const second = yield* Effect.promise(() => native.subscribe(other, () => {}, []))
          expect(probes).toBe(2)
          yield* Effect.promise(() => Promise.all([first.unsubscribe(), second.unsubscribe()]))
        }),
      ),
    ),
  )

  describeLinux("on Linux", () => {
    it.live("keeps no inotify instance of its own", () =>
      scopedTmp().pipe(
        Effect.flatMap((tmp) =>
          Effect.gen(function* () {
            yield* Effect.promise(() =>
              Promise.all([fs.mkdir(path.join(tmp.path, "a")), fs.mkdir(path.join(tmp.path, "b"))]),
            )
            const native = yield* Watcher.Native.pipe(Effect.provide(Watcher.nativeLayer))
            const before = inotifyInstances()
            const subscriptions = yield* Effect.promise(() =>
              Promise.all([
                native.subscribe(path.join(tmp.path, "a"), () => {}, []),
                native.subscribe(path.join(tmp.path, "b"), () => {}, []),
              ]),
            )
            // Starting @parcel/watcher's backend is the only instance this may add
            expect(inotifyInstances() - before).toBeLessThanOrEqual(1)
            yield* Effect.promise(() => Promise.all(subscriptions.map((subscription) => subscription.unsubscribe())))
            expect(inotifyInstances()).toBeLessThanOrEqual(before)
          }),
        ),
      ),
    )

    // Only the kernel can tell what @parcel/watcher's backend still needs besides an inotify instance, so the real native
    // layer runs in a child process that has used up all but a few of its file descriptors
    it.live(
      "refuses to subscribe when file descriptors run out",
      () =>
        Effect.forEach(
          [
            { left: 1, failure: "pipe2 failed with EMFILE" },
            { left: 2, failure: "inotify_init1 failed with EMFILE" },
          ] as const,
          ({ left, failure }) =>
            Effect.promise(() => subscribeWithDescriptorsLeft(left)).pipe(
              Effect.map((result) => {
                expect(result.exitCode, result.output).toBe(0)
                expect(result.output).toContain(failure)
              }),
            ),
        ),
      // Each case starts a fresh runtime in a child process
      90_000,
    )
  })
})

// Subscribes through the real native layer in a child process left with only `left` file descriptors
async function subscribeWithDescriptorsLeft(left: number) {
  const tmp = await tmpdir()
  try {
    const script = path.join(tmp.path, "subscribe.ts")
    await fs.writeFile(script, subscribeSource(left, tmp.path))
    // A shortage that the probe misses hangs the child, so it is killed rather than awaited forever
    const child = Bun.spawn(["sh", "-c", 'ulimit -n 256 2>/dev/null; exec "$2" "$1"', "sh", script, process.execPath], {
      stdout: "pipe",
      stderr: "pipe",
    })
    const killer = setTimeout(() => child.kill(), 30_000)
    const [output, errors] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])
    const exitCode = await child.exited
    clearTimeout(killer)
    return { exitCode, output: output + errors }
  } finally {
    await tmp[Symbol.asyncDispose]()
  }
}

function subscribeSource(left: number, directory: string) {
  return `
    import { closeSync, openSync } from "fs"
    import { Effect } from ${JSON.stringify(import.meta.resolve("effect"))}
    import { Watcher } from ${JSON.stringify(path.join(import.meta.dir, "../../src/filesystem/watcher.ts"))}
    const native = await Watcher.Native.pipe(Effect.provide(Watcher.nativeLayer), Effect.runPromise)
    const held = []
    for (;;) {
      try {
        held.push(openSync("/dev/null", "r"))
      } catch {
        break
      }
    }
    for (let i = 0; i < ${left}; i++) closeSync(held.pop())
    try {
      const subscription = await native.subscribe(${JSON.stringify(directory)}, () => {}, [])
      await subscription.unsubscribe()
      console.log("RESULT subscribed")
    } catch (error) {
      console.log("RESULT " + error.message)
    }
  `
}
