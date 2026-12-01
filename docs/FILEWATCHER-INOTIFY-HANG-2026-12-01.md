# 文件监听（inotify 配额耗尽）导致 agent 启动卡死

- **日期**: 2026-12-01
- **状态**: 仅记录现象、根因与可选修法，代码未改动（文件监听行为保持不变）
- **影响范围**: Linux 上，以 `nuwaxcode acp` 启动且工作目录是 git 仓库的 agent
- **代码基线**: `feat/nuwaxcode` 分支，提交 `3cb7b7381`（文中的行号均以此为准）

---

## 现象

- agent 以 `nuwaxcode acp` 启动后，日志输出 `watcher backend ... backend=inotify` 之后就不再有任何输出。
- `session/load` 和 `session/new` 都不返回，agent 最终被 agent_runner 在 100 秒后杀掉（`Agent initialization timed out`）。
- 只有工作目录是 git 仓库时才会出现；工作目录不是 git 仓库时不受影响。
- 给 agent 设置 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1` 后不受影响。

排查过程中确认了一个独立的问题：冷缓存首次安装插件依赖时，reify 末尾的 npm audit 会长时间占用主线程。该问题已单独处理，见提交 `c952d4140`。本文只讨论文件监听。

---

## 结论

下面三个条件同时成立才会触发，缺一不可：

| 条件 | 说明 |
|------|------|
| 环境 | 宿主机上 agent 运行用户的 inotify 实例配额已满（`fs.inotify.max_user_instances`，内核默认 128），`inotify_init1` 返回 `EMFILE` |
| 代码 | 工作目录是 git 仓库时，agent 启动时会在主线程同步订阅 `.git` 目录 |
| 依赖 | `@parcel/watcher` 在 `inotify_init` 返回 `EMFILE` 时，调用线程在 `subscribe()` 内部永久阻塞 |

---

## 根因分析

### 1. 环境侧：inotify 实例配额

- `fs.inotify.max_user_instances` 限制单个用户能创建的 inotify 实例数，内核默认 128。
- 它按用户计数，并且是全主机范围的：同一用户下的所有进程共用这个上限，不同容器里以同一用户身份运行的进程也算在内（没有启用 user namespace 的 Docker 环境里，各容器的 root 就是宿主机的 root，共用同一份）。
- 配额占满之后，新的 `inotify_init1` 直接返回 `EMFILE`。正常情况下调用方应该拿到错误后继续运行，但 `@parcel/watcher` 对这个错误的处理有问题（见下文「依赖侧」）。

### 2. 代码侧：主线程同步订阅 `.git`

位置：`packages/core/src/filesystem/watcher.ts`。

- watcher 层挂在 `LocationServiceMap` 上（`packages/core/src/location-layer.ts:67`），每个 location 的服务启动时都会初始化它。
- 第 81 行打印 `watcher backend ... backend=inotify`，这是卡死前的最后一条日志。
- `OPENCODE_EXPERIMENTAL_FILEWATCHER` 默认为 false，所以第 115–119 行对工作目录的订阅默认不执行。
- 默认唯一会执行的订阅在 `location.vcs?.type === "git"` 分支（第 121–130 行）：对 `.git` 目录订阅，忽略 `HEAD` 以外的所有条目。
- `subscribe` 函数（第 100–110 行）里的 `const pending = w.subscribe(...)` 是在主线程**同步**调用 `@parcel/watcher@2.5.1` 的原生 `binding.subscribe`。原生调用不返回，这一行就不返回，后面包着它的 `Effect.promise(...)` 和 `Effect.timeout(10s)` 根本没有机会生效。

主线程卡在这里，所有依赖主线程的工作都停摆，所以 `session/new`、`session/load` 不会有任何响应。排查时抓到的线程栈显示主线程停在 futex 等待。

### 3. 依赖侧：`@parcel/watcher` 在 EMFILE 下阻塞

- 用纯 Node 22 加十几行脚本只调用一次 `@parcel/watcher.subscribe()`，在 `inotify_init` 返回 `EMFILE` 的环境里，调用线程在 `subscribe()` 里永久阻塞。
- `@parcel/watcher@2.5.1`（当前使用）和 `@parcel/watcher@2.6.0`（最新）表现相同，所以升级这个库解决不了。
- 问题在库的原生代码里，不是 Bun 特有。
- 死锁的具体位置（哪把锁）没有做原生栈分析，目前只是推断：后台线程在持锁状态下阻塞等待主线程回调，主线程在 `subscribe` 里等同一把锁。

### 4. 为什么只有 git 仓库受影响

- 工作目录不是 git 仓库：默认没有任何订阅，不会调用到原生 `subscribe`。
- 设置了 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1`：watcher 层在入口处直接返回（第 66 行），同样不会订阅。

---

## 这个订阅的用途

- 唯一的消费者是 `packages/opencode/src/project/vcs.ts`（约 325–338 行）：只在 `.git/HEAD` 变化时发布 `Event.BranchUpdated`（`vcs.branch.updated`），通知界面刷新分支显示。
- 该事件的消费方是桌面 / Web 应用和 TUI，ACP / IM 场景用不到它。
- `edit` / `write` / `apply_patch` 三个工具是自己发布 `Watcher.Event.Updated`（`packages/opencode/src/tool/edit.ts`、`write.ts`、`apply_patch.ts`），不依赖这个订阅。

---

## 如何确认是这个问题

1. agent 日志停在 `watcher backend ... backend=inotify`。
2. 在宿主机上统计各用户已占用的 inotify 实例数。如果 agent 运行用户的 `instances` 已经等于 `max_user_instances`，即可确认：

   ```bash
   echo "max_user_instances=$(cat /proc/sys/fs/inotify/max_user_instances)"
   for pid in /proc/[0-9]*; do
     uid=$(awk '/^Uid:/{print $2}' "$pid/status" 2>/dev/null)
     count=$(ls -l "$pid/fd" 2>/dev/null | grep -c 'anon_inode:inotify')
     [ "$count" -gt 0 ] && echo "$uid $count"
   done | awk '{ used[$1] += $2 } END { for (u in used) print "uid=" u, "instances=" used[u] }'
   ```

3. 给 agent 加上 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1` 后启动恢复正常。

---

## 最小复现

不需要真的把宿主机的配额占满：用 Docker 的 seccomp 配置让容器里的 `inotify_init` / `inotify_init1` 直接返回 `EMFILE`（errno 24），其它系统调用放行。这样只影响这一个容器，宿主机上的其它进程不受影响。

### 1. 准备文件

```bash
mkdir inotify-repro && cd inotify-repro
git init repo
```

在 `inotify-repro` 目录里创建下面两个文件。

`seccomp-inotify-emfile.json`：

```json
{
  "defaultAction": "SCMP_ACT_ALLOW",
  "syscalls": [
    {
      "names": ["inotify_init", "inotify_init1"],
      "action": "SCMP_ACT_ERRNO",
      "errnoRet": 24
    }
  ]
}
```

`subscribe.js`（依次订阅工作目录和 `.git`，与 agent 的订阅顺序一致）：

```js
const path = require("path")
const watcher = require("@parcel/watcher")

const main = async () => {
  // 主线程空闲时每秒打印一次；一旦主线程被阻塞就不再输出
  const heartbeat = setInterval(() => console.log("event loop tick"), 1000)

  const root = path.resolve(process.argv[2])
  const subscriptions = []
  for (const dir of [root, path.join(root, ".git")]) {
    const label = path.relative(root, dir) || "."
    console.log("subscribe ->", label)
    subscriptions.push(await watcher.subscribe(dir, () => {}))
    console.log("subscribe <-", label)
  }
  clearInterval(heartbeat)
  for (const subscription of subscriptions) await subscription.unsubscribe()
  console.log("all subscribed")
}

main().catch((err) => {
  console.log("subscribe failed:", err.code, err.message)
  process.exitCode = 1
})
```

### 2. 运行

容器里需要能访问 npm registry。`node:22-bookworm-slim` 镜像里没有 git，这里也不需要：`repo` 目录已经在宿主机上准备好了。

```bash
# 对照组：inotify 可用
docker run --rm -v "$PWD:/work" -w /work node:22-bookworm-slim \
  bash -c 'npm install --no-audit --no-fund @parcel/watcher@2.5.1 && timeout 20 node subscribe.js repo; echo "exit=$?"'
```

```bash
# 实验组：inotify_init / inotify_init1 返回 EMFILE
docker run --rm --security-opt "seccomp=$PWD/seccomp-inotify-emfile.json" -v "$PWD:/work" -w /work node:22-bookworm-slim \
  bash -c 'npm install --no-audit --no-fund @parcel/watcher@2.5.1 && timeout 20 node subscribe.js repo; echo "exit=$?"'
```

### 3. 预期结果

| 组别 | 输出 | 退出码 |
|------|------|--------|
| 对照组 | `subscribe -> .`、`subscribe <- .`、`subscribe -> .git`、`subscribe <- .git`、`all subscribed` | 0 |
| 实验组 | 只有 `subscribe -> .`，没有 `subscribe <- .`，也从来没有 `event loop tick` | 124（被 `timeout` 杀掉） |

实验组里连一次心跳都没有，说明主线程是在原生 `subscribe` 调用内部被同步阻塞的，而不是事件循环还在运行、只是 Promise 不返回。

把 `@parcel/watcher@2.5.1` 换成 `@parcel/watcher@2.6.0`，两组结果不变。

---

## 规避方法

### 环境侧

调大宿主机的 `fs.inotify.max_user_instances`。这是宿主机全局的 sysctl，对正在运行的容器立即生效，不需要重启容器。

```bash
sudo sysctl -w fs.inotify.max_user_instances=1024
```

要持久化，把 `fs.inotify.max_user_instances=1024` 写进 `/etc/sysctl.conf` 或 `/etc/sysctl.d/*.conf`。

### agent 侧（临时）

给 agent 设置 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1`，watcher 层会在入口处直接返回，跳过所有订阅（包括 `OPENCODE_EXPERIMENTAL_FILEWATCHER` 开启时对工作目录的监听）。代价是 `.git/HEAD` 变化不再触发 `vcs.branch.updated`，界面不会在分支切换后自动刷新。ACP / IM 场景不使用这些事件，可以放心使用；依赖文件监听事件的场景（桌面 / Web 应用、TUI）不建议长期使用。

---

## 以后可考虑的修法（本次均未实施）

| 方案 | 思路 | 备注 |
|------|------|------|
| ACP 模式下不订阅 `.git` | ACP / IM 用不到 `vcs.branch.updated` | 需要让 watcher 层感知运行模式 |
| 订阅放进 Worker 并加超时 | 在 Worker 线程里调用 `@parcel/watcher.subscribe()`，超时就放弃监听 | 主线程不再被阻塞，现有的 `Effect.timeout` 才能真正生效 |
| 向上游反馈 | 向 parcel-bundler/watcher 提 issue，附上本文的最小复现 | 治本，但取决于上游 |

---

## 验证状态

已验证：

- 「根因分析 · 代码侧」列出的代码路径（行号、默认值、调用方式）已对照源码核对。
- 「根因分析 · 依赖侧」的库层结论已在 Docker 里复现：Node 22 + `@parcel/watcher@2.5.1` 与 `@parcel/watcher@2.6.0`，inotify 可用时两次订阅都立即返回，`inotify_init` 返回 `EMFILE` 时都卡死。「最小复现」一节就是实际使用的步骤。
- 「如何确认是这个问题」一节的统计脚本已在 Linux 容器里跑通。

未验证或只是推断：

- agent 端到端的卡死（`session/new` 不返回、100 秒后被杀）是排查过程中在现场环境观察到、并在本地复现的；撰写本文时只复核了库层面，没有在 inotify 耗尽的环境里重跑 agent。
- 死锁的具体位置没有做原生栈分析。
- 没有在 agent 上验证开启 `OPENCODE_EXPERIMENTAL_FILEWATCHER` 时的情况。按代码路径推断，此时对工作目录的订阅会先触发同样的问题，与是否 git 仓库无关。
- 「以后可考虑的修法」都没有实现，也没有验证。
- 环境侧的 sysctl 命令是标准用法，没有在目标宿主机上执行过。

---

## 相关文件

| 文件 | 说明 |
|------|------|
| `packages/core/src/filesystem/watcher.ts` | 文件监听服务，`.git` 订阅在这里发起 |
| `packages/core/src/location-layer.ts` | watcher 层挂载的位置 |
| `packages/core/src/flag/flag.ts` | `OPENCODE_EXPERIMENTAL_FILEWATCHER` / `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER` 的默认值 |
| `packages/opencode/src/project/vcs.ts` | `.git/HEAD` 事件唯一的消费者 |
