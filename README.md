# dsh-session-migrate

将 DeepSeek Harness（DSH）的一个会话及其子代理日志迁移到另一个工作区。DSH 目前没有跨工作区移动会话的官方接口，本工具在完全退出 DSH 后离线修改会话日志和工作区注册表。

本仓库既是一个可安装的 **DSH 插件组合包**，也包含可手动安装的 **DSH Skill** 和独立的 Node.js 脚本：

```text
dsh-session-migrate/
├── package.json        # DSH 插件清单（dsh.bundle）
├── cordis.patch.yml    # 注册插件
├── index.js            # 通过 ctx.skills.registerProvider 提供技能
├── icon.svg
├── locale/
│   ├── en.json
│   └── zh.json
├── SKILL.md
├── README.md
├── LICENSE
└── scripts/
    └── migrate-session.mjs
```

> **非官方工具，请谨慎使用。** 它会直接读写 DSH 的本地会话存储。DSH 升级后内部格式可能变化；脚本只对已测试的格式执行，遇到不支持的格式会拒绝运行。

## 功能

- `list`：列出工作区及会话数量
- `find`：按标题关键字查找会话 ID
- 默认预演（dry-run）：只读展示迁移计划，不修改任何文件
- 迁移主会话：更新 `SessionHeader.cwd`、移动日志、更新 `workspace.json`
- 默认递归迁移 `parentSession` 指向的子代理日志
- 迁移前备份工作区注册表和所有被移动的会话目录
- 逐帧校验 zstd 日志中的事件记录，完成后再次校验
- `--restore`：从备份撤销迁移
- 迁移前检测 DSH 进程（Windows）

## 适用范围

已测试并通过验证的环境：

- 会话日志格式：v4（`session.v4.jsonl.zstd`）
- 工作区注册表：v2（`storages/workspace.json`）
- Node.js >= 22（需要 `zlib.zstdCompressSync` / `zstdDecompressSync`）
- 平台：Windows 已测试；其他平台可运行，但不会自动检测 DSH 进程

不支持的格式或版本会拒绝运行。不要手动编辑 zstd 日志绕过检查。

## 安装

### 方式一：DSH 插件（推荐）

在 DSH 的 **Plugins** 页面添加本仓库地址：

```text
https://github.com/haoxuan662/dsh-session-migrate
```

安装并启用组合包 **Session migrate** 后，DSH 会通过 `dsh-session-migrate` 技能目录提供本 Skill。也可以在支持 `dsh` 命令的环境中使用（把 `<name>` 换成你的 profile 名，例如 `desktop`）：

```bash
dsh plugin --profile <name> add github:haoxuan662/dsh-session-migrate
```

插件只注册技能和脚本，不联网，也不会自动执行迁移。最终迁移仍按 [使用](#使用) 中的流程，在完全退出 DSH 后从外部终端运行脚本。

> 如果之前手动安装过同名的 `<DSH_HOME>/skills/dsh-session-migrate/`，请二选一，避免同时保留插件和手动副本造成混淆。

### 方式二：手动安装 Skill

将本目录放到 DSH 的 skills 目录：

```text
<DSH_HOME>/skills/dsh-session-migrate/
```

默认 `<DSH_HOME>` 为 `~/.dsh`。重新打开 DSH 或新开会话后，DSH 会发现这个 skill。也可以从 zip 解压，或：

```bash
git clone https://github.com/haoxuan662/dsh-session-migrate.git "<DSH_HOME>/skills/dsh-session-migrate"
```

## 使用

下面的命令以仓库根目录为例；如果通过插件安装，请让已加载技能的 DSH 会话给出 `scripts/migrate-session.mjs` 的绝对路径，或把仓库克隆到本地后进入仓库目录。Windows 建议使用 Node 22+ 的绝对路径。

```bash
# 查看工作区
node scripts/migrate-session.mjs list

# 查看某个工作区
node scripts/migrate-session.mjs list --workspace "工作区标题或 ID"

# 按标题关键字查找会话
node scripts/migrate-session.mjs find "标题关键字"

# 预演（只读）
node scripts/migrate-session.mjs --session <sessionId> --to "目标工作区标题或 ID"
```

预演确认无误后，**完全退出 DSH（包括托盘与残留进程）**，再从外部终端执行：

```bash
node scripts/migrate-session.mjs --session <sessionId> --to "目标工作区标题或 ID" --apply
```

执行时会要求手动输入 `MIGRATE` 确认。自动化场景可在用户明确授权后加 `--yes`。

重启 DSH，核对会话出现在目标工作区、源工作区不再出现。

### 撤销

**先完全退出 DSH**，然后：

```bash
node scripts/migrate-session.mjs --restore "<备份目录>"
```

备份默认位于：

```text
<DSH_HOME>/backup/session-move-<timestamp>/
```

### 可选参数与环境变量

| 名称 | 说明 |
| --- | --- |
| `--no-subagents` | 只移动主会话，不移动子代理日志（不推荐） |
| `--skip-process-check` | 跳过进程检测；仅用于隔离测试或特殊环境，误用会损坏数据 |
| `--yes` | 跳过 `MIGRATE` 交互确认 |
| `DSH_HOME` | DSH 数据目录，默认 `~/.dsh` |
| `DSH_PROCESS_NAME` | 要检测的进程映像名，默认 `DeepSeek Harness` |

## 工作方式

DSH 没有跨工作区移动会话的 API。一个会话的归属由三处数据共同决定：

1. 会话日志第一帧中的 `SessionHeader.cwd`；
2. 日志所在项目目录 `<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd`；
3. `<DSH_HOME>/storages/workspace.json` 中工作区的 `sessionIds`。

脚本同时更新这三处，并在迁移后校验。它不会修改：

- 消息正文中出现的历史工作目录文本
- 附件
- `storages/session_projcache`（投影缓存的身份包含 cwd，重启后会按需重建）
- 其他会话

## 安全注意事项

- **只能在 DSH 完全退出后执行 `--apply`**，并且应使用外部终端/启动器；不要在正在运行的 DSH 会话里迁移当前会话。
- 预演模式不会写入文件；真正的写入需要 `--apply`。
- 进程检测失败时脚本会警告，但仍会要求输入 `MIGRATE`。检测失败不等于 DSH 已退出，请自行核实。
- 迁移前务必备份。脚本会自动创建备份，但仍建议确认备份路径并保持可访问。
- 使用 `--restore` 会用备份覆盖 `workspace.json` 并恢复源日志；**迁移后新增的消息会丢失**。
- 如果目标会话目录已存在，脚本会拒绝覆盖；不要强行删除目标日志来"重试"。
- 若 `header.cwd` 与源工作区路径不一致，脚本会停止；不要在外部手动改动后继续迁移。
- 若因缓存导致界面标题异常，重启 DSH 后即可重建。

## 插件说明

- 插件入口 `index.js` 只注册名为 `dsh-session-migrate` 的 Skill provider，不修改配置、不联网、不执行脚本。
- Skill 正文来自仓库根目录的 `SKILL.md`（加载时去掉 YAML frontmatter），资源目录指向包根，因此技能中引用的 `scripts/migrate-session.mjs` 可以直接解析。
- 插件显示名称和描述来自 `locale/en.json`、`locale/zh.json`；未提供 `meta.detail`，详情页回退到本 README。
- 禁用或卸载组合包后，DSH 不再提供该 Skill；已经创建的迁移备份和会话日志不受影响。

## 测试说明

本工具在发布前在隔离的临时 `DSH_HOME` 中测试了以下内容：

- 只读预演；
- 主会话 + 2 个递归子代理日志的迁移；
- 迁移前后事件数量一致性（463 / 283 / 58 条）；
- `workspace.json` 会话归属与排序更新；
- 从备份撤销并恢复原状态；
- `--no-subagents` 模式；
- 真实数据上的只读预演（未修改真实日志）。

插件入口还通过 Node.js mock 的 `ctx.skills.registerProvider` 测试了 `list` / `get`，确认返回的技能名称、正文和资源目录正确。

## 许可证

[MIT](./LICENSE)
