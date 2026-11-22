# pi-provider

在 pi 里用一个面板管理自建 provider 和它们的模型：预设新增、`/models` 拉取对比、逐字段标来源的参数编辑。
经 `pi.registerProvider` 注入，改完立即生效；不读写 `models.json`（它仍然是你的手写区，`modelOverrides` 叠在本插件之上）。

设计见 `DESIGN.md`，界面见 `docs/ui.md`。

## 安装

```bash
pi install npm:@aoshizuku/pi-provider                # 从 npm 安装
pi install git:github.com/AoShizuku/pi-provider     # 或从 GitHub 安装
```

## 用法

| 命令 | 作用 |
|---|---|
| `/provider` | 打开底部面板（Providers 页） |
| `/provider models` | 直接打开 Models 页 |
| `/provider add` | 打开面板并进入新增流程 |
| `/provider refresh <id>` | 拉取模型列表并打开对比浮层 |
| `/provider test [id]` | 测试（1 次极小请求），结果用通知输出 |

面板按键：

- Providers 页：`↑↓` 选择 · `enter` 跳到该 provider 的模型章节 · `tab` 切页 · `a` 新增 · `e` 编辑 · `t` 测试 · `r` 刷新模型 · `space` 启用/停用 · `x x` 删除 · `esc` 关闭
- Models 页：`enter` 编辑（有标记时批量编辑）· `space` 标记 · `h` 隐藏/显示 · `a` 加模型 · `t` 测试 · `/` 搜索 · `f` 过滤（⚠ 无元数据 / 已改 / 隐藏 / 已标记）· `[` `]` 跳章节 · `x x` 删除
- 表单：`tab`/`⇧tab` 切字段 · `←→` 切选项 · `ctrl+r` 恢复成来源值 · `ctrl+t` 测试 · `ctrl+s` 保存 · `esc` 取消（有改动时按两次）

模型表单每个字段右侧标来源：`default`（警告色，没有任何元数据）、`pi`、`models.dev`、`• edited`。

## 文件

`~/.pi/agent/pi-provider/`（或 `$PI_CODING_AGENT_DIR/pi-provider/`）：

- `config.json`：provider 定义与每个模型的稀疏修改（字面量 key 也在这里，权限 0600）
- `cache.json`：元数据匹配结果、拉取与测试结果，可删，下次自动重建
- `models-dev.json`：models.dev 快照，每天最多后台刷新一次

## 开发

```bash
npm install
npm run typecheck
npm test
```

---

本插件属于 Shizuku 系列 pi 插件（[pi-shizuku](https://github.com/AoShizuku/pi-shizuku)）：共用的左栏、设计语言与跨插件约定见总仓库。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。
