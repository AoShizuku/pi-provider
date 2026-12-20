# pi-provider 设计方案（总览）

> 状态：**Phase 1 + Phase 2 已实现**（`src/`），界面细节和与初稿的差异记在 `docs/ui.md` §9。本文是总览。
> 代码事实基于 `pi` v1.5.2 ~ v1.10.0。
> 带 **【待定】** 的地方是早期拍板记录，集中列在 §6。

## 0. 目标与结论

### 0.1 目标

在 pi 里用一个面板完成 provider 和 model 的增删改查，不再手写 `models.json`：

| 场景 | 现在怎么做 | 问题 |
|---|---|---|
| 接一个中转站 / 本地 vLLM | 手写 `models.json` 的 provider 和 `models[]` | 每个模型的 contextWindow、maxTokens、reasoning、input、cost 都要自己去查、自己填 |
| 上游加了新模型 | 手动追加一条 | 不知道上游加了什么，`/models` 只能自己 curl |
| 某个模型参数不对（上下文窗口填大了、实际不支持图片） | 改 JSON | 不知道当前生效值是谁给的：内置目录、默认值，还是自己填的 |
| 内置 provider（deepseek、moonshotai 等）的模型参数要微调 | `models.json` 的 `modelOverrides` | 能用，但同样只能手写 |
| 看哪些 key 能用、哪个 provider 挂了 | 发一条消息试试 | 没有测试入口 |

用户评价过的参照物：minimax-code 的 provider **新增**很顺手，但 **模型参数填写和模型管理**有问题。本插件要把前者照搬过来，把后者补齐。

### 0.2 核心结论

1. **自建 provider 走 `pi.registerProvider`；内置 provider 的模型覆写写 `models.json` 的 `modelOverrides`（唯一例外）。**
   - 自建 provider 的配置存在插件自己的 `config.json`，启动时只读本地文件注册，不发网络请求；改完当场重新注册，不需要 `/reload` 或重开 `/model`。
   - 内置 provider 的模型覆写直接以 `models.json` 的 `providers.<id>.modelOverrides.<modelId>` 为**单一事实来源**（不存进 `config.json`，避免两份副本不一致），经 `jsonc-parser` 做格式保留的手术刀式编辑，只触碰目标键；写盘后调用 `modelRegistry.refresh({ allowNetwork: false, providers: [id] })`，若当前会话正在使用被修改的模型则同时调用 `pi.setModel()` 同步活动模型，改完同样当场生效。
   - `models.json` 的其余部分（`$schema`、其它 provider、手写的 `baseUrl` / `headers` / `models` 等）一律只读；若 `models.json` 对自建 provider 写了 `modelOverrides`，面板里会以黄色 `• models.json` 提示遮挡。→ §3.1
2. **存"意图 + 稀疏覆盖"，不存展开后的参数。** 每个模型只存：是否可见、元数据来源的固定选择、用户改过的字段。生效值每次按 `默认 < 元数据 < provider 级批量默认 < 用户覆盖` 现算，并且**每个字段都知道自己来自哪一层**——界面上逐字段标出来源，这是解决"参数填写"问题的核心。→ §3.2
3. **元数据两个来源：pi 内置目录（离线）+ models.dev（缓存快照）。** 匹配先归一化（小写、去 `vendor/` 前缀、去 `:free` / `-latest` / 日期后缀）；精确或归一化命中才自动采用，**模糊匹配只当建议、不自动生效**。从 pi 目录只继承能力字段，不继承 `compat`。→ §3.3
4. **刷新是对比，不是覆盖。** 拉 `/models` 后分成"新发现 / 已有 / 上游已下架"三组给用户勾：新发现默认不勾，下架的默认保留，被隐藏的模型保持隐藏。→ §3.4
5. **两类 provider 在同一面板并列管理，内置 provider 仅阉割 provider 级和增删隐藏能力。** 扩展的 `ProviderConfigInput` 没有 `modelOverrides`（传 `models` 是整表替换，会与目录刷新和非 chat 模型冲突），native `Provider` 重载又有启动时机与 `models.json` 二次叠加问题，因此内置模型参数微调落盘到 `models.json` 的 `modelOverrides`。面板里默认并列展示自建 provider 与**已鉴权（或已有覆写）的内置 provider**，`b` 键展开全部内置 provider；单模型编辑、批量编辑、测试、目录刷新、复位覆写都与自建保持同一套交互。→ §3.5
6. **界面沿用 bg-shell / subagent 的设计语言：列表在底部，详情和表单是浮层。** 底部面板用 `Tab` 在 Providers / Models 两页之间切换；Providers 页左列表、右侧方框预览该 provider 的模型；`Enter` 跳到 Models 页里这个 provider 的章节；新增、编辑都弹浮层表单，`Tab` 切字段。→ `docs/ui.md`
7. **新增流程照搬 minimax-code：选预设 → 只填 key → 拉模型 → 勾选 → 测试 → 保存。** 预设来自 models.dev 加内置的 pi provider 列表；`/models` 拉不到就允许手填 id。→ `docs/ui.md` §4
8. **写盘要稳**：原子写（tmp + rename）、写前重读、一个 provider 注册失败只影响它自己、key 支持字面量 / `$ENV` / `!cmd` 且三种形式在拉模型和测试时都先解析。三个参考实现各自在这些地方栽过跟头（§2.2）。

### 0.3 明确不做（Phase 1）

| 不做 | 理由 |
|---|---|
| 余额查询 | pi-provider-hub 有 5 个适配器可借鉴，但和"把模型配对"无关，Phase 3 再说 |
| 多 key 轮换 / 负载均衡 | 需要接管请求链路，超出"配置管理"的边界 |
| OAuth 登录 | pi 的 `/login` 已经覆盖 |
| 管理图片模型、分类模型 | pi 支持 `type: "image" / "classifier"`，但需要实现函数，不是纯配置 |
| 编辑 `models.json` 的 provider / `models` 定义 | 本插件只写内置 provider 的 `modelOverrides`；`models.json` 其余部分只读，不管理手写自定义 provider |

## 1. 问题

### 1.1 pi 现状（代码事实）

- 自定义 provider 两条路：手写 `~/.pi/agent/models.json`，或扩展调 `pi.registerProvider()`（`docs/custom-provider.md`）。
- `models.json` 打开 `/model` 时重读（`docs/models.md` "Configure a compatible endpoint"）；`registerProvider` 在扩展加载之后调用时**立即生效**。
- 组合顺序：内置目录 → `models.json` 的 provider / `models` → 扩展注册 → `models.json` 的 `modelOverrides`（`provider-composer.ts:543`、`:558`）。apiKey 是扩展优先（`:397`），headers 合并时扩展的同名值优先（`:405`）。
- 模型字段很多（`docs/models-configuration.md`）：`contextWindow` 默认 128000、`maxTokens` 默认 16384、`reasoning` 默认 false、`input` 默认 `["text"]`、`thinkingLevelMap` 里**缺 key 表示用 provider 默认值，`null` 表示不支持**；compat 按 `api` 分成几十个开关。
- 扩展能拿到 `ctx.modelRegistry`：`getAll()` 返回全部内置模型（带完整元数据），`find()`、`refresh()`、`getProviderAuthStatus()` 都可用（`model-registry.ts`）。
- 内置 provider 覆盖了很多国内厂商：deepseek、moonshotai(-cn)、kimi-coding、minimax(-cn)、zai、zai-coding-cn、qwen-token-plan 系列、xiaomi 系列（`pi/packages/ai/catalog/providers/`）。

### 1.2 手写 `models.json` 的真实痛点

1. 参数要查：每个模型 6~10 个字段，查文档、查 models.dev、再抄进 JSON。
2. 不知道生效值从哪来：一个模型的 `contextWindow` 可能来自内置目录、`modelOverrides`、或者默认 128000，配置文件上看不出来。
3. 上游模型变化无感知。
4. 改错了没有校验，直到请求失败才知道。

## 2. 调研

四份实现的详细调研结论见 `docs/research.md`，这里只放对比和取舍。

### 2.1 对比

| | 新增体验 | 注入方式 | 模型参数来源 | 逐模型编辑 |
|---|---|---|---|---|
| **minimax-code** | 最好：models.dev 预设 + 只填 key + 先测再存 + 离线快照 | 自己的 yaml | 预设有全参数；`/models` 拉的只有 id，全走默认 200k/16k | 无（runtime 有接口，TUI 没接） |
| **pi-provider-hub** | 中：select/input 串联；`/models` 失败就加不了 | `models.json` + `auth.json` + `registerProvider` | pi 目录，id 和 api 都精确相等才继承 | 基本无，只能改 reasoning |
| **fanchaozz/provider-manager** | 中：overlay + checklist，交互最成熟 | 整文件读改写 `models.json` | 正则推断，但被默认模板盖掉，实际不生效 | 有，7 个字段 |
| **pi-custom-provider** | 中：常驻 overlay，表单 + 模型管理 | 自己的三层文件 + `registerProvider` | **候选来源**：pi 目录、models.dev 并列，可钉选 | Ctrl+E，6 个字段，不显示当前生效值 |

### 2.2 借鉴与避坑

**借鉴**

- minimax-code：预设目录来自 models.dev，带本地快照、ETag 刷新；已知厂商只填 key；保存前用真实请求测试；`/v1/models` → `/models` 多候选回退。
- pi-custom-provider：用自己的目录 + `registerProvider`，启动不联网；"参数来源"概念（同一模型多个候选并列、标明匹配类型）；发现失败保留旧缓存；doctor 自检。
- pi-provider-hub：发送 key 前确认 origin、拒绝跟随重定向、响应体大小上限；从 pi 目录继承能力字段；正在使用的 provider / model 不能删。
- fanchaozz：checklist 的搜索 + 滚动；粘贴处理（bracketed paste、Latin-1 预检）；secret 字段防止掩码回写覆盖真 key。

**避坑**（都是调研时在源码里看到的）

| 坑 | 出处 | 我们的做法 |
|---|---|---|
| 编辑 provider 表单后，模型的排除列表、参数来源选择被清空 | pi-custom-provider | 模型状态和 provider 表单分开存（§3.2） |
| 刷新把用户删掉的模型加回来 | minimax-code | 刷新做三组对比，隐藏状态持久（§3.4） |
| `/models` 拉到的模型全用默认参数，且不提示 | minimax-code、fanchaozz | 回查元数据；查不到的标 ⚠ 并可过滤出来 |
| 模糊匹配把 `gpt-4o-mini` 的参数套到 `gpt-4o` 上 | pi-custom-provider | 模糊匹配只做建议 |
| 不支持思考的模型被默认打开思考 | minimax-code | 默认 `reasoning: false`，只有元数据明确说支持才开 |
| `thinkingLevelMap` 把"用默认"和"不支持"混成一种 | fanchaozz | 三态编辑（`docs/ui.md` §6.3） |
| 从 pi 目录继承 `compat` 导致代理不兼容 | pi-provider-hub（批量替换 compat 还会抹掉继承值） | 只继承能力字段 |
| 搜索框里打不出 `q`（被当成取消） | fanchaozz | 搜索态下所有可打印字符都进搜索（`docs/ui.md` §2.3） |
| `$ENV` / `!cmd` 形式的 key 被原样当 Bearer 发出 | fanchaozz | 拉模型、测试都走同一个 key 解析 |
| 整文件读改写 `models.json`：丢注释、覆盖用户并发修改 | fanchaozz、pi-provider-hub | 自建不写 `models.json`；内置 `modelOverrides` 用 `jsonc-parser` 做格式保留的局部编辑，且写前校验与内存乐观锁 |
| 一个 provider 配置坏了，整个扩展加载失败 | pi-provider-hub | 逐个注册，失败的标红，其它照常 |
| 导出时 headers 里的密钥没打码 | pi-custom-provider | 导出对 apiKey 和所有 header 值打码 |

## 3. 方案

### 3.1 注入与生效

```
~/.pi/agent/pi-provider/
  config.json        用户意图：provider 定义、模型状态、稀疏覆盖（§3.2）
  cache.json         派生数据：每个 provider 最近一次 /models 结果、元数据匹配结果、测试结果
  models-dev.json    models.dev 快照（ETag + 拉取时间）
```

- **启动**：读 `config.json` + `cache.json` + `models-dev.json`，现算生效配置，逐个 `pi.registerProvider(id, config)`。不发网络请求。某个 provider 算不出来或注册抛错，只把它标为 error（面板里红色），不影响其它 provider，也不让扩展加载失败。
- **改动**：面板里每次保存都重新算受影响的 provider 并 `unregisterProvider` + `registerProvider`，再 `ctx.modelRegistry.refresh({ allowNetwork: false, providers: [id] })`。
- **自建 provider**：注册完整的 `ProviderConfig`（`baseUrl`、`api`、`apiKey`、`headers`、`authHeader`、`models[]`）。扩展的 `ProviderConfig` 没有 provider 级 `compat`，provider 级 compat 在生成时并进每个模型的 `compat`（模型自己的值优先）。
- **内置 provider**：直接写 `<agentDir>/models.json` 的 `providers.<id>.modelOverrides.<modelId>`（不存进 `config.json`）。
  - **写盘边界**：只触碰内置 provider 的 `modelOverrides.<modelId>.<field>`；使用 `jsonc-parser` 保留 `//` 注释、尾逗号、缩进、行尾（LF/CRLF）与 UTF-8 BOM；删除字段后清理空的 `modelOverrides` 与空的 provider 段（按 pi 的 `applyModelsJson` 规则校验，避免留下无指令键的无效 provider 段）；若现有 `models.json` 解析失败或含 pi 不认的语法，拒绝写入；写前在内存验证 pi 可解析且符合 `ModelOverrideSchema`，再原子写盘（tmp + rename）。
  - **并发冲突**：表单打开时在内存捕获目标模型的 `modelOverrides` 快照，保存前重读磁盘比对——改了别处自动无感合并，同一模型在编辑期间被外部改过则拒绝覆盖并提示重开。
  - **原值来源**：直接从 `@earendil-works/pi-ai/providers/all` 读取未覆盖的静态目录，并按 pi 的新鲜度规则只读叠加 `<agentDir>/models-store.json`，不靠 `cache.json` 缓存原值。
  - **立即生效**：写盘 → `modelRegistry.refresh({ allowNetwork: false, providers: [id] })` → 若当前会话正在用被修改的模型，再调用 `pi.setModel()` 更新活动模型引用（`refresh()` 本身不更新 `agent.state.model`）。
- **和 `models.json` 的关系**：内置 provider 的 `modelOverrides` 可读写，其余部分一律只读。如果 `models.json` 里也给自建 provider 写了 `modelOverrides`，面板里在对应字段旁标黄色 `• models.json`，提示这个值被 `models.json` 遮挡。

### 3.2 数据模型

```ts
interface Config {
  version: 1;
  providers: ProviderEntry[];   // 仅自建 provider；内置 provider 的覆写直接存在 models.json
}
```

内置 provider 不进 `config.json`，运行时由控制器按 `getBuiltinProviders()`（加 `radius`）从 `modelRegistry` 组装视图，并与自建 provider 并列暴露给面板。内置模型只有两层来源：`pi` 目录 < `models.json`（面板中显示 `• edited`）。

**生效值计算**（逐字段，每个字段同时记下来源层）：

```
pi 默认值                     source = "default"
  < 元数据（钉选 or auto 匹配）  source = "pi" | "models.dev"
  < config.modelDefaults        source = "global"
  < provider.modelDefaults      source = "provider"
  < ModelState.patch            source = "user"
  （< models.json modelOverrides，只读提示，source = "models.json"）
```

对象字段（`cost`、`compat`、`inputLimits`）逐字段合并，数组（`input`）整体替换，和 pi 的 `modelOverrides` 语义一致（`docs/models-configuration.md` "Model overrides"）。

为什么不像 minimax-code / fanchaozz 那样存展开后的完整参数：存展开值以后，"这个 128000 是我填的还是默认的"就丢了，元数据更新也没法传播。只存 patch，"恢复成来源值"就是删掉 patch 里的一个 key。

### 3.3 元数据解析

两个来源：

| 来源 | 怎么拿 | 提供什么 | 不取什么 |
|---|---|---|---|
| pi 内置目录 | `ctx.modelRegistry.getAll()`，排除本插件注册的 provider | reasoning、thinkingLevelMap、input、contextWindow、maxTokens、cost | compat、headers、baseUrl：属于原 provider 的传输细节，不适用于中转站 |
| models.dev | `https://models.dev/api.json`，存快照 + ETag，后台每 24h 最多刷一次；安装包不带快照，首次没网就只用 pi 目录 | limit.context / output、reasoning、modalities.input、cost | — |

**匹配**：

1. 归一化：转小写；去 `models/` 前缀；取最后一个 `/` 之后的部分；去 `:free` `:beta` 这类冒号后缀；去 `-latest`；去 `-YYYYMMDD` / `-YYYY-MM-DD` 日期后缀。
2. 命中等级：`exact`（原 id 相同）> `normalized`（归一化后相同）> `fuzzy`（一方是另一方的前缀，且长度差 ≤ 8）。
3. **只有 exact / normalized 自动采用。** 多个候选同级时：优先 provider 预设对应的 models.dev 厂商（选 DeepSeek 预设就先看 models.dev 的 `deepseek`），其次 pi 目录，其次 models.dev 其它厂商；仍然并列就标"多个候选"，不自动选，让用户钉。
4. `fuzzy` 只出现在模型表单的"Metadata"候选列表里，标 `fuzzy`，用户主动选才用。
5. 一个都没有：全部字段走默认，模型行标 ⚠。

### 3.4 发现与刷新

- 请求 `GET {baseUrl}{path}`，path 缺省时依次试 `/models`、`/v1/models`（baseUrl 不以 `/v1` 结尾时）；带解析后的 key 和 headers；`anthropic-messages` 用 `x-api-key` 并按 `has_more / after_id` 翻页。
- 响应兼容 `{data:[...]}`、`{models:[...]}`、纯数组；id 取 `id` / `model` / `name`。
- 限制：超时 15s、响应 5 MiB、最多 10000 个模型；不跟随跨 origin 的重定向。
- 结果和已有模型对比，分三组交给用户（`docs/ui.md` §5）：
  - **新发现**：默认不勾。
  - **已有**：默认勾，取消勾选 = 删除。
  - **上游已下架**（`origin: "discovered"` 且这次没返回）：默认勾（保留），取消勾选 = 删除。
- 拉取失败：保留上一次的缓存，provider 状态显示错误；允许手填 id 继续。

### 3.5 两类 provider 的能力差异

| 操作 | 自建 provider | 内置 provider |
|---|---|---|
| 新增 / 删除 provider | ✓ | ✗（只能"清除所有调整"） |
| 改名称、协议、baseUrl、headers、compat | ✓ | ✗（改 baseUrl 走 `models.json`，本插件不碰） |
| key | 字面量 / `$ENV` / `!cmd`，存在 `config.json` | 显示 `/login` 状态，引导去 `/login` 【待定 Q3】 |
| 刷新模型列表 | ✓（`GET /models` 对比） | ✓（`modelRegistry.refresh` 拉取 pi.dev 目录） |
| 增删模型 | ✓ | ✗ |
| 改模型参数（单模型 / 批量） | ✓ | ✓（`models.json` `modelOverrides`） |
| 隐藏模型 | ✓（不注册） | ✗（用 `/scoped-models`） |
| 测试 | ✓ | ✓ |

### 3.6 测试

- **Provider 测试**（`t`）：解析 key → `GET /models`（只看能否鉴权）→ 对第一个可见模型发一次 `maxTokens: 1` 的 completion（走 `ctx.modelRegistry` 的正式链路，测的就是生效配置，避免 pi-custom-provider "测的是缓存候选、忽略覆盖"的问题）。
- **模型测试**（Models 页 `t`）：只发那一次 completion。
- 结果（ok / HTTP 状态 / 错误分类 / 耗时）写进 `cache.json`，面板上显示为状态列。
- 错误分类提示沿用 pi-custom-provider 的做法：401 → key；404 → 可能少了 `/v1`；429 → 限流；返回 HTML → baseUrl 指到网页了；DNS / TLS。
- 会花钱吗：一次 1 token 的请求。不额外弹确认，在提示行里写明 `t test (1 token)`。

### 3.7 key 的存储

- 三种形式和 pi 的语法一致：字面量、`$NAME`、`!command`。注册时原样交给 pi，由 pi 在请求时解析；本插件自己发请求（拉模型、测试前置检查）时用同一套规则解析。
- 字面量存在 `config.json`，文件权限 0600（Windows 上不做 ACL，和 pi 的 `auth.json` 一样）。【待定 Q3：要不要改存 pi 的 `auth.json`】
- 表单里 secret 字段：显示 `sk-…a1b2`；进入编辑时清空重输，不把掩码当值保存。

### 3.8 命令

| 用法 | 作用 |
|---|---|
| `/provider` | 打开底部面板（Providers 页） |
| `/provider models` | 打开底部面板，直接到 Models 页 |
| `/provider add` | 直接打开"新增 provider"的预设选择浮层 |
| `/provider refresh [id\|all]` | 刷新模型列表，打开对比浮层 |
| `/provider test [id\|all]` | 测试，结果用 notify 输出 |
| `/provider doctor` | 自检：文件能否解析、注册失败的 provider、元数据缺失的模型、被 `models.json` 遮住的字段、models.dev 快照过期 |
| `/provider export [path]` | 导出生效配置为 `models.json` 形状，密钥打码；用于迁移或贴给别人看 |

非 TUI 模式（RPC）：`/provider` 输出纯文本列表，`add` / `refresh` 提示需要 TUI。

## 4. 失败模式与边界

| 情况 | 行为 |
|---|---|
| `config.json` 解析失败 | 不注册任何 provider，面板顶部红字显示错误和文件路径，不覆盖文件 |
| 单个 provider 注册失败 | 只有它标 error，其它照常 |
| provider id 和内置 provider 重名 | 新增时禁止；内置 provider 只能以 `kind: "builtin"` 出现 |
| 删除当前会话正在用的 provider / 模型 | 拒绝，提示先 `/model` 切走 |
| 改 provider id | 【待定 Q5】 |
| 两个 pi 进程同时改 | 写前重读 `config.json`，按 provider 粒度合并；同一 provider 冲突时后写的赢，并提示 |
| models.dev 不可达 | 用快照；没有快照就只用 pi 目录，doctor 里提示 |
| `/models` 返回几千个模型（OpenRouter） | 对比浮层分页 + 搜索；新发现默认不勾，不会一下子塞满 `/model` |

## 5. 分阶段

| 阶段 | 内容 |
|---|---|
| Phase 1 | 数据模型、生效值计算、注册；底部面板两页；provider / model / 批量表单；新增流程（含预设）；刷新对比；测试；元数据解析（已完成） |
| Phase 2 | 内置 provider 并列管理与 `models.json` 格式保留 `modelOverrides`（单模型 + 批量 + 目录刷新 + 活动模型同步 + `cost.tiers` 展示 + 扩展高级字段）；`models.json` 遮挡提示；`/provider doctor`；`/provider export`（已完成） |
| Phase 3 | 余额查询（借鉴 pi-provider-hub）；HUD 联动（provider 测试失败时在 HUD 提示） |

## 6. 待定问题（请 review 时拍板）

> **已拍板（2026-11-13）**：
> Q1 直接打开可编辑表单 · Q2 内置模型不支持隐藏 · Q3 字面量 key 存 `config.json` · Q4 不要全局 `modelDefaults`（Phase 1 同时去掉 provider 级 Model defaults，批量编辑覆盖这个需求）·
> Q5 provider id 新建后不可改 · Q6 预设不置顶任何厂商，按名字排序 · Q7 测试不强制：保存后在后台测试，结果显示在状态列。
> 下面保留原始问题和当时的倾向，供回查。

1. **Q1 Models 页里 `Enter` 是"打开表单"还是"打开只读详情"？** 我倾向表单本身就是详情（打开即可看全部字段和来源，`Tab` 到字段直接改），少一层。见 `docs/ui.md` §6.1。
2. **Q2 内置 provider 的模型能不能"隐藏"？** `modelOverrides` 没有隐藏字段；要隐藏只能用 `models` 替换整个目录，那就和内置目录脱钩了。可选：(a) 不支持隐藏；(b) 隐藏 = 用 pi 的 `/scoped-models`（只影响切换循环，不影响 `/model` 列表）；(c) 注册替换目录。我倾向 (a)，Phase 2 再看 pi 有没有别的口子。
3. **Q3 字面量 key 存哪？** `config.json`（自包含、好导出）还是 pi 的 `auth.json`（和 `/login` 统一，pi-provider-hub 的做法）。我倾向 `config.json`，因为 `auth.json` 的格式属于 pi 内部，本插件不该写。
4. **Q4 要不要全局 `modelDefaults`？** pi 的默认是 128k / 16k；如果你接的模型大多是 200k+，可以在全局改一次。代价是多一层来源。
5. **Q5 允许改 provider id 吗？** id 出现在 `provider/model` 引用里（settings 里的默认模型、`/scoped-models`、会话记录）。我倾向新建时可填，之后只读，改名只改显示名（minimax-code 也是这么做的）。
6. **Q6 预设列表放哪些？** 来自 models.dev 的全部厂商（上百个）+ 置顶一批常用的。置顶名单需要你给。
7. **Q7 新增时"先测试再保存"是否强制？** minimax-code 是测试不过就不存。中转站偶尔 `/models` 能通但 completion 要特定模型才通，我倾向测试失败时让用户选"仍然保存 / 返回修改"。

## 设置面板接入

provider 表是数据，不搬进 `/shizuku` 设置面板：那里只放一个跳到 `/provider` 的入口和一行只读摘要（启用数 / 总数、可见模型数，config 不可用时显示原因）。
