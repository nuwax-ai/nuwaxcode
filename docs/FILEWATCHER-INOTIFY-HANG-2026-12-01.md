# 文件监听（inotify 配额耗尽）导致 agent 启动卡死

- **日期**: 2026-12-01
- **状态**: 已修复（2026-12-01），见「修复」
- **影响范围**: 修复前，Linux 上以 `nuwaxcode acp` 启动且工作目录是 git 仓库的 agent
- **代码基线**: 「根因分析」描述的是修复前的代码，行号以提交 `3cb7b7381` 为准

---

## 现象（修复前）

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
| 依赖 | `@parcel/watcher` 的 inotify 后端启动失败时，`subscribe()` 在调用它的线程上永久等待 |

修复的做法：在 Linux 上订阅之前先探测 inotify 是否可用，不可用就跳过订阅并记录错误日志，agent 照常启动。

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

主线程卡在这里，所有依赖主线程的工作都停摆，所以 `session/new`、`session/load` 不会有任何响应。排查时抓到的线程栈显示主线程停在 futex 等待，与下文源码里的条件变量等待吻合。

### 3. 依赖侧：`@parcel/watcher` 在后端启动失败时永久等待

`@parcel/watcher@2.5.1` 的 npm 包里带有原生源码（`src/`），下面的路径是读源码确认的：

- `binding.subscribe()` 在调用它的线程上构造 `SubscribeRunner`，其中的 `getBackend()` 会调用 `Backend::getShared()`。进程内第一次使用某个后端时，它会在**调用线程上**执行 `Backend::run()`（`src/Backend.cc`）。
- `Backend::run()` 起一个线程运行 `start()`，随后在调用线程上 `mStartedSignal.wait()`，等待后端线程发出"已启动"信号。
- `InotifyBackend::start()`（`src/linux/InotifyBackend.cc`）的顺序是 `pipe2` → `inotify_init1` → `notifyStarted()` → 事件循环。`inotify_init1` 失败时异常先抛出，后端线程进入 `Backend::handleError()`，而它从不发出"已启动"信号。
- 于是调用线程（也就是 agent 的主线程）在条件变量上永久等待。

补充几点：

- 用纯 Node 22 加十几行脚本只调用一次 `@parcel/watcher.subscribe()` 就能复现，Bun 1.3.13 下同样复现。问题在库的原生代码里，不是 Bun 特有。
- `@parcel/watcher@2.5.1`（当前使用）和 `@parcel/watcher@2.6.0`（最新）实测表现相同，所以升级这个库解决不了。
- macOS（fs-events）和 Windows 后端的 `start()` 一进入就调用 `notifyStarted()`，所以这个问题只存在于 inotify 后端。
- 更正：本文档的初版把卡死位置写成"推断为锁竞争"。读了库的源码之后确认是上面这条路径，与锁无关。

### 4. 为什么只有 git 仓库受影响

- 工作目录不是 git 仓库：默认没有任何订阅，不会调用到原生 `subscribe`。
- 设置了 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1`：watcher 层在入口处直接返回（第 66 行），同样不会订阅。

---

## 这个订阅的用途

- 唯一的消费者是 `packages/opencode/src/project/vcs.ts`（约 325–338 行）：只在 `.git/HEAD` 变化时发布 `Event.BranchUpdated`（`vcs.branch.updated`），通知界面刷新分支显示。
- 该事件的消费方是桌面 / Web 应用和 TUI，ACP / IM 场景用不到它。
- `edit` / `write` / `apply_patch` 三个工具是自己发布 `Watcher.Event.Updated`（`packages/opencode/src/tool/edit.ts`、`write.ts`、`apply_patch.ts`），不依赖这个订阅。

---

## 修复

位置：`packages/core/src/filesystem/watcher.ts`。

- 原生监听器被抽成一个可注入的服务 `Watcher.Native`（`check` + `subscribe`），默认实现 `Watcher.nativeLayer` 仍然使用 `@parcel/watcher`。订阅本身的行为不变，测试可以把它替换掉。
- watcher 层在确实要做订阅时（工作目录是 git 仓库，或开启了 `OPENCODE_EXPERIMENTAL_FILEWATCHER`），先调用 `check`。Linux 上的 `check` 用运行时自带的 `fs.watch` 对工作目录建一个监听并立即关闭：它依赖同一个 `inotify_init1`，但失败时会同步抛出带错误码的异常（实测 0.2ms），不会阻塞。
- `check` 报告 `EMFILE`（实例数达到上限）或 `ENOSPC`（watch 数达到上限）时，watcher 层输出一条 ERROR 日志、跳过该目录的全部订阅，并照常完成初始化。
- 没有任何订阅需要的目录不做探测，避免在耗尽的主机上产生无关的错误日志。

修复后在耗尽环境里的日志（摘自 Linux 容器里的实际运行）：

```
level=ERROR message="watcher backend unavailable, file watching is disabled" directory=<工作目录> platform=linux backend=inotify error="Error: inotify limit fs.inotify.max_user_instances reached on this host (cause: Error: EMFILE: too many open files, watch '<工作目录>')"
```

代价：这台主机上的文件监听不可用，`vcs.branch.updated` 不再发布，界面不会在分支切换后自动刷新。`edit` / `write` / `apply_patch` 自己发布 `Watcher.Event.Updated`，不受影响。宿主机上限调大之后，新启动的 agent 会自动恢复监听；已经在运行的 agent 不会。

为什么不把订阅放进 Worker：实测 Worker 隔离可行（主线程不再被阻塞，进程也能正常退出），但卡死的 worker 线程无法回收（`terminate()` 永不返回），每次失败都会泄漏一个线程，并且要改动事件通路。这里的根因是一条确定的代码路径，可以用同一个系统调用提前发现，所以选择了改动小得多的探测方案。

### 局限

1. 只覆盖 inotify 后端启动失败（`inotify_init1` 返回 `EMFILE` / `ENOSPC`）。`inotify_add_watch` 失败发生在后端线程里，本来就不会卡死，仍然走原有的 `failed to subscribe` 日志。
2. 探测与 `@parcel/watcher` 自己调用 `inotify_init1` 之间有一个极小的竞争窗口：如果恰好在这两步之间配额被占满，仍然会卡死。
3. `InotifyBackend::start()` 里更早的 `pipe2` 失败（进程 fd 耗尽）探测不到。

---

## 如何确认是这个问题

1. agent 日志：修复前停在 `watcher backend ... backend=inotify`；修复后出现 `watcher backend unavailable, file watching is disabled`，并且 agent 正常启动。
2. 在宿主机上统计各用户已占用的 inotify 实例数。如果 agent 运行用户的 `instances` 已经等于 `max_user_instances`，即可确认：

   ```bash
   echo "max_user_instances=$(cat /proc/sys/fs/inotify/max_user_instances)"
   for pid in /proc/[0-9]*; do
     uid=$(awk '/^Uid:/{print $2}' "$pid/status" 2>/dev/null)
     count=$(ls -l "$pid/fd" 2>/dev/null | grep -c 'anon_inode:inotify')
     [ "$count" -gt 0 ] && echo "$uid $count"
   done | awk '{ used[$1] += $2 } END { for (u in used) print "uid=" u, "instances=" used[u] }'
   ```

3. 使用修复前的版本时，给 agent 加上 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1` 后启动恢复正常。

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

### 4. 用仓库自带的测试验证

仓库里有两个默认跳过的测试，只在设置 `OPENCODE_TEST_INOTIFY_EXHAUSTED=1` 时运行：

- `packages/core/test/filesystem/watcher.test.ts`：耗尽时 watcher 层禁用文件监听并记录上述错误日志，而不是卡死。
- `packages/opencode/test/cli/acp/inotify-exhausted.test.ts`：耗尽时真实的 agent 进程对 git 仓库的 `session/new` 照常返回。

在仓库根目录执行（`seccomp-inotify-emfile.json` 取自上文，不要提交；容器里需要能联网安装依赖，整个过程约 4 分钟）：

```bash
docker run --rm -e OPENCODE_TEST_INOTIFY_EXHAUSTED=1 \
  --security-opt "seccomp=$PWD/seccomp-inotify-emfile.json" \
  -v "$PWD:/src:ro" oven/bun:1.3.13 bash -c '
    set -e
    mkdir -p /work && tar --exclude=node_modules -C /src -cf - . | tar -C /work -xf -
    cd /work && apt-get update -qq && apt-get install -y -qq git
    bun install --frozen-lockfile --ignore-scripts
    cd packages/core && bun test test/filesystem/watcher.test.ts -t exhausted
    cd ../opencode && bun test test/cli/acp/inotify-exhausted.test.ts'
```

预期两个用例都是 `(pass)`。在修复前的代码上，第一个用例会让测试进程卡住，第二个用例会在 15 秒后以 `TimeoutError` 失败。

---

## 规避方法

修复前的版本可以用下面两种办法规避。修复后只需要环境侧的办法来重新启用文件监听。

### 环境侧

调大宿主机的 `fs.inotify.max_user_instances`。这是宿主机全局的 sysctl，对正在运行的容器立即生效，不需要重启容器。

```bash
sudo sysctl -w fs.inotify.max_user_instances=1024
```

要持久化，把 `fs.inotify.max_user_instances=1024` 写进 `/etc/sysctl.conf` 或 `/etc/sysctl.d/*.conf`。

### agent 侧（临时）

给 agent 设置 `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER=1`，watcher 层会在入口处直接返回，跳过所有订阅（包括 `OPENCODE_EXPERIMENTAL_FILEWATCHER` 开启时对工作目录的监听）。代价是 `.git/HEAD` 变化不再触发 `vcs.branch.updated`，界面不会在分支切换后自动刷新。ACP / IM 场景不使用这些事件，可以放心使用；依赖文件监听事件的场景（桌面 / Web 应用、TUI）不建议长期使用。

---

## 后续

| 事项 | 说明 |
|------|------|
| 向上游反馈 | 向 parcel-bundler/watcher 提 issue，附上「最小复现」和「依赖侧」里的源码路径。这是治本的办法，但取决于上游 |
| 更强的隔离 | 如果将来出现探测覆盖不到的卡死，再考虑把 `@parcel/watcher` 的订阅放进 Worker 并加超时 |
| 合并上游代码时留意 | 上游 opencode 已经把条目级监听改为 `fs.watch`，只有递归目录才用 `@parcel/watcher` |

---

## 验证状态

已验证（2026-12-01）：

- 「根因分析 · 代码侧」列出的代码路径（行号、默认值、调用方式）已对照修复前的源码核对；「依赖侧」的路径已对照 `@parcel/watcher@2.5.1` 包内的原生源码核对。
- 「最小复现」第 1–3 节在 Docker 里用 Node 22 实际执行过，`@parcel/watcher@2.5.1` 与 `@parcel/watcher@2.6.0` 各跑了对照组和实验组。
- 修复在 Linux 容器里用仓库的真实代码和 Linux 原生 binding 验证过（Bun 1.3.13，linux-arm64，seccomp 让 `inotify_init` / `inotify_init1` 返回 `EMFILE`）：

  | 代码 | inotify | watcher 测试 | agent（`acp`） |
  |------|---------|--------------|----------------|
  | 修复前 | 可用 | 6 个全过 | `session/new` 1.5 秒返回 |
  | 修复前 | 耗尽 | 测试进程卡死，被 `timeout` 杀掉 | 输出 `watcher backend ... backend=inotify` 后，`session/new` 20 秒内无响应 |
  | 修复后 | 可用 | 11 过、1 跳过（耗尽用例） | `session/new` 1.5 秒返回 |
  | 修复后 | 耗尽 | 耗尽用例 0.5 秒通过；整个文件 31 秒跑完，不再卡死 | 输出 ERROR 日志后，`session/new` 1.4 秒返回 |

- `packages/core/test/filesystem/watcher.test.ts` 里「Watcher availability」的 5 个用例用假的原生监听器覆盖了禁用、正常订阅、订阅被拒绝、无订阅时不探测，不需要原生 binding。变异验证：去掉探测、只记日志不返回、对所有目录都探测、把其它错误也当成不可用，这四种改法都会让测试失败（最后一种只在 Linux 上测得到）。
- 「最小复现」第 4 节的命令按文档原样执行过。
- 「如何确认是这个问题」一节的统计脚本已在 Linux 容器里跑通。

未验证或只是推断：

- 用的是 seccomp 模拟的 `EMFILE`，不是真实配额耗尽的宿主机。
- agent 是在容器里从源码运行的（`bun run --conditions=browser src/index.ts acp`，与 `dev` 脚本一致），不是编译后的发布二进制。探测用的是运行时自带的 `fs.watch`，不经过 `@parcel/watcher` 的加载路径，预期在发布件上行为相同，但没有实测。
- 「局限」里列的三点没有构造场景验证。
- 环境侧的 sysctl 命令是标准用法，没有在目标宿主机上执行过。
- 没有向 parcel-bundler/watcher 提 issue。

---

## 相关文件

| 文件 | 说明 |
|------|------|
| `packages/core/src/filesystem/watcher.ts` | 文件监听服务，修复在这里 |
| `packages/core/test/filesystem/watcher.test.ts` | watcher 的测试，含默认跳过的耗尽用例 |
| `packages/opencode/test/cli/acp/inotify-exhausted.test.ts` | 默认跳过的 agent 端到端用例 |
| `packages/core/src/location-layer.ts` | watcher 层挂载的位置 |
| `packages/core/src/flag/flag.ts` | `OPENCODE_EXPERIMENTAL_FILEWATCHER` / `OPENCODE_EXPERIMENTAL_DISABLE_FILEWATCHER` 的默认值 |
| `packages/opencode/src/project/vcs.ts` | `.git/HEAD` 事件唯一的消费者 |
