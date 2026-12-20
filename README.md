# pi-provider

在 pi 里用一个面板并列管理自建 provider 和内置 provider 的模型参数：预设新增、`/models` 拉取对比、逐字段标来源的参数编辑（单模型与批量）、自检与脱敏导出。

- **自建 provider**：存在插件目录的 `config.json`，经 `pi.registerProvider` 注入，改完立即生效。
- **内置 provider**：默认展示已鉴权（`/login` 或环境变量已配）或已有覆写的内置 provider（按 `b` 展开全部）；模型参数覆写以格式保留的方式直接写入 `~/.pi/agent/models.json` 的 `modelOverrides`（只触碰目标键，保留注释与其它配置），写盘后立即刷新并同步当前活动模型。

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
| `/provider refresh <id>` | 自建：拉取 `/models` 打开对比浮层；内置：刷新 pi.dev 目录 |
| `/provider test [id]` | 测试（1 次极小请求），结果用通知输出 |
| `/provider doctor` | 自检：`config.json`、`models.json`、注册失败、缺元数据、遮挡、无效/未知 override、快照过期 |
| `/provider export [path]` | 导出生效配置为 `models.json` 形状（字面量密钥与 header 值自动打码） |

面板按键：

- Providers 页：`↑↓` 选择 · `enter` 跳到该 provider 的模型章节 · `tab` 切页 · `a` 新增 · `e` 编辑（内置为只读详情）· `t` 测试 · `r` 刷新 · `space` 启用/停用（仅自建）· `x x` 删除（内置为复位全部覆写）· `b` 显示/收起未鉴权的内置 provider · `esc` 关闭
- Models 页：`enter` 编辑（有标记时批量编辑）· `space` 标记 · `h` 隐藏/显示（仅自建）· `a` 加模型（仅自建）· `t` 测试 · `/` 搜索 · `f` 过滤（⚠ 无元数据 / 已改 / 隐藏 / 已标记）· `[` `]` 跳章节 · `b` 显示/收起未鉴权的内置 provider · `x x` 删除（内置为复位覆写）
- 表单：`tab`/`⇧tab` 切字段 · `←→` 切选项 · `ctrl+r` 恢复成来源/目录值 · `ctrl+t` 测试 · `ctrl+s` 保存 · `esc` 取消（有改动时按两次）

模型表单每个字段右侧标来源：`default`（警告色，没有任何元数据）、`pi`、`models.dev`、`• edited`（已修改 / 已覆写）、`• models.json`（警告色，自建模型字段被 `models.json` 遮挡）。

## 文件

- `~/.pi/agent/pi-provider/`（或 `$PI_CODING_AGENT_DIR/pi-provider/`）：
  - `config.json`：自建 provider 定义与每个模型的稀疏修改（字面量 key 也在这里，权限 0600）
  - `cache.json`：元数据匹配结果、拉取与测试结果，可删，下次自动重建
  - `models-dev.json`：models.dev 快照，每天最多后台刷新一次
- `~/.pi/agent/models.json`：仅读写内置 provider 的 `modelOverrides`（格式保留，其余内容只读）

## 开发

```bash
npm install
npm run typecheck
npm test
```

---

本插件属于 Shizuku 系列 pi 插件（[pi-shizuku](https://github.com/AoShizuku/pi-shizuku)）：共用的左栏、设计语言与跨插件约定见总仓库。贡献方式见 [CONTRIBUTING.md](CONTRIBUTING.md)。
