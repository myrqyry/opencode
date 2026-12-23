import { describe, expect, test } from "bun:test"
import { createRecord, shouldRecord, summarize } from "@/trajectory/record"

const event = {
  id: "evt_test",
  type: "session.next.tool.called",
  durable: { aggregateID: "ses_test", seq: 4, version: 1 },
  location: {
    directory: "/home/mat/private-project",
    workspaceID: "wrk_test",
    project: { id: "prj_test", directory: "/home/mat/private-project" },
  },
  metadata: { trace: "sensitive-trace-value", attempt: 2 },
  data: {
    sessionID: "ses_test",
    assistantMessageID: "msg_test",
    callID: "call_test",
    tool: "bash",
    input: {
      command: "cat /home/mat/private-project/secrets.txt",
      description: "read the secret file",
    },
    provider: { executed: false },
    cost: 0.42,
  },
}

describe("trajectory records", () => {
  test("summary mode keeps operational joins and metrics without content", () => {
    const record = createRecord(event, "summary", "2026-12-23T03:00:00.000Z")

    expect(record).toMatchObject({
      schema: "opencode.trajectory.v1",
      recordedAt: "2026-12-23T03:00:00.000Z",
      mode: "summary",
      event: {
        id: "evt_test",
        type: "session.next.tool.called",
        location: { workspaceID: "wrk_test", projectID: "prj_test" },
        data: {
          kind: "object",
          fields: {
            sessionID: "ses_test",
            assistantMessageID: "msg_test",
            callID: "call_test",
            tool: "bash",
            cost: 0.42,
          },
        },
      },
    })
    expect(JSON.stringify(record)).not.toContain("/home/mat")
    expect(JSON.stringify(record)).not.toContain("secret")
  })

  test("full mode is an explicit lossless capture", () => {
    const record = createRecord(event, "full")

    expect(record.event.location).toEqual(event.location)
    expect(record.event.data).toEqual(event.data)
  })

  test("summaries bound arrays and survive cycles", () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const value = summarize({ items: Array.from({ length: 30 }, (_, index) => index), cycle }, "test")

    expect(value).toMatchObject({
      kind: "object",
      fields: {
        items: { kind: "array", length: 30, omitted: 6 },
        cycle: {
          kind: "object",
          fields: { self: { kind: "circular" } },
        },
      },
    })
  })

  test("stream deltas require a separate opt-in", () => {
    expect(shouldRecord("session.next.text.delta", false)).toBeFalse()
    expect(shouldRecord("session.next.text.delta", true)).toBeTrue()
    expect(shouldRecord("session.next.step.ended", false)).toBeTrue()
  })
})
