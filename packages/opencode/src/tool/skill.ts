import path from "path"
import { Effect, Schema } from "effect"
import { Ripgrep } from "@opencode-ai/core/ripgrep"
import { Skill } from "../skill"
import { Permission } from "@/permission"
import type { PermissionV1 } from "@opencode-ai/core/v1/permission"
import * as Tool from "./tool"
import DESCRIPTION from "./skill.txt"

export const Parameters = Schema.Struct({
  name: Schema.optional(Schema.String.annotate({ description: "Exact skill name to load" })),
  query: Schema.optional(
    Schema.String.annotate({ description: "Search for skills by name or task; returns a short list" }),
  ),
})

export const SkillTool = Tool.define(
  "skill",
  Effect.gen(function* () {
    const skill = yield* Skill.Service
    const ripgrep = yield* Ripgrep.Service

    return {
      description: DESCRIPTION,
      parameters: Parameters,
      execute: (
        params: Schema.Schema.Type<typeof Parameters>,
        ctx: Tool.Context,
      ): Effect.Effect<Tool.ExecuteResult<{ name?: string; dir?: string; count?: number }>> =>
        Effect.gen(function* () {
          if (Boolean(params.name) === Boolean(params.query)) throw new Error("Provide exactly one of name or query")
          if (params.query) {
            if (!Array.isArray(ctx.extra?.skillRules)) throw new Error("Skill search requires session permissions")
            const ruleset = ctx.extra.skillRules as PermissionV1.Ruleset
            const list = (yield* skill.all()).filter(
              (item) => Permission.evaluate("skill", item.name, ruleset).action !== "deny",
            )
            const matches = Skill.search(list, params.query)
            return {
              title: "Skill search",
              output: Skill.compact(matches) || "No matching skills. Try different terms.",
              metadata: { count: matches.length },
            }
          }
          const info = yield* skill
            .require(params.name!)
            .pipe(Effect.catchTag("Skill.NotFoundError", (error) => Effect.die(new Error(error.message))))

          yield* ctx.ask({
            permission: "skill",
            patterns: [info.name],
            always: [info.name],
            metadata: {},
          })

          const dir = path.dirname(info.location)
          const base = dir
          const files = yield* ripgrep.find({
            cwd: dir,
            pattern: "!**/SKILL.md",
            hidden: true,
            follow: false,
            signal: ctx.abort,
            limit: 10,
          })

          return {
            title: `Loaded skill: ${info.name}`,
            output: [
              `<skill_content name="${info.name}">`,
              `# Skill: ${info.name}`,
              "",
              info.content.trim(),
              "",
              `Base directory for this skill: ${base}`,
              "Relative paths in this skill (e.g., scripts/, reference/) are relative to this base directory.",
              "Note: file list is sampled.",
              "",
              "<skill_files>",
              files.map((file) => `<file>${path.resolve(dir, file.path)}</file>`).join("\n"),
              "</skill_files>",
              "</skill_content>",
            ].join("\n"),
            metadata: {
              name: info.name,
              dir,
            },
          }
        }).pipe(Effect.orDie),
    }
  }),
)
