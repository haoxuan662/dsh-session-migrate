---
name: dsh-session-migrate
description: "Migrate or move a DeepSeek Harness (DSH) session and its subagent logs from one workspace to another when DSH has no built-in cross-workspace move. Use for requests such as “把某个会话移到另一个工作区” or “迁移 DSH 会话”."
---

# DSH 会话跨工作区迁移

DeepSeek Harness 没有跨工作区移动会话的官方接口。会话归属由三处数据共同决定：

1. 会话日志第一帧中的 `SessionHeader.cwd`；
2. 日志所在项目目录 `<DSH_HOME>/sessions/<projectKey>/<sessionId>/session.v4.jsonl.zstd`；
3. `<DSH_HOME>/storages/workspace.json` 中工作区的 `sessionIds`。

`scripts/migrate-session.mjs` 在 DSH 完全退出后离线修改这三处，并附带备份、事件校验和回滚。

## 运行前须知

- 必须完全退出 DSH（桌面版包括托盘与残留进程）。**不能在当前 DSH 会话里直接执行 `--apply`**：提交会结束当前会话；应先完成预演，再把命令或启动器交给用户在外部终端执行。
- 仅支持已测试格式：会话格式 v4（`session.v4.jsonl.zstd`）、工作区注册表 v2、Node.js >= 22（需 `zlib.zstdCompressSync`）。版本不一致会拒绝运行，先查 DSH 文档/源码适配，不要硬套。
- 仅改 `header.cwd`、日志位置、工作区 `sessionIds` 与全局归档列表；不改消息正文里的历史 cwd、附件和 `session_projcache`。投影缓存身份包含 cwd，重启后会重建。
- 默认递归移动 `parentSession` 指向主会话的子代理日志。`--no-subagents` 只移主会话，不推荐。
- 目标项目目录若已是明文 `.jsonl` 编码会拒绝迁移（同一存储根不能混用两种编码）。
- 主会话必须恰好登记在一个工作区的 `sessionIds` 中，且 `header.cwd` 与源工作区路径一致；否则脚本会停止并说明原因。
- 成功后原会话目录会被删除，备份位于 `<DSH_HOME>/backup/session-move-.../`。

## 使用

在技能目录下运行（`SKILL_DIR` 由工具上下文提供；Windows 建议使用 Node 22+ 的绝对路径）：

1. 查看工作区：
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" list`
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" list --workspace "<工作区id或标题>"`
2. 按标题查找会话 id：
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" find "<标题关键字>"`
3. 预演（默认只读，不写任何文件）：
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" --session <sessionId> --to "<工作区id或标题>"`
4. 预演输出确认无误后，由用户在 DSH 完全退出后执行：
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" --session <sessionId> --to "<工作区id或标题>" --apply`
   需要手动输入 `MIGRATE`；自动化或启动器场景可在用户明确授权后加 `--yes`。
5. 重启 DSH，核对会话出现在目标工作区、源工作区不再出现。
6. 撤销（先退出 DSH）：
   `node "${SKILL_DIR}/scripts/migrate-session.mjs" --restore "<备份目录>"`

可选参数：

- `--no-subagents`：不移动子代理日志。
- `--skip-process-check`：仅用于隔离测试或特殊环境；跳过桌面进程检测，误用会损坏数据。
- 环境变量：`DSH_HOME`（默认 `~/.dsh`）；`DSH_PROCESS_NAME`（默认 `DeepSeek Harness`，Windows 进程映像名不含 `.exe`）。

## 预演/执行检查清单

- [ ] 源工作区和目标工作区的标题、路径、ID 正确
- [ ] 主会话 ID 与界面标题一致（用 `find` 或界面确认）
- [ ] 子代理数量符合预期
- [ ] 用户知悉：会移动日志、删除源目录、影响归档与排序状态
- [ ] DSH 已完全退出（脚本会检测；检测失败只警告，仍需输入 `MIGRATE`）
- [ ] 备份路径已告知用户，重启后完成界面核对

## 撤销与注意事项

- `--restore` 会用备份覆盖 `workspace.json`，移除目标目录并恢复源目录；**迁移后新增的消息会丢失**。
- 备份包含完整的 `workspace.json` 与所有被移动会话目录；manifest 记录源/目标目录。
- 脚本不会修改附件目录、其他会话或 `session_projcache`；若窗口标题异常，重启 DSH 即可重建投影缓存。
- 非 Windows 平台不会自动检测进程，请自行确认 DSH 已退出。

## 失败排查

- 「无法读取/不支持格式」：确认 DSH 版本与日志格式，先停止操作，不要手工编辑 zstd。
- 「目标会话目录已存在」：可能已迁移过或目标有同名日志；检查后不应强制覆盖，先恢复或排查。
- 「header.cwd 与源工作区路径不一致」：会话状态已被修改；重新在 DSH 中核对归属，不要直接改。
- 「检测到进程仍在运行」：完全退出 DSH（含托盘）后重试。

## 安装与分享

### 作为 DSH 插件安装（推荐）

在 DSH 的 **Plugins** 页面添加 `https://github.com/haoxuan662/dsh-session-migrate`，或使用 CLI（把 `<name>` 换成你的 profile 名，例如 `desktop`）：

```bash
dsh plugin --profile <name> add github:haoxuan662/dsh-session-migrate
```

安装并启用组合包 **Session migrate** 后，DSH 会通过 `dsh-session-migrate` 技能目录提供本技能。插件只注册技能和脚本，不会自动执行迁移；最终 `--apply` 仍需在 DSH 完全退出后从外部终端执行。

### 手动安装 Skill

将包含 `SKILL.md` 和 `scripts/` 的本目录放到 `<DSH_HOME>/skills/dsh-session-migrate/`，新开 DSH 会话后即可被发现。若已安装插件，请不要同时保留同名手动副本，插件方式与手动方式二选一即可。对外分享可整体打包为 zip。
