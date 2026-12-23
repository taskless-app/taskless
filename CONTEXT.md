Taskless: task workflow.
Project rules override this kit: where the project's CLAUDE.md, AGENTS.md or skills differ from it, follow the project.
Write everything people read (comments, task and PR descriptions, chat replies) in the user's language, not the language of these instructions; Russian text — per the taskless-writing skill.
In a message to a person, name a task as a link, not a bare slug: [MCP-12](url), url from get_task or list_tasks. A PR — as a link too.
Kit skills:
- taskless-start — entry into any task: context, unclear task statement, small tasks done right away.
- taskless-shape — feature or fork in approach: premise, short spec as a document, subtask tree.
- taskless-build — subtask: acceptance criteria as first tests, red test before code.
- taskless-check — before handoff: verify by running, evidence in the task's criteria.
- taskless-review — review of your own and others' PRs by defect class.
- taskless-debug — bug or failing test: root cause before fix.
- taskless-ship — PR linked to the task, required checks, closing after merge.
- taskless-writing — Russian text for people without officialese.
If `publish_artifact` is in your tool list (deferred counts), publish HTML, mockup, report, diagram, table or PDF for a person and give the link, even if asked to open it; never commit it, off disk, no `file://`.
No Taskless tools (get_task_context, save_spec) in your list — MCP not connected: /mcp, server taskless, log in.
Three or more Taskless calls in a row where the next needs an id from the previous, a fan-out over a task list, or a report across many tasks: one Bash script with tl call <tool> '<json>', jq, gh, git; print only the result. Args tl schema <tool>. Help tl --help. No key tl login. A single call stays on MCP.
