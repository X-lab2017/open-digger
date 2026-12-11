# GitHub 标签项目 Issue/PR 时间段补充任务

## 目标

`updateGithubRepoIssuePullData` 不再持续同步仓库，也不枚举标签组织。它把已有的全域
`events` 日志作为仓库活跃度索引，只对配置时间段内活跃、且被 `flatten_labels` 覆盖的 GitHub
仓库，通过 GitHub REST API 重新枚举 Issue/PR 并补充相关日志。

补充范围包括：

- Issue 与 Pull Request 的 opened、closed；
- Issue/PR comment；
- PR review 与 review comment。

不处理 Star、Commit、PushEvent。Issue/PR 编号由 GitHub API 枚举，不要求它预先存在于全域日志。

## 时间段语义

本次只补充 **2025-05-20 至 2026-09-07（UTC，含首尾两天）** 发生的活动。任务将
`timeRanges` 转为 UTC，合并重叠或首尾相接的区间，再与下列左闭右开区间取交集。
仓库筛选、Issue/PR 枚举、事件写入和状态查询都使用这组有效时间段。

```ts
timeRanges: [
  { start: '2025-05-20T00:00:00Z', end: '2026-09-08T00:00:00Z' },
]
```

当 `timeRanges` 为空或交集为空时，任务只输出一次停用提示，不查询候选，也不调用 GitHub API。
有效时间段或枚举排序方式改变时，任务会重建候选进度。要保留旧进度，可以给新范围配置独立的 `stateDir`。

每组规范化后的时间段是一次性补充 scope：完成后，后续 cron 唤醒会直接退出，不会反复消耗
API 配额。应先确认对应全域日志已经稳定落库再启动；若必须对完全相同的时间段重新执行，可在
停掉任务后换一个 `stateDir`（或清理该任务自己的新状态目录）。

## 候选发现

任务首先从 `events` 读取不同的 `repo_id`：

- `platform = 'GitHub'`；
- `created_at` 位于任一配置时间段；
- 仓库 ID 有 Repo 标签，或事件的组织 ID 有 Org 标签；

候选按 `repo_id` 排序并使用持久游标分页。查询中的 `events` 列全部带表名前缀，
聚合结果使用不同别名，避免 ClickHouse 把 `argMax` 别名错误解析进 `WHERE`。

仓库活跃度查询不限定 `from_api`。`events` 使用 `ReplacingMergeTree(from_api)`，补充版本可能已经
替换原始版本；只查 `from_api = 0` 反而会漏掉有效仓库。仓库 scope 使用单向数值 ID 游标且只执行
一次，读取 API 版本不会造成循环发现。

已有全域日志只负责说明“哪个标签仓库在时间段内活跃”，不提供 Issue/PR 候选编号。因此只要
仓库在全域日志中有任意事件，即使某个 Issue/PR 的日志和编号完全缺失，也可以由 API 重新发现。
如果某仓库在目标时间段的所有全域事件都完全缺失，则系统没有依据判断它当时活跃；这是基于
“全域日志稳定”这一前提保留的边界。

对每个候选仓库，任务调用：

```text
GET /repos/{owner}/{repo}/issues
  ?state=all
  &sort=created
  &direction=asc
  &since={最早起点的前一秒}
```

该接口同时返回 Issue 和 PR。GitHub 的 `since` 参数按最后更新时间筛选，查询起点提前一秒，
以覆盖起点整秒发生的活动。任务按创建时间升序枚举，遇到创建时间达到有效区间上界的对象
即停止翻页。最后更新早于起点的对象也会跳过。[GitHub 接口说明](https://docs.github.com/en/rest/issues/issues#list-repository-issues)

若对象从创建到最后更新的时间跨度与有效时间段有交集，任务会检查其历史事件。任务持久化
候选的稳定 ID、编号、类型和 GitHub `Link` 返回的下一页游标，再逐项读取详情、评论、
关闭记录、评审和评审评论。GitHub 返回的页面可能包含区间外记录。任务按每条事件自身
的发生时间过滤，评审使用 `submitted_at`。例如，一个 PR 在 2024 年创建、2026 年 9 月
7 日收到评审、9 月 8 日合并，任务仅补充 9 月 7 日的评审事件。

## 运行与恢复

- cron 每 5 分钟启动一次，单次软上限默认 290 秒；
- `singleInstance` 开启，同一进程不会重叠执行；
- 单线程调度、多 Token 异步并发；
- 全局并发由 `maxConcurrency` 限制，每个 GitHub 主体的并发由
  `maxConcurrencyPerPrincipal` 限制；
- 每轮重新读取 Token 文件；
- 只读取该任务的 `tokens` 和 `tokenFile`，不继承全局 `github.tokens`；
- 每个仓库的 Issue/PR 列表页先持久化并按稳定 ID 去重；
- 每个 API 子资源页成功写入后立即记录 item/stage/page checkpoint；
- 404/410/451 的仓库或 Issue/PR 会记为跳过，不再重试；
- 网络或服务错误指数退避；primary/secondary rate limit 沿用 Token 池统一处理。

默认状态目录为 `local_files/github_issue_pull_window_sync`。下方配置示例为本次补充单独指定了目录。

```text
state.snapshot.json
state.journal.jsonl
runner.lock
```

状态采用 snapshot + append-only journal。处理语义是 at-least-once：写入 ClickHouse 后、写入
checkpoint 前崩溃，恢复时可能重做最后一页，但不会跳页。任务不会为 `events` 新增 `event_key`；
查询端继续使用各事件类型的自然字段去重。

所有 API 补充记录都带 `from_api = 1`。

## 配置

```ts
task: {
  configs: {
    updateGithubRepoIssuePullData: {
      tokenFile: 'local_files/github_issue_pull_sync/github-tokens.json',
      stateDir: 'local_files/github_issue_pull_window_sync_20250520_20260907',
      maxConcurrency: 16,
      maxConcurrencyPerPrincipal: 2,
      maxRunSeconds: 290,
      timeRanges: [
        { start: '2025-05-20T00:00:00Z', end: '2026-09-08T00:00:00Z' },
      ],
      candidateBatchSize: 5000,
      candidatePagesPerJob: 10,
      snapshotEvery: 500,
      rateLimitReserve: 100,
    }
  }
}
```

`candidateBatchSize` 控制一次从 ClickHouse 载入本地状态的候选仓库数；
`candidatePagesPerJob` 控制一个 lane 连续处理同一仓库的最大 API 分页工作量，包含 Issue/PR
列表页和对象子资源页，防止超大仓库长期占用 lane。

## 运行与查看状态

```bash
npm run build
node lib/cron/index.js updateGithubRepoIssuePullData
npm run github-sync-status
```

状态脚本展示配置时间段、scope、仓库扫描游标、累计仓库与 Issue/PR 的发现/处理/跳过数量、
当前对象的 stage 分布、Token 主体与限额，以及当前错误。也支持：

```bash
npm run github-sync-status -- --json
npm run github-sync-status -- --state-dir /path/to/state
```
