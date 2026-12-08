# {{projectName}}

A Kortix workspace. Talk to **My Kortix** in the Kortix app. It does the work
itself, with your permissions, and brings in this workspace's agents for work
that runs in parallel.

This workspace starts with one agent, **Worker** (`agents.worker` in
`kortix.yaml`, prompt in `agents/worker.md`). It does general-purpose work:
coding, research, writing, ops and data work. Add specialist agents next to
it; My Kortix hands them the work that fits them.

| Path | What it holds |
| --- | --- |
| `kortix.yaml` | The workspace: its agents and what each may use, triggers, sandbox. |
| `agents/<name>.md` | One agent's instructions. `kortix.yaml` points at it with `prompt_file`. |
| `skills/<name>/SKILL.md` | Skills an agent loads when a task matches. |
| `memory/` | The workspace's memory. Agents read and add to it. |

Add an agent, a skill or a trigger by asking My Kortix, in **Customize** and **Workspace settings**, or by
editing `kortix.yaml`. Check the file with `kortix validate`. The full reference
is at https://kortix.com/docs/developers#kortixyaml-reference.
