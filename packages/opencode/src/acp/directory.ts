import { Agent } from "@/agent/agent"
import { GlobalBus, type GlobalEvent } from "@/bus/global"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { ProviderV2 } from "@opencode-ai/core/provider"
import { ModelV2 } from "@opencode-ai/core/model"
import { Provider } from "@/provider/provider"
import { Context, Effect, Layer, SynchronizedRef } from "effect"
import type * as ACPError from "./error"

export type ModelOption = {
  readonly providerID: ProviderV2.ID
  readonly providerName: string
  readonly modelID: ModelV2.ID
  readonly modelName: string
}

export type ModeOption = {
  readonly id: string
  readonly name: string
  readonly description?: string
}

export type ModelVariants = NonNullable<Provider.Model["variants"]>

export type DefaultModel = {
  readonly providerID: ProviderV2.ID
  readonly modelID: ModelV2.ID
}

export type Snapshot = {
  readonly directory: string
  readonly providers: Record<ProviderV2.ID, Provider.Info>
  readonly modelOptions: readonly ModelOption[]
  readonly variantsByModel: Readonly<Record<string, ModelVariants>>
  readonly availableModes: readonly ModeOption[]
  readonly defaultModeID: string
  readonly availableCommands: readonly Command.Info[]
  readonly defaultModel?: DefaultModel
  readonly configuredModel?: DefaultModel
  readonly configuredProviders?: readonly ProviderV2.ID[]
  readonly customEndpointModels?: Readonly<Record<string, readonly string[]>>
}

export const customEndpointModelsFromConfig = Provider.customEndpointModelsFromConfig

export interface LoaderInterface {
  readonly load: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
}

export interface Interface {
  readonly get: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
  readonly refresh: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
  readonly invalidate?: (directory?: string) => Effect.Effect<void>
  readonly variants: (snapshot: Snapshot, model: DefaultModel) => ModelVariants | undefined
}

export class Loader extends Context.Service<Loader, LoaderInterface>()("@opencode/ACPDirectoryLoader") {}

export class Service extends Context.Service<Service, Interface>()("@opencode/ACPDirectory") {}

export const modelKey = (model: DefaultModel) => `${model.providerID}/${model.modelID}`

export const variants = (snapshot: Snapshot, model: DefaultModel) => snapshot.variantsByModel[modelKey(model)]

export const build = (input: {
  readonly directory: string
  readonly providers: Record<ProviderV2.ID, Provider.Info>
  readonly modes: readonly ModeOption[]
  readonly defaultModeID: string
  readonly commands: readonly Command.Info[]
  readonly defaultModel?: DefaultModel
  readonly configuredModel?: DefaultModel
  readonly configuredProviders?: readonly ProviderV2.ID[]
  readonly customEndpointModels?: Readonly<Record<string, readonly string[]>>
}): Snapshot => {
  const modelOptions = Provider.sort(
    Object.values(input.providers).flatMap((provider) =>
      Object.values(provider.models).map((model) => ({
        id: model.id,
        providerID: provider.id,
        providerName: provider.name,
        modelID: model.id,
        modelName: model.name,
      })),
    ),
  ).map((model) => ({
    providerID: model.providerID,
    providerName: model.providerName,
    modelID: model.modelID,
    modelName: model.modelName,
  }))

  return {
    directory: input.directory,
    providers: input.providers,
    modelOptions,
    variantsByModel: Object.fromEntries(
      Object.values(input.providers).flatMap((provider) =>
        Object.values(provider.models).flatMap((model) =>
          model.variants ? [[modelKey({ providerID: provider.id, modelID: model.id }), model.variants]] : [],
        ),
      ),
    ),
    availableModes: input.modes,
    defaultModeID: input.modes.some((mode) => mode.id === input.defaultModeID)
      ? input.defaultModeID
      : (input.modes[0]?.id ?? input.defaultModeID),
    availableCommands: input.commands,
    ...(input.defaultModel ? { defaultModel: input.defaultModel } : {}),
    ...(input.configuredModel ? { configuredModel: input.configuredModel } : {}),
    ...(input.configuredProviders?.length ? { configuredProviders: input.configuredProviders } : {}),
    ...(input.customEndpointModels && Object.keys(input.customEndpointModels).length
      ? { customEndpointModels: input.customEndpointModels }
      : {}),
  }
}

export const loaderLayer = Layer.effect(
  Loader,
  Effect.gen(function* () {
    const store = yield* InstanceStore.Service
    const config = yield* Config.Service
    const provider = yield* Provider.Service
    const agent = yield* Agent.Service
    const command = yield* Command.Service

    return Loader.of({
      load: Effect.fn("ACPDirectoryLoader.load")(function* (directory) {
        const ctx = yield* store.load({ directory })
        return yield* Effect.gen(function* () {
          const [cfg, providers] = yield* Effect.all([config.get(), provider.list()], { concurrency: "unbounded" })
          const [agents, defaultAgent, commands, defaultModel] = yield* Effect.all(
            [agent.list(), agent.defaultInfo(), command.list(), provider.defaultModel().pipe(Effect.option)],
            { concurrency: "unbounded" },
          )
          const configuredModel = cfg.model ? Provider.parseModel(cfg.model) : undefined
          const configuredProviders = Array.from(
            new Set([
              ...Object.keys(cfg.provider ?? {}),
              ...(cfg.enabled_providers ?? []),
              ...(configuredModel ? [configuredModel.providerID] : []),
            ]),
          ).map((id) => ProviderV2.ID.make(id))
          const customEndpointModels = customEndpointModelsFromConfig(cfg.provider)
          return build({
            directory,
            providers,
            modes: agents
              .filter((item) => item.mode !== "subagent" && item.hidden !== true)
              .map((item) => ({
                id: item.name,
                name: item.name,
                ...(item.description ? { description: item.description } : {}),
              })),
            defaultModeID: defaultAgent.name,
            commands: commands.toSorted((a, b) => a.name.localeCompare(b.name)),
            defaultModel:
              defaultModel._tag === "Some"
                ? defaultModel.value
                : { providerID: "unknown" as ProviderV2.ID, modelID: "unknown" as ModelV2.ID },
            ...(configuredModel ? { configuredModel } : {}),
            ...(configuredProviders.length ? { configuredProviders } : {}),
            ...(Object.keys(customEndpointModels).length ? { customEndpointModels } : {}),
          })
        }).pipe(Effect.provideService(InstanceRef, ctx))
      }),
    })
  }),
)

let busGlobalEpoch = 0
const busDirEpochs = new Map<string, number>()
let busListenerAttached = false

function normalizeDirectoryKey(directory: string): string {
  return FSUtil.resolve(directory)
}

function ensureGlobalBusListener() {
  if (busListenerAttached) return
  busListenerAttached = true
  GlobalBus.on("event", (event: GlobalEvent) => {
    const type = event.payload?.type
    if (type === "global.disposed") {
      busGlobalEpoch++
    } else if (type === "server.instance.disposed") {
      if (!event.directory) {
        busGlobalEpoch++
      } else {
        const key = normalizeDirectoryKey(event.directory)
        busDirEpochs.set(key, (busDirEpochs.get(key) ?? 0) + 1)
      }
    }
  })
}

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const loader = yield* Loader
    ensureGlobalBusListener()
    type Entry = { readonly epoch: string; readonly effect: Effect.Effect<Snapshot, ACPError.Error> }
    const snapshots = yield* SynchronizedRef.make(new Map<string, Entry>())
    let localGlobalEpoch = 0
    const localDirEpochs = new Map<string, number>()
    const currentEpoch = (key: string) =>
      `${busGlobalEpoch}:${busDirEpochs.get(key) ?? 0}:${localGlobalEpoch}:${localDirEpochs.get(key) ?? 0}`
    const markInvalidated = (directory?: string) => {
      if (!directory) {
        localGlobalEpoch++
        return
      }
      const key = normalizeDirectoryKey(directory)
      localDirEpochs.set(key, (localDirEpochs.get(key) ?? 0) + 1)
    }

    const cached = Effect.fnUntraced(function* (directory: string) {
      const key = normalizeDirectoryKey(directory)
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const epoch = currentEpoch(key)
          const current = items.get(key)
          if (current && current.epoch === epoch) return [current.effect, items] as const
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  const entry = state.get(key)
                  if (!entry || entry.epoch !== epoch) return state
                  const updated = new Map(state)
                  updated.delete(key)
                  return updated
                }),
              ),
            ),
          )
          return [next, new Map(items).set(key, { epoch, effect: next })] as const
        }),
      )
    })

    const get = Effect.fn("ACPDirectory.get")(function* (directory: string) {
      return yield* yield* cached(directory)
    })

    const refresh = Effect.fn("ACPDirectory.refresh")(function* (directory: string) {
      const key = normalizeDirectoryKey(directory)
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const epoch = currentEpoch(key)
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  const entry = state.get(key)
                  if (!entry || entry.epoch !== epoch) return state
                  const updated = new Map(state)
                  updated.delete(key)
                  return updated
                }),
              ),
            ),
          )
          return [next, new Map(items).set(key, { epoch, effect: next })] as const
        }),
      ).pipe(Effect.flatten)
    })

    const invalidate = Effect.fn("ACPDirectory.invalidate")(function* (directory?: string) {
      markInvalidated(directory)
      yield* SynchronizedRef.update(snapshots, (items) => {
        if (!directory) return new Map()
        const key = normalizeDirectoryKey(directory)
        if (!items.has(key)) return items
        const next = new Map(items)
        next.delete(key)
        return next
      })
    })

    return Service.of({
      get,
      refresh,
      invalidate,
      variants,
    })
  }),
)

export const defaultLayer = layer.pipe(
  Layer.provide(loaderLayer),
  Layer.provide(Config.defaultLayer),
  Layer.provide(Provider.defaultLayer),
  Layer.provide(Agent.defaultLayer),
  Layer.provide(Command.defaultLayer),
  Layer.provide(InstanceStore.defaultLayer),
)

export * as Directory from "./directory"
