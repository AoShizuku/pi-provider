# UI

> 总览见 `../DESIGN.md`。本文画出预计的界面，**示意图都是待调整的草稿**，直接在图上改或在旁边批注即可。
> 界面文案用英文（和 `/background`、`/agents` 一致，也让示意图里的框线对得齐）；文档用中文。

## 0. 设计语言（沿用 bg-shell / subagent）

> 这张表已汇总进 [pi-shizuku 的 `design_style.md`](https://github.com/AoShizuku/pi-shizuku/blob/main/design_style.md)，那里是各插件共用的总表；这里保留本插件怎么用的那一列。

| 约定 | 来源 | 本插件怎么用 |
|---|---|---|
| **列表在底部，长内容 / 表单用浮层** | `pi-background-shell/DESIGN.md` §3.8、`pi-subagent/docs/07-ui.md` §7 | 底部面板放 Providers / Models 两页；表单、预设选择、刷新对比都是浮层 |
| 底部列表 = 不带 `overlay` 的 `ctx.ui.custom`，占编辑器的位置；对话记录保持可见；关闭后 pi 恢复编辑器和其中的文字 | 同上 | 同 |
| 浮层 = `overlay: true`，居中，宽 90%、高至多 80%；浮层自己开窗滚动（`ScrollView` 在浮层里不会滚，见 subagent 07 §6） | 同上 | 表单超过一屏时跟着焦点字段滚动 |
| 浮层关闭时 pi 把焦点还给打开它的组件，底部列表不关、选中项不变 | 同上 | 保存或取消表单后回到面板，光标还在原来那一行 |
| 选中行：第 0 列 accent 色竖标 `▎` + 整行 `selectedBg` 底色；底色上的弱化文字用 `muted` | `pi-hud/DESIGN.md` §2.1 | 面板列表、表单的焦点字段、浮层里的列表都用这一套 |
| 危险操作连按两次：`x x`；确认态竖标换 `error` 色、底色换 `toolErrorBg`，提示行整行 error 色 | bg-shell §3.8 "kill 确认" | 删除 provider / 模型用 `x x`；表单有未保存修改时 `esc esc` 放弃 |
| 底部提示行：`key action · key action · …` | 同上 | 同 |
| 左栏：标识在第 0 列，内容从第 2 列起 | pi-shizuku 的 `README.md` "左栏约定" | 同 |
| 运行中用 accent 色 `●` | pi-shizuku 的 `README.md` | 测试、拉取模型进行中 |

示意图里的记号：

- `▎` 选中行（实际还有整行底色，图里画不出）
- `«Providers»` 当前页签（实际是 accent 色 + 粗体，未选中的页签用 `dim`）
- `▏` 输入光标
- `‹ value ›` 可用 `←→` 切换的选项值
- `⚠` 这个值是默认值，没有任何元数据来源

## 1. 整体结构

```
                       ┌──────────────────────────┐
  /provider ─────────▶ │ 底部面板（编辑器位置）     │
                       │   «Providers» ⇄ Models    │  Tab 切换
                       └───────┬──────────────────┘
          a / e / r / Enter …  │  打开浮层（面板不关，在下面等着）
          ┌────────────────────┼─────────────────────┬────────────────────┐
          ▼                    ▼                     ▼                    ▼
   预设选择浮层 §4.1     Provider 表单 §3       Model 表单 §6        刷新对比浮层 §5
          │ 选中后换成           │ 新增时保存后接            │ 多选时换成
          └──────▶ Provider 表单 ┘──────▶ 刷新对比浮层     批量编辑表单 §6.4
```

**同一时间最多一个浮层**。浮层之间的跳转（预设 → 表单 → 对比）是"关掉当前的、打开下一个"，不叠加；任何浮层关闭后都回到底部面板。
理由：pi 支持叠浮层，但第二层浮层的焦点归还、`esc` 语义都要自己理清；叠两层以上，用户也说不清 `esc` 会回到哪。

## 2. 底部面板

### 2.1 Providers 页

左侧 provider 列表，右侧方框预览选中 provider 的模型。

```
─ «Providers»  Models ────────────────────────────────── 4 providers · 23 models ─

▎ deepseek          3/3  ✓     ╭─ deepseek ──────────────────── openai-completions ─╮
  relay-cc          5/12 ✓     │ https://api.deepseek.com/v1                        │
  local-vllm        1/1  ✗     │ key $DEEPSEEK_API_KEY · tested 2m ago ✓ 420ms      │
  openrouter        6/14 ○     │                                                    │
  ─ built-in ─                 │   deepseek-chat           128K    8K       text    │
  moonshotai        2 adj      │   deepseek-reasoner       128K   64K   ✻   text    │
  zai               —          │ ⚠ deepseek-v4-flash       128K   16K       text    │
                               ╰────────────────────────────────────────────────────╯
tab models · enter open · a add · e edit · t test · r refresh · space on/off · x delete · esc close
```

左列：

| 列 | 内容 |
|---|---|
| 名字 | provider id；名字和 id 不同时显示名字，id 放到右框标题 |
| `3/3` | 可见模型数 / 总模型数 |
| 状态 | `✓` 上次测试通过；`✗` 失败（红）；`●` 正在测试 / 拉取（accent）；`·` 没测过；`○` 已停用（整行 `dim`）；`!` 注册失败（红，右框显示错误） |

- 自建 provider 在上，`─ built-in ─` 分隔线下面是**有过调整**的内置 provider（`2 adj` = 调整过 2 个模型）。没调整过的内置 provider 默认不列出，按 `b` 切换"显示全部内置 provider"。【待定：要不要默认就全列】
- 内置 provider 的状态列显示 `/login` 的鉴权状态（`✓` 有 key / `—` 没有）。

右框（预览，只读）：

- 标题：id + 协议
- 第 1 行 baseUrl；第 2 行 key 形式（字面量显示 `sk-…a1b2`，`$ENV` / `!cmd` 原样）+ 上次测试结果
- 下面每个模型一行：`⚠` 标记 · id · 上下文 · 最大输出 · `✻` 支持思考 · 输入模态（`text` / `text+img`）。隐藏的模型整行 `dim`
- 模型太多时右框显示前 N 行 + `… 9 more · enter to open`
- 注册失败的 provider：右框显示错误原因和 `e edit to fix`

### 2.2 Models 页

所有 provider 的模型，按 provider 分"章节"。

```
─ Providers  «Models» ───────────────────────── all · 23 models · ⚠ 2 · 0 marked ─

─ deepseek ───────────────────────────────────────── openai-completions · 3/3 ─
▎   deepseek-chat              128K    8K       text      0.27 / 1.10   models.dev
    deepseek-reasoner          128K   64K   ✻   text      0.55 / 2.19   models.dev
  ⚠ deepseek-v4-flash          128K   16K       text         —          default
─ relay-cc ──────────────────────────────────────── anthropic-messages · 5/12 ─
    claude-sonnet-4-5          200K   64K   ✻   text+img  3.00 / 15.0   pi
    claude-opus-4-1            200K   32K   ✻   text+img  15.0 / 75.0   pi • edited
    gpt-5                      400K  128K   ✻   text+img  1.25 / 10.0   models.dev
    gemini-2.5-pro  hidden      1M   64K   ✻   text+img  1.25 / 10.0   models.dev
  ↓ 15 more
tab providers · enter edit · space mark · h hide · a add · t test · / search · f filter · x delete · esc
```

| 列 | 内容 |
|---|---|
| 第 2 列 | `⚠` 没有元数据来源，参数全是默认值；`◆` 已标记（批量编辑用，见 §6.4）；两者同时有时显示 `◆` |
| id | 隐藏的模型整行 `dim`，id 后面跟 `hidden` |
| 上下文 / 最大输出 | `K` / `M` 缩写，四舍五入到整数 |
| `✻` | 支持思考 |
| 输入 | `text` / `text+img` |
| 价格 | 输入 / 输出，美元每百万 token；没有价格显示 `—`。终端窄于 100 列时隐藏这一列 |
| 来源 | 元数据来源：`pi` / `models.dev` / `default`；有字段被用户改过时追加 `• edited`；被 `models.json` 遮住时追加 `• models.json`（黄） |

章节头：`─ provider id ──…── 协议 · 可见/总数 ─`，和面板顶边同一种写法（`design_style.md` §4.1），id 用 `muted` 色、从第 2 列开始；窄屏时右侧只留 `可见/总数`。内置 provider 的章节头标 `built-in`。

### 2.3 按键

**Providers 页**

| 键 | 作用 |
|---|---|
| `↑↓` | 选 provider |
| `Enter` | 切到 Models 页，并滚到这个 provider 的章节，光标落在章节第一个模型上 |
| `Tab` | 切到 Models 页，光标落在上次 Models 页的位置（不跳章节） |
| `a` | 新增 provider（§4） |
| `e` | 编辑 provider（§3）；内置 provider 只读，打开后只能看 |
| `t` | 测试（DESIGN §3.6），状态列变 `●`，结束后变 `✓` / `✗` |
| `r` | 刷新模型列表，打开对比浮层（§5）；内置 provider 无效 |
| `space` | 启用 / 停用 provider（停用 = 整个 provider 不注册）；内置 provider 无效 |
| `x x` | 删除；内置 provider 是"清除所有调整"；正在用的 provider 拒绝，提示行显示原因 |
| `b` | 显示 / 收起没调整过的内置 provider |
| `esc` / `q` | 关闭面板 |

**Models 页**

| 键 | 作用 |
|---|---|
| `↑↓` / `PgUp` `PgDn` / `Home` `End` | 移动 |
| `[` `]` | 跳到上一个 / 下一个章节 |
| `Enter` | 打开模型表单（§6）；有标记时打开批量编辑（§6.4） |
| `Tab` | 切回 Providers 页，选中当前章节的 provider |
| `space` | 标记 / 取消标记（只能在同一个章节里标记，跨章节标记时先清掉旧标记 【待定】） |
| `h` | 隐藏 / 显示（有标记时作用于全部标记） |
| `a` | 在当前章节加模型：弹一个两项的小选择——`Discover from /models`（→ §5）或 `Enter id manually`（→ §6，ID 字段可编辑） |
| `t` | 测试这个模型 |
| `/` | 进入搜索（静默兼容中文标点 `、`）：提示行变成 `search ▏`，之后**所有可打印字符都进搜索框**（包括 `q` `x` `h`），按 id 子串过滤，章节头保留；`Enter` 确认并留在过滤结果里，`esc` 清空搜索 |
| `f` | 循环过滤：`all` → `⚠ no metadata` → `edited` → `hidden` → `marked`，当前过滤显示在右上角 |
| `x x` | 删除模型（有标记时删除全部标记的）；内置模型是"清除调整" |
| `esc` / `q` | `esc` 依次清标记、清搜索词、关闭面板；`q` 直接关闭面板 |

为什么搜索要先按 `/`：面板里的字母都是快捷键。fanchaozz 让字母既是快捷键又是搜索输入，结果搜 `qwen` 时 `q` 直接退出（DESIGN §2.2）。浮层里的列表（预设选择、刷新对比）没有字母快捷键，就直接打字搜索。

### 2.4 尺寸

- 高度：pi 不限制编辑器位置组件的高度，面板自己限高 `min(18, max(8, 终端行数 × 45%))`，超出部分用 `↑ N more` / `↓ N more` 提示，和 `/agents` 列表一样。
- Providers 页左列宽 `min(28, 终端宽 × 30%)`，右框占剩下的。终端窄于 80 列时右框不画，只剩左列表，选中行下面多一行 `3 models · openai-completions · ✓`。
- Models 页窄于 100 列时隐藏价格列，窄于 80 列时再隐藏来源列。

## 3. Provider 表单

### 3.1 自建 provider

`a`（经预设选择后）或 `e` 打开。浮层，宽 90%、高至多 80%。

```
╭─ Edit provider · relay-cc ───────────────────────────────────────────────────────╮
│                                                                                  │
│   Name           Relay CC                                                        │
│   ID             relay-cc                                       read-only        │
│ ▎ Protocol       ‹ anthropic-messages ›                                          │
│   Base URL       https://relay.example.com/v1                                    │
│   Auth           ‹ env ›   $RELAY_CC_KEY                        resolved ✓       │
│   Auth header    ‹ x-api-key ›                                                   │
│   Headers        1 header                                       enter to edit    │
│   Discovery      ‹ endpoint ›  /models                                           │
│   Enabled        ‹ yes ›                                                         │
│                                                                                  │
│   ▸ Model defaults   applied to every model in this provider     (none)          │
│   ▸ Compatibility    anthropic-messages · 1 set                                  │
│                                                                                  │
│ tab/⇧tab field · ←→ choose · ctrl+t test · ctrl+s save · esc cancel              │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

字段：

| 字段 | 类型 | 说明 |
|---|---|---|
| Preset | 只读 | 只在从预设新增时出现，显示来源预设；有预设时多一个 `ctrl+p` 重新套用预设的 baseUrl / 协议 |
| Name | 文本 | 显示名 |
| ID | 文本 | 新增时由 Name 自动生成（小写、空格变 `-`），可改；保存后只读【待定 Q5】。与内置 provider 或已有 id 重名时字段标红 |
| Protocol | 选项 | `openai-completions` / `openai-responses` / `anthropic-messages` / `google-generative-ai` / 其它（列出 `modelRegistry.getAll()` 里出现过的全部 api）。新增时按 baseUrl 猜一个默认值 |
| Base URL | 文本 | 失焦时校验：必须 http(s)；http 且不是 localhost 时提示 `key will be sent in plain text` |
| Auth | 选项 + 文本 | `none` / `literal` / `env` / `command`；右侧显示解析结果（`resolved ✓` / `$X is not set` / `command failed`），不显示解析出来的值 |
| Auth header | 选项 | 按协议给选项：`Bearer` / `x-api-key` / `none` |
| Headers | 子编辑 | `Enter` 展开成键值行（§3.3） |
| Discovery | 选项 + 文本 | `endpoint` + 路径（空 = 自动试 `/models`、`/v1/models`）/ `manual` |
| Enabled | 选项 | 停用 = 不注册 |
| Model defaults | 折叠区 | 展开后是模型表单的 Limits / Capabilities / Cost 三组（§6），作用于这个 provider 的全部模型，优先级在元数据之上、模型自己的修改之下 |
| Compatibility | 折叠区 | 见 §3.4 |

### 3.2 表单的通用交互

所有表单（provider、model、批量）共用一套：

- `Tab` / `⇧Tab`（也可以 `↓` `↑`）在字段之间移动，焦点字段用 `▎` + 底色。**焦点在字段上就是在编辑**：文本字段直接打字、`←→` 移动光标；没有 fanchaozz 那种"先 Enter 进编辑态"的两态。
- 选项字段：`←→` 切换；`Enter` 展开下拉（选项多于 5 个时，如 Protocol），下拉里可以打字过滤。
- 数字字段：接受 `131072`、`128k`、`128K`、`1m`、`1.5M`，右侧显示换算结果 `(128K)`。
- 折叠区：焦点在 `▸` 行上按 `Enter` 或 `→` 展开、`←` 收起。
- 校验：失焦时校验，错误显示在字段右侧（error 色），字段名也变 error 色；`ctrl+s` 时有错就跳到第一个错误字段，不保存。
- 粘贴：支持 bracketed paste；secret 字段粘贴时去掉首尾空白和换行，含非 Latin-1 字符时标红（fanchaozz 踩过：fetch 报 ByteString 错误）。
- 未保存修改：`esc` 第一次时提示行整行变 error 色 `unsaved changes · esc again to discard · ctrl+s to save`；任意其它键取消这个状态。和 `x x` 是同一套机制。
- 表单比浮层高时，浮层跟着焦点滚动，保证焦点字段可见；滚轮也能滚。

### 3.3 Headers 子编辑

```
│ ▎ Headers        ▾                                                               │
│                  anthropic-version     2023-06-01                                │
│                  X-Relay-Group      ▏                                            │
│                  + add header                                                    │
```

- 每行两个文本框（name / value），`Tab` 依次经过；`ctrl+d` 删除当前行；焦点到 `+ add header` 按 `Enter` 加一行。
- value 支持 `$ENV` / `!cmd`，含 `key` / `token` / `secret` / `authorization` 的 name 按 secret 显示。

### 3.4 Compatibility 折叠区

pi 的 compat 按协议有几十个开关（`docs/models-configuration.md` "Compatibility"），全部铺开没人看得懂。展开后分两部分：

```
│ ▎ ▾ Compatibility    openai-completions                                          │
│       Thinking format          ‹ auto ›            auto-detected from URL         │
│       Developer role           ‹ auto ›                                          │
│       Reasoning effort         ‹ auto ›                                          │
│       Max tokens field         ‹ auto ›                                          │
│       Usage in streaming       ‹ auto ›                                          │
│       More…  12 other fields   ‹ JSON ›                         enter to edit    │
```

- 常用的 5~6 个做成选项（`auto` = 不写这个 key，交给 pi 自动检测 / 默认值；`yes` / `no` 或具体枚举值）。常用项按协议给不同的清单【待定：清单由你定，初稿见下】。
- 其余的放进 `More…`，`Enter` 打开一个 JSON 文本框（多行），保存时校验键名是否属于当前协议的 compat。

初稿清单：

| 协议 | 常用项 |
|---|---|
| openai-completions | thinkingFormat、supportsDeveloperRole、supportsReasoningEffort、maxTokensField、supportsUsageInStreaming、requiresReasoningContentOnAssistantMessages |
| openai-responses | supportsDeveloperRole、supportsMaxOutputTokens、promptCacheKeyMode |
| anthropic-messages | supportsCacheControlOnTools、supportsEagerToolInputStreaming、forceAdaptiveThinking、supportsTemperature |

### 3.5 内置 provider

`e` 打开同一个浮层，所有字段只读（`dim`），顶部一行说明：

```
╭─ Provider · moonshotai (built-in) ───────────────────────────────────────────────╮
│   Built-in providers are defined by pi. Adjust their models in the Models tab;   │
│   change the endpoint in models.json; set the key with /login.                   │
│                                                                                  │
│   Protocol       openai-completions                                              │
│   Base URL       https://api.moonshot.ai/v1                                      │
│   Auth           /login · api key ✓                                              │
│   Models         14 (2 adjusted)                                                 │
│                                                                                  │
│ esc close                                                                        │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

## 4. 新增 provider

### 4.1 第一步：选预设

Providers 页按 `a`，或 `/provider add`。浮层里直接打字就是搜索（这里没有字母快捷键）。

```
╭─ Add provider ───────────────────────────────────────────────────────────────────╮
│   search ▏                                                                       │
│                                                                                  │
│ ▎ Custom endpoint…                any OpenAI / Anthropic / Google compatible API │
│   ── pinned ──                                                                   │
│   SiliconFlow                     api.siliconflow.cn          openai-completions │
│   OpenRouter                      openrouter.ai               built-in · /login  │
│   DeepSeek                        api.deepseek.com            built-in · /login  │
│   Moonshot (Kimi)                 api.moonshot.cn             built-in · /login  │
│   Volcengine Ark                  ark.cn-beijing.volces.com   openai-completions │
│   ── all · models.dev 2026-11-01 ──                                              │
│   302.AI                          api.302.ai                  openai-completions │
│   Alibaba (DashScope)             dashscope.aliyuncs.com      openai-completions │
│   ↓ 84 more                                                                      │
│                                                                                  │
│ type to search · ↑↓ select · enter choose · esc cancel                           │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

- 第一项永远是 `Custom endpoint…`。
- 置顶名单【待定 Q6】。
- pi 已内置的厂商标 `built-in · /login`：选中后不新建 provider，浮层换成 §3.5 那种说明，并提示"按 Enter 运行 /login deepseek"【待定：能否从扩展里触发 /login】。
  也可以选 `Add as custom anyway`，用来接这个厂商的另一个账号 / 另一个区域，此时 ID 默认 `deepseek-2`。
- 数据来源：models.dev 快照里的厂商（有 `api` 地址的），加 pi 内置 provider 列表用来打 `built-in` 标。

### 4.2 第二步：填表

选中预设后，换成 §3.1 的 Provider 表单，标题 `Add provider · SiliconFlow`，Name / ID / Protocol / Base URL 已经由预设填好，**焦点直接落在 Auth 上**——预设厂商只需要粘一个 key。选 `Custom endpoint…` 时全空，焦点在 Name。

提示行变成 `… · ctrl+s next: fetch models · esc cancel`。

### 4.3 第三步：拉模型、勾选

`ctrl+s` 后：

1. 校验表单；
2. 表单底部显示 `● fetching models…`（不关表单，失败了可以直接改）；
3. 成功 → 表单关闭，换成 §5 的对比浮层（全部模型都在"新发现"组）；
4. 失败 → 表单里显示错误分类（DESIGN §3.6），提供 `ctrl+m enter model ids manually`：把 Discovery 切成 `manual`，表单下面出现一个多行输入框，每行一个 id。

### 4.4 第四步：测试、保存

对比浮层里 `Enter` 后：

1. 用勾选的第一个模型发 1 token 请求，对比浮层底部 `● testing claude-sonnet-4-5…`；
2. 通过 → 写盘、注册，浮层关闭，面板切到 Models 页、跳到新 provider 的章节；提示行闪一下 `added relay-cc · 5 models · s to use claude-sonnet-4-5`（按 `s` 调 `pi.setModel`）；
3. 失败 → 浮层底部显示错误，给两个选择：`enter save anyway` / `esc back to form`【待定 Q7】。

一个都没勾时 `Enter` 无效，提示 `select at least one model`。

## 5. 刷新对比浮层

Providers 页按 `r`、Models 页 `a` → `Discover from /models`、新增流程第三步，都打开这个浮层。

```
╭─ Models · relay-cc · GET /v1/models · 41 found ──────────────────────────────────╮
│   search ▏                                                    new 0/36 · keep 5  │
│                                                                                  │
│   New · 36                                                                       │
│ ▎ [ ] claude-haiku-4-5              200K   64K   ✻   text+img    pi              │
│   [ ] claude-sonnet-4-5-20250929    200K   64K   ✻   text+img    pi              │
│   [ ] glm-4.6                       200K  128K   ✻   text        models.dev      │
│   [ ] some-internal-model         ⚠ 128K   16K       text        no match        │
│   [ ] kimi-k2                       256K   16K       text        2 candidates    │
│   ↓ 31 more                                                                      │
│   Already added · 5                                                              │
│   [x] claude-opus-4-1               200K   32K   ✻   text+img    pi • edited     │
│   …                                                                              │
│   Gone upstream · 1                                                              │
│   [x] claude-3-7-sonnet             200K   64K   ✻   text+img    uncheck to drop │
│                                                                                  │
│ type to search · space toggle · ctrl+a all new · ctrl+n none · enter apply · esc │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

- 三组见 DESIGN §3.4：新发现默认不勾；已有默认勾，取消 = 删除；下架默认勾，取消 = 删除。
- 每行直接显示**解析好的参数和来源**（fanchaozz 的推断结果只放在不渲染的 hint 里，勾的时候看不到）。
- 来源列：`pi` / `models.dev` / `no match`（⚠）/ `2 candidates`（同级多个候选，没自动选，参数先按默认显示）。
- 隐藏的模型出现在"已有"组，保持勾选，行尾标 `hidden`；勾选不改变隐藏状态。
- `ctrl+a` 勾选当前搜索结果里的全部"新发现"；`ctrl+n` 取消当前搜索结果里的全部"新发现"。
- 标题右侧计数：`new 已勾/总数 · keep N`；有取消勾选的已有 / 下架模型时追加 `· drop N`（error 色），`Enter` 时这种情况再确认一次：提示行 `will remove 2 models · enter again to apply`。
- 不在这里编辑参数：勾完回到 Models 页，`f` 过滤 `⚠ no metadata` 集中处理。

## 6. Model 表单

### 6.1 单个模型

Models 页 `Enter`。表单同时就是详情（【待定 Q1】）：打开即可看到全部生效值和来源，`Tab` 到字段直接改。

```
╭─ Model · relay-cc / claude-opus-4-1 ─────────────────────────────────────────────╮
│                                                                                  │
│   ID               claude-opus-4-1                                 read-only     │
│   Name             Claude Opus 4.1                                 pi            │
│   Visible          ‹ yes ›                                                       │
│   Metadata         ‹ auto · pi anthropic/claude-opus-4-1 (exact) ›  enter: list  │
│                                                                                  │
│   Limits                                                                         │
│ ▎ Context          200000▏                       (200K)            pi            │
│   Max output       32000                         (32K)             • edited      │
│                                                                                  │
│   Capabilities                                                                   │
│   Input            [x] text   [x] image                            pi            │
│   Reasoning        ‹ yes ›                                         pi            │
│   Thinking levels  off · min ✗ · low · med · high · xhigh ✗ · max ✗  enter: edit │
│                                                                                  │
│   Cost  $ / 1M     input 15.00   output 75.00   cache read 1.50   write 18.75    │
│                                                                    pi            │
│                                                                                  │
│   ▸ Advanced       api · baseUrl · headers · compat · sampling · inputLimits     │
│                                                                                  │
│ tab field · ctrl+r reset field · ctrl+t test · ctrl+s save · esc cancel          │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

**来源列**（每个字段最右侧）：

| 显示 | 含义 | 颜色 |
|---|---|---|
| `default` | pi 默认值，没有任何来源 | warning |
| `pi` / `models.dev` | 来自元数据 | dim |
| `provider` / `global` | 来自 provider 级 / 全局 Model defaults | dim |
| `• edited` | 用户在这个模型上改过 | accent |
| `• models.json` | 被 `models.json` 的 `modelOverrides` 遮住，这里改不生效 | warning |

- `ctrl+r`：把焦点字段恢复成下一层的值（删掉 patch 里这个 key），来源列随之变化。在 `Metadata` 行上按 `ctrl+r` 是恢复 `auto`。
- 改了一个字段、但改成的值和下层的值一样时，自动去掉 `• edited`（不存冗余 patch）。
- 手动新增模型时（Models 页 `a` → `Enter id manually`），ID 可编辑，并且**边输入边匹配元数据**（停顿 300ms 后匹配），Metadata 行实时显示 `matched pi anthropic/claude-opus-4-1 (normalized)` 或 `no match`，下面的字段跟着刷新。

### 6.2 Metadata 候选列表

焦点在 Metadata 行按 `Enter`，就地展开候选（不是新浮层）：

```
│ ▎ Metadata         ▾                                                             │
│                    ( ) auto                                                      │
│                    (•) pi        anthropic/claude-opus-4-1      exact   200K/32K  │
│                    ( ) models.dev anthropic/claude-opus-4-1     exact   200K/32K  │
│                    ( ) models.dev openrouter/claude-opus-4.1    norm.   200K/32K  │
│                    ( ) none      use defaults only                               │
│                    search other models… ▏                                        │
```

- `↑↓` 选，`Enter` 确认并收起，`esc` 收起不改。
- 最后一行可以打字搜索全部元数据，用来手动指定一个完全不同名字的模型（比如中转站把 `claude-opus-4-1` 叫成 `opus`）。
- fuzzy 候选也列在这里，标 `fuzzy`，只有用户选中才生效。

### 6.3 Thinking levels 编辑

`Reasoning` 为 `no` 时这一行 `dim`、不可编辑。焦点在这一行按 `Enter` 就地展开：

```
│ ▎ Thinking levels  ▾                                         source: pi          │
│                    off        ‹ default ›                                        │
│                    minimal    ‹ unsupported ›                                    │
│                    low        ‹ default ›                                        │
│                    medium     ‹ default ›                                        │
│                    high       ‹ value ›  "high"▏                                 │
│                    xhigh      ‹ unsupported ›                                    │
│                    max        ‹ unsupported ›                                    │
```

每个档位三态，严格对应 pi 的 `thinkingLevelMap` 语义（`docs/models-configuration.md`）：

| 状态 | 写进配置 | 含义 |
|---|---|---|
| `default` | 不写这个 key | 用 provider 的默认值（pi 文档：未映射的档位到 high 为止用默认值，xhigh / max 不支持） |
| `unsupported` | `null` | 这个档位不可选，`/thinking` 和 pi-effort 都会跳过 |
| `value` | 字符串 | 发给上游的具体值，可以和档位名不同（比如 `xhigh` → `"high"`） |

收起时的摘要行：`off · min ✗ · low · med · high · xhigh ✗ · max ✗`，`✗` = unsupported，映射成别的值时显示 `xhigh→high`。

### 6.4 批量编辑

Models 页标记多个模型（同一章节内）后按 `Enter`：

```
╭─ Edit 3 models · relay-cc ───────────────────────────────────────────────────────╮
│   Only fields you change are written. ‹mixed› means the models differ.           │
│                                                                                  │
│   claude-haiku-4-5 · claude-sonnet-4-5 · claude-opus-4-1                         │
│                                                                                  │
│   Visible          ‹ yes ›                                                       │
│ ▎ Context          ‹mixed›▏                                                      │
│   Max output       ‹mixed›                                                       │
│   Input            [x] text   [x] image                                          │
│   Reasoning        ‹ yes ›                                                       │
│   Thinking levels  ‹mixed›                                       enter: edit     │
│   Cost  $ / 1M     input ‹mixed›  output ‹mixed›  cache ‹mixed›                  │
│                                                                                  │
│ tab field · ctrl+r reset field on all · ctrl+s save · esc cancel                 │
╰──────────────────────────────────────────────────────────────────────────────────╯
```

- 只写被改动的字段；没碰过的字段，每个模型保留各自的值。
- `ctrl+r` 在批量里是"把这个字段在所有选中模型上恢复成来源值"。
- 改动的字段名前加 `•`，保存前一眼能看出会写哪些字段。
- 没有 Metadata、ID、Name 字段（批量改这些没有意义）。
- 和 provider 表单里 `Model defaults` 的区别：Model defaults 作用于整个 provider，包括以后新加的模型，优先级低于单个模型的修改；批量编辑是一次性写进每个模型的 patch。

### 6.5 Advanced 折叠区

```
│ ▎ ▾ Advanced                                                                     │
│       API override        ‹ inherit ›            provider: anthropic-messages    │
│       Base URL override                          provider: https://relay…/v1     │
│       Headers             none                   enter to edit                   │
│       Compatibility       inherit · 0 set        enter to edit                   │
│       Sampling params     { }                    enter to edit (JSON)            │
│       Prompt cache        short —  long —        seconds                         │
│       Image limits        default                enter to edit                   │
```

- Headers、Compatibility 的子编辑和 provider 表单相同（§3.3、§3.4），右侧显示从 provider 继承来的值。
- Sampling params、`samplingParamsByThinkingLevel` 用 JSON 文本框；只在 `openai-*` 协议下可用（pi 文档：只对 OpenAI 兼容 API 生效），其它协议下 `dim`。

### 6.6 内置 provider 的模型

同一个表单，区别：

- 标题 `Model · moonshotai / kimi-k2 (built-in)`。
- 没有 ID 编辑、没有 Metadata 行（内置模型的元数据就是 pi 目录本身，来源列统一显示 `pi`）。
- Visible 行按【待定 Q2】的结论处理，默认不显示。
- 改动写成这个模型的 `modelOverrides`。

## 7. 状态与反馈

| 场景 | 显示在哪 | 样子 |
|---|---|---|
| 测试 / 拉取进行中 | 面板状态列；表单 / 浮层底部 | accent `●` + `testing…`，结束后变 `✓ 420ms` / `✗ 401 bad key` |
| 保存成功 | 面板提示行，3 秒后恢复 | `saved relay-cc · registered 5 models` |
| 注册失败 | 面板状态列 `!`；右框；doctor | 错误原文 |
| 被 `models.json` 遮住 | 模型行来源列、表单来源列 | warning 色 `• models.json` |
| models.dev 快照过期（> 7 天） | 预设浮层分组标题 | `── all · models.dev 2026-10-01 (stale, r to refresh) ──` |

不做 HUD 集成（Phase 3 再说），不发 `ctx.ui.notify`（避免打扰对话区），只在面板里显示。

## 8. 示意图之外待细化的点

1. 面板打开期间主 agent 可以继续跑（和 `/background` 一样）；切换模型后正在跑的请求不受影响，但如果正在用的模型被隐藏 / 参数被改，需要明确：改参数立即对下一次请求生效，隐藏 / 删除则拒绝（DESIGN §4）。
2. 鼠标：滚轮滚动列表和浮层；点击行 = 选中。要不要支持点击页签切换、点击字段聚焦，先不做。
3. 颜色全部走主题 token（`accent`、`dim`、`muted`、`error`、`warning`、`selectedBg`、`toolErrorBg`），不自己算颜色。

## 9. 实现与本稿的差异

1. **内置 provider 默认展示范围**（Phase 2 已实现）：Providers 页与 Models 页默认并列列出所有自建 provider 和**已鉴权（`/login` / 环境变量等）或已有 `modelOverrides` 的内置 provider**，按 `b` 切换展开/收起其余未鉴权的内置 provider。内置 provider 按 `r` 触发 `modelRegistry.refresh` 拉取远端目录；`x x` 为复位 `models.json` 覆写而非删除；单模型表单额外在 Cost 区以只读方式展示 `cost.tiers` 阶梯价。
2. **没有 provider 级 Model defaults**（随 Q4 一起去掉），批量编辑覆盖这个需求（自建与内置均支持）。
3. **选项一律 `←→` 循环**，没有做 §3.2 说的多于 5 项时的下拉；Protocol、Metadata 都是循环选择。
4. **Headers / Compat / Sampling / Sampling/level / Prompt cache / Input limits** 在模型表单里是一行 JSON，不是 §3.3 的多行键值编辑器。
5. **Metadata 候选不就地展开**（§6.2）：候选做成循环选项，"搜索其它模型"换成单独的 `Lookup as` 字段——填一个别名 id，按它去匹配元数据。
6. **批量编辑没有思考档位**（§6.4 的 Thinking levels 行）。
7. **新增流程先保存后测试**（Q7）：勾选完模型即保存、注册，然后后台测第一个模型，结果显示在状态列，不再弹"仍然保存 / 返回修改"。
8. **元数据来源排序**按"来源可信度优先于匹配精度"：预设厂商 > pi 目录（取未覆盖的干净目录）> models.dev 里该模型家族的原厂（claude→anthropic、glm→zai…）> pi 也内置的 models.dev 厂商 > 其它网关；同级里限制不一致就标 `candidates`，不自动选。id 归一化时 `.` 当 `-`（`claude-opus-4.1` = `claude-opus-4-1`）。
9. `/provider doctor`、`/provider export [path]`、`models.json` 遮挡提示已实现。
