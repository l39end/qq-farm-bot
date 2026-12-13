# 上游自动同步

本仓库通过 GitHub Actions 每小时检查上游 [`muyuewang/qq-farm-bot-404`](https://github.com/muyuewang/qq-farm-bot-404) 的 `main`，并在条件满足时自动合并、测试、推送。

工作流文件：`.github/workflows/upstream-sync.yml`

## 行为

| 情况 | 结果 |
| --- | --- |
| 上游没有新提交 | 直接结束，不发通知 |
| 有新提交且自动合并无冲突 | 安装依赖、构建、类型检查、运行前后端测试 |
| 合并 + 测试全部通过 | 推送同步分支，并快进 `main`；发送成功通知（配置了 Bark 时） |
| 合并冲突 | 不推送，创建/更新 Issue「上游同步需要人工处理」，发送失败通知，工作流标记为失败 |
| 合并成功但测试失败 | 不推送，同上通知并保留冲突/失败信息 |

合并使用标准的 `git merge upstream/main`，保留本仓库的定制提交；不会 force push，也不会覆盖历史。

## 开启提醒（可选但推荐）

不配置也能用：失败时会创建 Issue，GitHub Actions 失败也会按你的通知设置发邮件。要收手机推送，配置 Bark：

1. 打开仓库 **Settings → Secrets and variables → Actions → New repository secret**
2. Name 填 `BARK_URL`
3. Secret 填你的 Bark 推送地址，例如 `https://api.day.app/你的设备Key`
4. 保存。工作流会用 POST JSON 调用它，分组为 `qq-farm`

成功和失败都会推送；没有配置 `BARK_URL` 时只创建 Issue（失败时）。

## 手动运行

仓库 **Actions → Upstream sync → Run workflow**。

## 冲突或测试失败时

工作流不会碰 `main`，本地按平时的方式处理：

```sh
git fetch upstream main
git switch -c sync/manual-$(date +%Y%m%d)
git merge upstream/main
# 解冲突后
pnpm -C core build:ts && pnpm -C core test
pnpm -C web typecheck && pnpm -C web test
git switch main && git merge --ff-only sync/manual-...
git push origin main
```

处理完可以关闭自动创建的 Issue。

## 关闭或调整

- 临时关闭：**Actions → Upstream sync → Disable workflow**
- 调整频率：修改工作流里的 `cron`（GitHub 使用 UTC）
- 不想自动推送 `main`：删除 `Push merged result` 步骤里的 `git push origin HEAD:main`，只保留同步分支，然后手动开 PR
- 不想运行上游代码：关闭工作流，改回本地手动合并

## 注意事项

- 定时任务由 GitHub 调度，可能延迟几分钟；仓库连续 60 天没有活动时，GitHub 可能自动停用 schedule，需要在 Actions 页面重新启用。
- 自动推送使用仓库内置的 `GITHUB_TOKEN`。如果 `main` 开了分支保护、要求 PR 或签名，推送会失败，工作流会发通知；此时保留同步分支，手动开 PR 即可。
- 工作流会执行上游代码的构建与测试脚本。上游仓库是你信任的来源时没问题；如果担心供应链风险，关闭自动推送，改为只创建 PR。
- 仓库是 public 时 Actions 分钟数免费；private 仓库按分钟计费，可把频率改成每 2–4 小时。
- 自动同步只更新 GitHub 仓库，不会自动部署 NAS。成功通知里附了 NAS 更新命令：

  ```sh
  git pull && docker compose build && docker compose up -d
  ```
