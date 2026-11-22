# 调研：四个 provider 管理实现

> 调研对象：`refs/pi-provider-hub`（v0.1.0）、`refs/fanchaozz-provider-manager`（v1.1.0）、`refs/pi-custom-provider`（npm 0.1.0 镜像）、`minimax-code/`。
> 对比和取舍的结论在 `../DESIGN.md` §2，本文保留各家的细节，方便以后回查。文件路径相对于各自的仓库根。

## 1. minimax-code

用户评价：provider **新增**很方便；**模型参数填写、模型管理**有问题。

### 1.1 新增流程

- 入口：`/model` 选择器底部的 `+ Add 3rd-party provider…`；`/provider` 管理面板；CLI `mcode provider add --name --base-url --api-format --model… --api-key-env --context-limit --output-limit --support-image --use`。
- TUI 向导是一个状态机（`packages/tui/src/tui/features/provider/onboarding.ts`），分两条路：
  - **已知厂商**：可搜索列表 → 如果本地已有同 baseUrl + 协议的连接，问"复用"还是"再加一个账号并起别名" → 模型列表页，顶部 Base URL（Ctrl+E 可改），Tab 到 API Key → 第一次 Enter 展示模型的 context / output / 模态 / 能力，第二次 Enter 测试、保存并切到这个模型。**整个过程只填一个 key。**
  - **Custom**：名称 → Base URL → 协议（openai-completions / openai-responses / anthropic-messages / google）→ key → "从 /models 导入"或"手填一个 id" → 选一个模型测试并保存。

### 1.2 为什么新增方便

- **预设目录来自 models.dev**：把 models.dev 的 `npm` 字段映射成协议和 baseUrl；每个模型自带 limit、modalities、reasoning、effortOptions；只保留支持 tool_call 的模型（`packages/local-runtime-v2/src/service/model-system/catalog/provider-presets/`）。
- **离线可用**：安装包带一份 gz 快照，本地缓存 + 后台 ETag 刷新；按区域置顶常用厂商。
- **先测试后保存**：用选中的模型发一次真实请求，失败什么都不写；成功后立即设为默认模型；有 revision 指纹防并发覆盖。
- **发现回退**：`/v1/models` 404/405 时依次试 `/models` 和 origin 级 `/models`。

### 1.3 存储

`~/.minimax/config.yaml` 的 `custom_provider.<key>`；key 由名称生成，之后不可改，改名只改 `name`。模型引用 `custom_provider:<key>/<modelId>`。key 明文，Unix 下 0600。

- provider 级：`name, api, kind, enabled, options{apiKey, baseURL, authMode, headers, timeout}, models, model_order, whitelist/blacklist`
- model 级：`name, enabled, configuration_source(manual|discovered), attachment, reasoning, temperature, tool_call, limit{context, output}, modalities{input, output}, thinking{effortOptions}, thinking_config{mode, default_value}, capabilities{support_image, max_images_per_request…}, cost, headers, compat, variants`

### 1.4 模型管理的问题（有代码证据）

1. `/models` 导入和刷新只写 id、name、`configurationSource: 'discovered'`，参数全落到默认 200k / 16k；baseUrl 命中预设也不回查 models.dev。文档自己承认 "Model discovery does not infer your local server's context size"。
2. runtime 已实现 `updateUserModelParameters`（只支持 context / output），但 TUI 的 runtime port 没暴露这个方法，界面调不到。
3. CLI 的 `--context-limit` 等对所有 `--model` 统一生效，只在新增时；没有 `provider edit`。图片支持、compat、headers 要手改 YAML 并重启。
4. 默认值不一致：手填的模型带 `toolCall: true`，导入的什么都不带；产品策略给所有缺 reasoning 信息的新模型写 `thinking_config: switchable, default_value: true`，不支持思考的模型可能默认开着思考。
5. 选预设会保存该厂商全部模型，导入是"保存全部"；删除模型只能从逗号字符串里删 id，下次刷新又加回来；TUI 没有模型启用开关。
6. 预设模型详情只读，models.dev 数据错了没法覆盖；`/provider` 里模型只显示成逗号拼接的名字，看不到 limit。

### 1.5 选择器

`/model` 全屏面板，按 provider 分组、组名带数量、顶部收藏组、实时搜索；每行 `provider/model · N efforts · 200K ctx`；←/→ 调 effort，Tab 切 context 档位。`/provider` 是带边框的列表：Space 使用、`r` 刷新、`e` 编辑、`t` 测试、`d` 删除（`y` 确认）。

## 2. pi-provider-hub

### 2.1 交互

只有 `/provider`，子命令 `add | list | refresh [p|all] | balance [p|all] | money | edit [p] | remove [p]`，无参数时打开菜单；只在 TUI 下可用。没有表单，靠 `ctx.ui.select / input / confirm` 串联；自定义组件只有 secret 输入、基于 `SettingsList` 的模型多选、可取消的 loading（`src/ui.ts`）。

新增：Provider ID（同时是显示名）→ 协议（三选一）→ Base URL（http 要确认）→ key → 确认 key 发往的 origin 并发现模型 → Save all / Select → 匹配不到目录的模型再问 reasoning → 摘要确认。

### 2.2 数据与注入

- `models.json`（不含 key）+ `auth.json`（`{type:"api_key", key}`）+ `pi-provider-hub.json`（登记哪些 provider 归本插件管、余额适配器）。三把目录锁 + 原子 rename + 失败回滚。
- 写完文件再 `unregisterProvider` / `registerProvider` + `modelRegistry.refresh`，当场生效；启动时把登记的 provider 再注册一遍（和 pi 读 `models.json` 重复，无害）。
- model 只写 `id, name(=id), reasoning, input, contextWindow, maxTokens, cost, compat, thinkingLevelMap`；默认 128k / 16k / 仅文本 / cost 0。

### 2.3 发现与元数据

- `GET {baseUrl}/models`，只认 `{data:[{id}]}`；Anthropic 翻页；2 MiB / 10000 个 / 15s；只填 origin 时再试 `/v1`。
- 对生成端点 POST `{}` 做协议校验：401/403/404/405、HTML、5xx 判失败，400 视为路由存在。
- 不接 models.dev；从 `modelRegistry.getAll()` 继承，要求 **id 和 api 都精确相等**，排除自己管理的 provider，多个匹配不一致就标 ambiguous。继承 reasoning、thinkingLevelMap、input、contextWindow、maxTokens、compat；不继承 cost、headers。
- refresh 只追加不删除。

### 2.4 问题

- `/models` 失败就加不了 provider，不能手填 id。
- 参数基本不能编辑；手改 `models.json` 后下次 edit 保存会被整个覆盖。
- 网关常见的 `vendor/model` 前缀、别名、跨协议转发都匹配不上。
- "Compatibility options" 把每个模型的 compat 整体替换成 provider 的 compat，抹掉继承来的 `thinkingFormat`。
- 某个登记的 id 在 `models.json` 里缺失或格式不对，整个扩展加载失败。
- 写回 `models.json` 丢注释；compat 只开放 2 个字段。

### 2.5 可借鉴

写盘严谨；安全细节（确认 origin、拒绝重定向、屏蔽元数据地址、响应大小上限）；当场生效；从 pi 目录继承能力；不能删除正在用的 provider / model；余额查询有 5 个适配器（sub2api、new-api、deepseek、minimax、zhipu），按 host 猜再依次探测。

## 3. fanchaozz/provider-manager

### 3.1 交互

`/providers`，子命令 `ls [filter] | add | remove <id> | sync [pid] | test <pid>/<mid> | test-all [pid] | reset | help`。无参数打开 overlay 仪表盘：左栏 Providers、右栏 Models、下方 Detail；`n` 新建、`Enter` 编辑、`d` 删除、`y` sync、`t/T` 测试。打开子表单时先关仪表盘，结束后重开。

新增两步：`n` 填表（id / name / baseUrl / apiKey / api / authHeader / proxy，`s` 保存）→ `y` 拉取并在 checklist 里勾选。手动加模型时先问 "Use default config?"。

### 3.2 存储与生效

直接整文件读改写 `~/.pi/agent/models.json`，每次写前留一份 `.bak`；另有 `provider-manager.json` 存默认模型模板。不调 `registerProvider`，也不调 `refresh()`，要等下次打开 `/model` 才生效。edit / delete / sync 在打开表单前读文件、结束后写回，期间的手工修改被覆盖；用 `JSON.parse` 读，带注释的 `models.json` 直接解析失败；删除 provider 时丢掉 `$schema`。`proxy` 字段 pi 不认，只对 sync 的 fetch 生效。

### 3.3 发现与表单

- OpenAI 兼容和 Google 两种拉取；用正则去掉 embed / tts 等模型、推断 reasoning 和 vision——但默认模板是 `reasoning=true`、`input=[text,image]`，合并写成 `cfg || heuristic`，推断实际不生效，所有模型都被标成 reasoning + vision。已有模型永远不更新。
- checklist：已有默认勾、取消即删除，新的默认不勾；搜索框常驻；推断出的参数放在 `hint` 里但组件只渲染 `label`，勾的时候看不到。
- FormEditor：`text / secret / number / json / select / multiselect / levelmap / readonly`；view / edit 两态，Enter 进编辑，`s` 保存。只能逐个模型编辑，不能批量；`store.validate*` 写了没调用。
- levelmap：7 个档位的勾选框，勾上写同名值、不勾写 `null`，提交时补齐全部 7 个 key——不能映射成别的值，抹掉了"缺 key = 默认"与"null = 不支持"的区别；默认模板 `off: null`，等于"不能关闭思考"。

### 3.4 测试与 key

测试分三步：`getProviderAuthStatus`、`GET /models` 看状态码、`modelRegistry.complete` 发 4 token。key 明文写进 `models.json` 和 `.bak`；能识别 `$ENV` / `!cmd`，但 sync 和测试把原始字符串直接当 Bearer 发出去。

### 3.5 CHANGELOG 里的坑

secret 字段把掩码写回覆盖真 key；智谱 GLM 拒收 developer role（422），后来加 `compat.supportsDeveloperRole=false` 默认值，又发现 sync 没把它拷进新模型；全部取消勾选后回车不清空；字母快捷键和搜索冲突（删掉了 g/G/a/i，但 `q` 仍然是取消，搜 `qwen` 会直接退出）；粘贴的 `ESC[200~` 被丢；ANSI 宽度、套框超宽、光标消失；剪贴板里的非 Latin-1 字符让 fetch 抛 ByteString 错误。

## 4. pi-custom-provider

### 4.1 三层配置

全部在 `~/.pi/agent/custom-provider/`，不写 `models.json`：

1. `config.json`：用户意图（profiles、全局 `modelOverrides`、过期提醒设置）
2. `models.generated.json`：插件生成的 `models.json` 形状，refresh 时整个覆盖；另有 `cache.json` 存发现结果和每个模型的全部候选参数
3. `models.custom.json`：用户手写的高级覆盖

单个模型：选定来源（或 `candidates[0]`，或默认）→ 强制 id / api → 叠全局和 profile 的 `modelOverrides` → 去掉模型级 baseUrl / headers → 深合并 custom 层。对象递归合并，数组整体替换。

ADR 0002：不用线性向导，做一个常驻 overlay 组件，列表、表单、模型管理、完成页都是它内部的视图，切换不重建。

### 4.2 交互

`/provider` 打开 overlay，子命令 `add | list | refresh [id] | doctor | export [path] | open`。列表页：Enter 管模型、a 新增、e 编辑、r/R 刷新、t 测试消息、y 克隆、x 删除、c 编辑 custom JSON。新增表单：Display name、Provider ID、API protocol（必选，不从 URL 推断）、Base URL、Authentication（None / Env / Literal / Shell）、Model discovery（Fetch + path / Manual + ids）、Custom headers（JSON 字符串）、Enabled；Ctrl+T 测发现。模型管理页：打字即搜索，Enter/空格包含排除，Tab 打开参数来源列表，Ctrl+E 编辑字段，Ctrl+P 切 includeAll / includeOnly，Ctrl+F 过滤，Ctrl+S 保存。

### 4.3 元数据

- 发现：兼容 `data[]` / `models[]` / 纯数组；排除 `available:false`。
- models.dev：取 limit、reasoning、modalities.input、cost；不映射 thinkingLevelMap 和 compat。
- 匹配：去 `models/` 前缀、取最后一段，**不转小写**；exact / normalized / fuzzy（双方 ≥5 且互为子串）三级；同分按 sourceId 字母序。

### 4.4 问题

- **编辑 profile 会清空模型配置**：Draft 不携带 `modelPolicy / parameterSourceSelections / modelOverrides`，保存时整体覆盖。
- 文档示例用 `adapter` 字段，代码要求 `api`。
- 模型覆盖分散在三处，界面只管 custom 层；Ctrl+E 预填只来自已有覆盖、不显示当前生效值，只有 6 个字段，不能设 thinkingLevelMap、compat、cache 价格。
- custom 层不能新增 provider；写 `models` 数组会整体替换生成的模型；profile 改名后 custom 里的旧条目变孤儿。
- 大小写敏感；fuzzy 子串把 `gpt-4o-mini` 套到 `gpt-4o` 上并可能成为默认；从 pi 目录继承 compat。
- 测试消息用缓存里的候选，忽略覆盖和 headers；列表页 `t` 测的可能是已排除的模型。
- export 只给 apiKey 打码；按 c 编辑 custom 后不立即生效；`wizard.ts` 是死代码。

### 4.5 可借鉴

意图 / 产物 / 手写覆盖分离；"参数来源"并列展示 + 匹配类型 + 告警；发现失败保留旧缓存；models.dev 不可用只降级；doctor；错误分类提示；正在用的 provider 禁止删除。
