import { Agent } from "@/agent/agent"
import { Command } from "@/command"
import { Config } from "@/config/config"
import { InstanceRef } from "@/effect/instance-ref"
import { InstanceStore } from "@/project/instance-store"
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

type ProviderConfigLike = {
  api?: string
  options?: Record<string, unknown>
  models?: Record<string, { provider?: { api?: string } }>
}

export function customEndpointModelsFromConfig(
  providers?: Record<string, ProviderConfigLike>,
): Record<string, string[]> {
  const result: Record<string, string[]> = {}
  for (const [id, cfg] of Object.entries(providers ?? {})) {
    const hasProviderEndpoint =
      (typeof cfg?.options?.baseURL === "string" && cfg.options.baseURL !== "") ||
      (typeof cfg?.options?.instanceUrl === "string" && cfg.options.instanceUrl !== "") ||
      (typeof cfg?.api === "string" && cfg.api !== "")
    if (hasProviderEndpoint) continue
    const models = Object.entries(cfg?.models ?? {})
      .filter(([, model]) => typeof model?.provider?.api === "string" && model.provider.api !== "")
      .map(([modelID]) => modelID)
    if (models.length > 0) result[id] = models
  }
  return result
}

export interface LoaderInterface {
  readonly load: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
}

export interface Interface {
  readonly get: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
  readonly refresh: (directory: string) => Effect.Effect<Snapshot, ACPError.Error>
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

export const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const loader = yield* Loader
    const snapshots = yield* SynchronizedRef.make(new Map<string, Effect.Effect<Snapshot, ACPError.Error>>())

    const cached = Effect.fnUntraced(function* (directory: string) {
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const current = items.get(directory)
          if (current) return [current, items] as const
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  const next = new Map(state)
                  next.delete(directory)
                  return next
                }),
              ),
            ),
          )
          return [next, new Map(items).set(directory, next)] as const
        }),
      )
    })

    const get = Effect.fn("ACPDirectory.get")(function* (directory: string) {
      return yield* yield* cached(directory)
    })

    const refresh = Effect.fn("ACPDirectory.refresh")(function* (directory: string) {
      return yield* SynchronizedRef.modifyEffect(
        snapshots,
        Effect.fnUntraced(function* (items) {
          const next = yield* Effect.cached(
            loader.load(directory).pipe(
              Effect.tapError(() =>
                SynchronizedRef.update(snapshots, (state) => {
                  const next = new Map(state)
                  next.delete(directory)
                  return next
                }),
              ),
            ),
          )
          return [next, new Map(items).set(directory, next)] as const
        }),
      ).pipe(Effect.flatten)
    })

    return Service.of({
      get,
      refresh,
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
