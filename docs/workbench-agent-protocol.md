# Workbench Agent 操作协议

内置 VelarOS Agent 和外部 MCP 客户端通过同一套动作控制当前项目窗口。文件、编辑器、面板、设置和运行控制台由 Workbench 执行真实的界面操作。

## 内置 Agent

用户在聊天输入框的「+」中打开「IDE 控制」后，本轮可以直接导入 `velaros:workbench`。模块声明、全部动作参数与用法随本轮上下文注入。

`invoke()` 执行单步，`run({ steps })` 执行一组步骤。连续提交对不同文件的编辑或保存时可以并行，同一文件的操作和界面操作保持顺序。执行开始前进入控制状态，完成或中断后自动退出。步骤需要动态使用前一步的返回值时，可在一段 JavaScript 里声明控制范围。

搜索和命令默认在后台执行。传 `view: { show: true, holdMs: 1800 }` 可以显示动作界面并停留。可在运行任务后再用 `search.results` 或 `console.output` 显示同一个任务。打开文件和应用改动时，默认按「设置 → IDE 控制 → 自动跟随 Agent 编辑」决定是否切换编辑器视图。单步操作可通过 `view.show` 覆盖这一偏好。

```js
import { acquire, invoke, release } from 'velaros:workbench'

const control = await acquire()
if (!control.ok) throw new Error(control.error.message)
try {
  const opened = await invoke({
    action: 'editor.open',
    args: { path: 'src/main.ts' },
  })
  if (!opened.ok) throw new Error(opened.error.message)
  const document = opened.value.document
  const buffer = await invoke({ action: 'editor.read', target: document })
  console.log(buffer)
} finally {
  await release()
}
```

## 外部客户端

先在 Workbench 中打开项目，再注册随应用提供的 stdio MCP 适配器。开发版端点文件位于项目仓库的 `.velaros/data/workbench-app/workbench-agent.json`。Windows 安装版使用安装目录下的 `data/workbench-agent.json`，其他平台安装版使用 Electron 用户目录中的同名文件。安装版适配器位于 `resources/workbench-agent-mcp.mjs`。

```powershell
codex mcp add velaros-workbench -- node "D:/Projects/VelarOS-Workbench/scripts/workbench-agent-mcp.mjs" --endpoint "D:/Projects/VelarOS-Workbench/.velaros/data/workbench-app/workbench-agent.json" --project "D:/Projects/VelarOS-Workbench"
```

首次调用时用户会在 IDE 中批准连接。工具名为 `workbench_invoke`、`workbench_run` 等。无参数的工具传空对象 `{}`。MCP 适配器处理本地连接和配对。直接连接本地端点的客户端使用逐行 UTF-8 JSON-RPC 2.0，方法名为 `workbench.invoke` 等。

## 方法

| 方法 | 输入 | 结果 |
| --- | --- | --- |
| `discover()` | 空 | `actions`，含动作 ID、输入和结果 schema、目标类型、模式 |
| `acquire()` | 空 | `{ active: true }`，控制连接绑定的项目窗口 |
| `inspect()` | 可选 `{ sections, after, limit }` | `{ items, next }`。默认返回编辑器、布局和焦点 |
| `invoke()` | `{ action, args?, target?, mode?, view? }` | 执行一个动作并返回回执 |
| `run()` | `{ steps: [{ action, args?, target?, mode?, view? }] }` | 按输入顺序返回结果。失败的并行组结束后停止后续步骤 |
| `watch()` | 可选 `{ after, limit, waitMs }` | `{ events, next }`，下一次用 `next` 作为 `after` |
| `release()` | 空 | `{ released: true }` |

`inspect` 的 `sections` 可选 `editors`、`layout`、`focus`、`settings`、`jobs`、`controls` 和 `commands`。读更多项目时沿用同一组 `sections`，传上一页的 `next`。控件和命令引用可以交给 `ui.perform` 和 `command.dispatch`。

方法返回 `{ ok: true, value }` 或 `{ ok: false, error }`。`invoke` 成功时，`value` 直接是动作结果，`effects` 记录实际影响。如果动作结束时无法确定是否产生影响，`error.details.outcome` 会说明。

## 常用动作

动作参数以 [workbenchAgent.ts](../src/shared/workbenchAgent.ts) 中的注册表为准。没有参数时省略 `args`。读写模式根据动作自动选择，支持预览的动作可显式传 `mode: 'preview'`。针对文档、控件和任务的动作直接传回上一步返回的完整 `target` 引用。遇到 `STALE_REFERENCE` 时重新获取目标。

| 动作 | 参数与行为 |
| --- | --- |
| `editor.open` | `{ path }`。相对项目根路径，可传 `location: { line, column }` 定位，行和列从 1 开始 |
| `editor.read` | 文档目标。读取包含未保存改动的当前缓冲区 |
| `editor.applyEdits` | 文档目标。每处改动传 `{ oldText, newText }` 或 `{ from, to, text }`，按缓冲区顺序排列且互不重叠。立即应用，默认显示红绿差异块和「撤销」。关闭标签时改动块消失，文件内容按编辑器正常流程保存 |
| `editor.demonstrate` | 文档目标。按顺序播放 `{ steps: [{ text, at?, replace?, intervalMs? }, { pauseMs }] }`。省略 `at` 从当前光标开始，可用文字步骤写注释或源码。每段播完才提交到缓冲区 |
| `editor.save` | 文档目标。按编辑器正常流程保存 |
| `editor.annotate` | 文档目标，`{ annotations: [{ startLine, endLine, title?, body }] }`。行号从 1 开始且包含两端。Workbench 会打开第一条讲解。讲解范围发生变化后会移除对应气泡 |
| `search.start` | `{ kind: 'files' 或 'text', query }`。返回匹配结果和任务引用。开启显示时使用全局搜索弹窗 |
| `search.results` | 搜索任务目标。可用 `after` 和 `limit` 分页 |
| `settings.read` | `{ key }` |
| `settings.update` | `{ key, value }`。后台修改并立即生效。可传 `expectedRevision`，要求设置值与读取时一致 |
| `settings.reveal` | `{ key }`。定位设置项，适用于用户询问设置位置 |
| `runConfigurations.list` | 无参数，返回配置和 ID |
| `runConfigurations.configure` | `{ name, command, cwd?, id? }`。后台保存，用已有 ID 更新 |
| `runConfigurations.reveal` | `{ id? }`。定位运行配置，适用于用户询问配置位置 |
| `console.run` | `{ command }` 或 `{ configurationId }`。返回任务引用。开启显示时打开运行面板 |
| `console.output`、`console.stop` | 运行任务目标 |

## 控制权与暂停

一个窗口同时由一个 Agent 控制。进入控制后，项目窗口顶部显示可拖动提示 **VelarOS is using your Workbench · 按Esc退出**，边缘显示主题色光晕。内置 Agent 沿用聊天权限策略，需要确认时显示原有聊天审批卡。控制结束时恢复临时搜索、配置窗口和运行面板。打开的文件和已提交到缓冲区的编辑会保留。

Esc 交回控制、取消待执行动作并发出 `control.paused`。演示中尚未播完的片段会撤回，已完成的片段会保留。内置聊天收到「继续」时，Agent 会拿到上次完成、中断和未执行的步骤。用户撤销差异块时，原会话的下一轮会收到撤销的位置与片段。外部客户端可以通过 `watch` 读取暂停，并在用户允许继续后重新进入控制。

## 本地项目记忆

Workbench 只授予当前工作区的项目库。开启记忆和辅助模型自动保存时，成功交付后的独立请求可对用户明确声明的持续约定分类，例如分支、交付检查和兼容范围。助手不决定工作区或正文，不从工作区内容学习用户偏好。撤权、删除、取消及显式修改优先。关闭自动保存不影响已有约定的读取。

同工作区后续普通用户任务按主题预取至多三条有效约定，仅在首个接纳帧的动态分区 `runtime.recalledMemory` 提供。检索不调用模型，明确检索和用户要求的存删继续通过现有记忆接口执行。

更正只影响当前工作区对应的自动规则。例如“更正：这个项目以后统一用 pnpm”只替换对应包管理器。明确指出“之前关于分支的项目约定记错了”时只撤回分支规则。管理列表排除停用版本，读取列表和成功自动写入可触发分批回收，删除仍核对显示版本。Desktop 与 Workbench 并发编辑同一工作区时，手动版本优先。
