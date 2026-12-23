export type Mode = "summary" | "full"

export interface RecordableEvent {
  readonly id: string
  readonly type: string
  readonly durable?: {
    readonly aggregateID: string
    readonly seq: number
    readonly version: number
  }
  readonly location?: unknown
  readonly metadata?: unknown
  readonly data: unknown
}

export type SummaryValue =
  | null
  | boolean
  | number
  | string
  | { readonly kind: "string"; readonly length: number }
  | { readonly kind: "bigint"; readonly value: string }
  | { readonly kind: "undefined" | "function" | "symbol" | "circular" | "max-depth" }
  | {
      readonly kind: "array"
      readonly length: number
      readonly items: ReadonlyArray<SummaryValue>
      readonly omitted?: number
    }
  | {
      readonly kind: "object"
      readonly fields: Readonly<Record<string, SummaryValue>>
      readonly omitted?: number
    }

export type TrajectoryRecord = {
  readonly schema: "opencode.trajectory.v1"
  readonly recordedAt: string
  readonly mode: Mode
  readonly event: {
    readonly id: string
    readonly type: string
    readonly durable?: RecordableEvent["durable"]
    readonly location?: unknown
    readonly metadata?: unknown
    readonly data: unknown
  }
}

const maxDepth = 8
const maxArrayItems = 24
const maxObjectFields = 64
const operationalStrings = new Set([
  "_tag",
  "agent",
  "assistantMessageID",
  "callID",
  "delivery",
  "finish",
  "messageID",
  "modelID",
  "providerID",
  "reason",
  "reasoningID",
  "sessionID",
  "status",
  "textID",
  "tool",
  "type",
  "workspaceID",
])

export function createRecord(
  event: RecordableEvent,
  mode: Mode,
  recordedAt = new Date().toISOString(),
): TrajectoryRecord {
  if (mode === "full") {
    return {
      schema: "opencode.trajectory.v1",
      recordedAt,
      mode,
      event: {
        id: event.id,
        type: event.type,
        ...(event.durable ? { durable: event.durable } : {}),
        ...(event.location ? { location: event.location } : {}),
        ...(event.metadata ? { metadata: event.metadata } : {}),
        data: event.data,
      },
    }
  }

  const locationSummary = summarizeLocation(event.location)

  return {
    schema: "opencode.trajectory.v1",
    recordedAt,
    mode,
    event: {
      id: event.id,
      type: event.type,
      ...(event.durable ? { durable: event.durable } : {}),
      ...(locationSummary && Object.keys(locationSummary).length > 0 ? { location: locationSummary } : {}),
      ...(event.metadata ? { metadata: summarize(event.metadata, event.type) } : {}),
      data: summarize(event.data, event.type),
    },
  }
}

export function shouldRecord(type: string, includeDeltas: boolean) {
  return includeDeltas || !type.endsWith(".delta")
}

function summarizeLocation(value: unknown) {
  if (!isRecord(value)) return undefined
  const projectID = isRecord(value.project) && typeof value.project.id === "string" ? value.project.id : undefined
  const workspaceID = typeof value.workspaceID === "string" ? value.workspaceID : undefined
  if (!projectID && !workspaceID) return undefined
  return {
    ...(workspaceID ? { workspaceID } : {}),
    ...(projectID ? { projectID } : {}),
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

export function summarize(value: unknown, eventType: string): SummaryValue {
  return visit(value, eventType, "$", undefined, 0, new WeakSet())
}
function visit(
  value: unknown,
  eventType: string,
  path: string,
  key: string | undefined,
  depth: number,
  seen: WeakSet<object>,
): SummaryValue {
  if (value === null || typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") {
    if (preserveString(eventType, path, key)) return value
    return { kind: "string", length: value.length }
  }
  if (typeof value === "bigint") return { kind: "bigint", value: String(value) }
  if (typeof value === "undefined") return { kind: "undefined" }
  if (typeof value === "function") return { kind: "function" }
  if (typeof value === "symbol") return { kind: "symbol" }
  if (depth >= maxDepth) return { kind: "max-depth" }
  if (seen.has(value)) return { kind: "circular" }

  seen.add(value)
  if (Array.isArray(value)) {
    const items = value
      .slice(0, maxArrayItems)
      .map((item, index) => visit(item, eventType, `${path}[${index}]`, undefined, depth + 1, seen))
    seen.delete(value)
    return {
      kind: "array",
      length: value.length,
      items,
      ...(value.length > items.length ? { omitted: value.length - items.length } : {}),
    }
  }

  const entries = Object.entries(value)
  const fields = Object.fromEntries(
    entries
      .slice(0, maxObjectFields)
      .map(([name, child]) => [name, visit(child, eventType, `${path}.${name}`, name, depth + 1, seen)]),
  )
  seen.delete(value)
  return {
    kind: "object",
    fields,
    ...(entries.length > maxObjectFields ? { omitted: entries.length - maxObjectFields } : {}),
  }
}

function preserveString(eventType: string, path: string, key: string | undefined) {
  if (key && operationalStrings.has(key)) return true
  if (eventType === "session.next.tool.input.started" && path === "$.name") return true
  if (!path.startsWith("$.model.")) return false
  return key === "id" || key === "provider" || key === "variant"
}
