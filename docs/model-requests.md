# Workbench model request sources

Conversation models are selected in the chat composer from the configured provider's live catalog, using the same UI control as Desktop. Settings contain provider connections, the code-completion model and the assistant model. The assistant follows the current conversation model by default. Each provider profile can select a model or disable the assistant. Automatic project memory is a separate opt-in. It requires project memory access and a completed, published user turn. A change to the model settings or memory permission invalidates outstanding proposals. Explicit corrections can replace an automatic project convention. Withdrawn, expired and pending entries stay out of recall. Manual changes take priority. Live and idle sessions share the task ledger directory for usage receipts. Only the built-in agent uses this selection. Platform resolves the override on demand and keeps background jobs separate from chat progress. Claude Code and Codex have separate sidebar entries, each restoring its own conversations and exposing only that engine's model catalog.

The Platform owns the Agent loop, native `exec` tool, Node environment, generated capability
contracts and context history. Workbench composes the code workspace capabilities and
supplies IDE instructions, project rules and user context. The Node integration suite in
`scripts/test/conversationRuntime.test.mjs` uses a scripted native-tools model with real subprocesses.

Background history, recovery and memory use fresh drivers and independent context limits. Following the selected model reuses the resolved provider and its concurrency pool. A route digest scopes the timing samples restored by Platform across submissions. Only dispatched calls count, including usage received during cancellation.

| Entry | Actual source | Verification |
| --- | --- | --- |
| Native execution and context | Explicit storage/binding/model/modules passed to `createRuntime`, with `velaros/node.createNodeExecutionEnvironment` in `WorkbenchConversationSession.ts` | Native `exec` edits a file, imports project operations, runs execa and returns actual stdout. Cancellation stops a running process. |
| Capability directory | Platform generated contracts; `residentModules: []` and `$VELAROS_HOST_DIR/index.json` | Real Node imports and discovery cover project, code, images, browser/devtools/cdp, web, sub-agents and project chat collaboration. |
| Host instructions | `WorkbenchConversationRules.buildHostInstructions` | IDE identity, reply language, first-line Node/Shell comment and execution modes are checked in actual requests. |
| Project rules | `ProjectCapabilityProvider.projectRules` → quoted project rule section | Rule files remain verbatim, capped at 32,000 characters; the integration suite checks an AGENTS.md rule. |
| Environment | OS, browser, project cwd, execution scope and home from the host | Refreshed with the request; sandbox scope is checked against a real denied write. |
| Long-term memory | Project scope passed to Platform memory operations | The host prompts the assistant to look up project memory when a request depends on previous context or an unclear reference. The prompt and recall are available in memory-enabled runs. |
| Project host bindings | `WorkbenchConversationProject.ts` builds the project kernel, project/code/images modules and context source/snapshot from `@velaros-ai/capabilities/project` | A regular project run can edit files, query language diagnostics and send local images to the next model request; image paths remain bounded by the project root. |
| Code tools | `resolveWorkbenchNodeEnvironment` and `workbenchNodePackages.json` | Host-provided npm packages load on import; discovery reads metadata and project-installed versions take precedence. The release verifier executes the packaged dependencies. |
| Project chat collaboration | Generated `velaros:sessions` surface and project-scoped host | Delegation receives its matching input outcome; tell appends accepted guidance to an active run and refuses an idle target. Cancellation, removed targets and waiting cycles remain explicit. |
| Background commands | Shared execution host and project/chat-scoped controls | Real interactive subprocesses accept input and stop; matching chat ids in different projects stay isolated even with the same cwd. |
| Working notes | Active session methods; idle `openSessionControl` lease with the same product-verified execution binding | Two revisions survive run closure; idle reads launch no Node, model or capabilities. Pagination, stale reads and notifications retain their semantics. |
| User context | `standaloneWorkbenchChatAdapter.tsx` attachment/file/browser-element context | Paths are delivered with user text; images retain multimodal data, with a text-only fallback covered by integration. |
| Guidance and answers | Platform steer/answer and Workbench interaction board | Running sessions receive user guidance and decisions; approval refusal starts no process. |

The Workbench host consumes public Platform/UI package entries. Contract declarations and model
schemas remain generated and owned by Platform.

Unknown model capacities use a provisional 1,000,000-token window, matching Desktop. Declared
limits take precedence. Explicit provider context/input limits calibrate the active driver; an
unquantified context rejection tightens near the rejected input. Calibration is cached per session,
model and connection configuration. Context maintenance and the composer gauge use the driver input
budget, and the gauge labels provisional capacity while retaining the latest usage during execution.
