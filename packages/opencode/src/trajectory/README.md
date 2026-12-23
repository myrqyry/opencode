# Local trajectory recording

OpenCode can write a local JSONL trajectory for evaluating its agent harness. Recording is off by default and never uploads the trace.

## Enable summary recording

```sh
OPENCODE_TRAJECTORY=1 opencode
```

Summary records preserve event types, durable sequence metadata, session/message/tool identifiers, status-like labels, booleans, and numeric measurements. Other strings are replaced with their lengths. Absolute workspace paths are omitted. This makes the default useful for sequence, retry, tool-use, cost, and failure analysis without copying prompts, commands, model text, tool output, or file contents into the trace.

Stream-fragment events such as text and reasoning deltas are omitted unless separately enabled:

```sh
OPENCODE_TRAJECTORY=1 OPENCODE_TRAJECTORY_DELTAS=1 opencode
```

## Full recording

```sh
OPENCODE_TRAJECTORY=full opencode
```

Full mode records complete event payloads, including prompts, model output, commands, tool inputs and results, paths, and provider metadata. Use it only in a repository whose contents are safe to duplicate locally. `OPENCODE_TRAJECTORY_MODE=full` is an equivalent explicit setting.

## Output

Each process writes under the active application profile:

```text
~/.local/share/opencode/log/trajectories/<timestamp>-<pid>.jsonl
```

`latest.json` in the same directory points to the newest trace created by that profile.

Every line is independently parseable JSON. Event lines use schema `opencode.trajectory.v1`; run-start and run-end markers distinguish process boundaries. Writes are serialized, the file is opened with owner-only permissions, and a recorder failure disables recording without failing an agent event.

The format is an observation boundary, not an automatic training loop. Use it for regression comparisons, tool/retry/failure sequencing, cost analysis, and selecting trajectories to promote into tests. Normal agent behavior must not depend on the recorder being enabled.
