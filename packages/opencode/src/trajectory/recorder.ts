import { Context, Effect, Layer, Semaphore } from "effect"
import { dirname, join } from "node:path"
import { makeGlobalNode } from "@opencode-ai/core/effect/app-node"
import { EventV2 } from "@opencode-ai/core/event"
import { FSUtil } from "@opencode-ai/core/fs-util"
import { Global } from "@opencode-ai/core/global"
import { createRecord, shouldRecord, type Mode } from "./record"

export interface Info {
  readonly enabled: boolean
  readonly mode?: Mode
  readonly path?: string
}

export class Service extends Context.Service<Service, Info>()("@opencode/TrajectoryRecorder") {}

interface Shared {
  readonly target: string
  readonly mode: Mode
  readonly includeDeltas: boolean
  readonly safeWrite: (value: unknown) => Effect.Effect<void>
  refs: number
}

const managerLock = Semaphore.makeUnsafe(1)
let shared: Shared | undefined

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const enabled = truthy(process.env.OPENCODE_TRAJECTORY)
    if (!enabled) return Service.of({ enabled: false })

    const events = yield* EventV2.Service
    const fs = yield* FSUtil.Service
    const global = yield* Global.Service
    const mode = recordingMode(process.env.OPENCODE_TRAJECTORY, process.env.OPENCODE_TRAJECTORY_MODE)
    const includeDeltas = truthy(process.env.OPENCODE_TRAJECTORY_DELTAS)

    return yield* Effect.gen(function* () {
      const manager = yield* managerLock.withPermit(
        Effect.gen(function* () {
          if (shared) {
            shared.refs += 1
            return shared
          }

          const target = join(global.log, "trajectories", `${stamp()}-${process.pid}.jsonl`)
          const latest = join(dirname(target), "latest.json")
          const writeLock = Semaphore.makeUnsafe(1)
          const encoder = new TextEncoder()
          let writable = true

          yield* fs.ensureDir(dirname(target))
          yield* fs.writeWithDirs(
            target,
            stringify({
              schema: "opencode.trajectory.v1",
              recordedAt: new Date().toISOString(),
              kind: "run.started",
              mode,
              includeDeltas,
              pid: process.pid,
            }) + "\n",
            0o600,
          )
          yield* fs.writeWithDirs(
            latest,
            stringify({
              schema: "opencode.trajectory.latest.v1",
              recordedAt: new Date().toISOString(),
              mode,
              path: target,
              pid: process.pid,
            }) + "\n",
            0o600,
          )

          const safeWrite = (value: unknown) => {
            if (!writable) return Effect.void
            return writeLock
              .withPermit(
                Effect.scoped(
                  fs
                    .open(target, { flag: "a", mode: 0o600 })
                    .pipe(Effect.flatMap((file) => file.writeAll(encoder.encode(stringify(value) + "\n")))),
                ),
              )
              .pipe(
                Effect.catchCause((cause) =>
                  Effect.gen(function* () {
                    writable = false
                    yield* Effect.logWarning("trajectory recorder disabled after write failure", { cause, target })
                  }),
                ),
              )
          }

          shared = { target, mode, includeDeltas, safeWrite, refs: 1 }
          return shared
        }),
      )

      yield* Effect.addFinalizer(() =>
        managerLock.withPermit(
          Effect.suspend(() => {
            manager.refs -= 1
            if (manager.refs > 0) return Effect.void
            if (shared === manager) shared = undefined
            return manager.safeWrite({
              schema: "opencode.trajectory.v1",
              recordedAt: new Date().toISOString(),
              kind: "run.ended",
              mode: manager.mode,
              pid: process.pid,
            })
          }),
        ),
      )

      const unsubscribe = yield* events.listen((event) => {
        if (!shouldRecord(event.type, manager.includeDeltas)) return Effect.void
        return manager.safeWrite({ ...createRecord(event, manager.mode), pid: process.pid })
      })
      yield* Effect.addFinalizer(() => unsubscribe)

      return Service.of({ enabled: true, mode: manager.mode, path: manager.target })
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("trajectory recorder could not start", { cause }).pipe(
          Effect.as(Service.of({ enabled: false })),
        ),
      ),
    )
  }),
)

function truthy(value: string | undefined) {
  if (!value) return false
  return !["0", "false", "no", "off"].includes(value.toLowerCase())
}

function recordingMode(enabled: string | undefined, configured: string | undefined): Mode {
  return enabled?.toLowerCase() === "full" || configured?.toLowerCase() === "full" ? "full" : "summary"
}

function stamp() {
  return new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
}

function stringify(value: unknown) {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? String(item) : item))
}

export const node = makeGlobalNode({
  service: Service,
  layer,
  deps: [EventV2.node, FSUtil.node, Global.node],
})

export * as TrajectoryRecorder from "./recorder"
