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

修复的做法：在 Linux 上每次订阅之前，先按 `@parcel/watcher` 启动 inotify 后端时的顺序调用一遍 `pipe2` 和 `inotify_init1` 并立即释放；任何一步失败就跳过这次订阅并记录错误日志，agent 照常启动。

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
- `InotifyBackend::start()`（`src/linux/InotifyBackend.cc`）的顺序是 `pipe2` → `inotify_init1` → `notifyStarted()` → 事件循环。前两步任何一步失败，异常都会先抛出，后端线程进入 `Backend::handleError()`，而它从不发出"已启动"信号。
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

- 原生监听器被抽成一个可注入的服务 `Watcher.Native`（只有 `subscribe` 一个方法），默认实现 `Watcher.nativeLayer` 仍然使用 `@parcel/watcher`。订阅本身的行为不变，测试可以把它替换掉。
- 每次 `subscribe` 之前，Linux 上会先做一次探测：通过 Bun FFI 调 libc，按 `InotifyBackend::start()` 的顺序和参数调用 `pipe2(O_CLOEXEC | O_NONBLOCK)` 和 `inotify_init1(IN_NONBLOCK | IN_CLOEXEC)`，随后立即关闭打开的描述符。它只是借用资源随即归还，不保留任何 inotify 实例，agent 进程占用的 inotify 实例数与修复前相同（Linux 容器里实测：修复前 2 个，新方案 2 个；已提交的初版是 3 个）。
- 任何一步失败，`subscribe` 都以一个写明调用名、错误码和原因的错误拒绝，watcher 层走原有的失败路径：输出一条 ERROR 日志（`failed to subscribe`），放弃这个目录的订阅，照常完成初始化。覆盖的失败包括配额耗尽（`EMFILE`）、进程或系统的文件描述符耗尽（`EMFILE` / `ENFILE`）、内存不足（`ENOMEM`）、被沙箱策略拒绝（`EPERM`）、内核不提供（`ENOSYS`）。
- libc 只按 soname 加载当前这一个（musl 产物用 `libc.musl-<arch>.so.1`，其余用 `libc.so.6`，和选用原生 binding 的规则相同），不逐个尝试：Bun 的 `dlopen` 在按名字找不到库时，会退而加载当前工作目录下的同名文件，而工作目录是不可信的项目目录。
- 探测发生在每一次订阅之前，所以同一进程里后来的 location（`opencode serve`、桌面应用、TUI 打开新项目），以及 `@parcel/watcher` 的后端被回收之后再次订阅、需要重新启动它的情况，都在保护范围内。取消订阅不在其内，见「局限」第 6 条。

修复后在耗尽环境里的日志（摘自 Linux 容器里的实际运行，目录换成了占位符，调用栈有省略）：

```
level=ERROR run=3fa044e0 message="failed to subscribe" directory=<工作目录>/.git cause="Error: inotify_init1 failed with EMFILE: this user's inotify instances or the process' file descriptors are exhausted (see fs.inotify.max_user_instances)\n    at <anonymous> (…)"
```

代价：这台主机上的文件监听不可用，`vcs.branch.updated` 不再发布，界面不会在分支切换后自动刷新。`edit` / `write` / `apply_patch` 自己发布 `Watcher.Event.Updated`，不受影响。宿主机上限调大之后，之后新建的 location 会自动恢复监听；已经建好的 location 不会。

为什么不把订阅放进 Worker：实测 Worker 隔离可行（主线程不再被阻塞，进程也能正常退出），但卡死的 worker 线程无法回收（`terminate()` 永不返回），每次失败都会泄漏一个线程，并且要改动事件通路。这里的根因是一条确定的代码路径，可以用同样的系统调用提前发现，所以选择了改动小得多的探测方案。

为什么探测不借道 `fs.watch`（初版的做法，提交 `546d6129e`；合并前的代码审查发现了下面的缺陷，于是替换）：

- Bun 和 Node 22 的 `fs.watch` 在进程内共用一个 inotify 实例，并且从不释放。用它探测，每个 agent 进程都会多占一个实例直到退出。
- 宿主机只剩最后一个配额时，探测会先占住它，`@parcel/watcher` 随后的初始化反而失败并卡死。这种情况在修复前本来能正常工作。
- 进程里只要调用过一次 `fs.watch`，之后的探测就不再触发 `inotify_init1`，形同虚设。
- 它报出的错误码不可靠：Bun 1.3.13 把 `inotify_add_watch` 的 `ENOSPC` 报成 `EINVAL`，把其它初始化错误统一报成 `ENOMEM`。
- 它只触发 `inotify_init1`，看不到后端先建的那对管道：进程只剩 2 个文件描述符时探测通过，随后仍然卡死。

维护时注意：`watcher()` 里 `require` 原生 binding 用的名字必须保持为编译期常量表达式。打包器靠它找到 binding 并嵌进可执行文件；一旦改成运行时才能确定的值，编译产物里就没有这个 binding，`watcher()` 返回空，watcher 层一声不响地跳过所有订阅。源码运行和单元测试都发现不了，只有编译后的二进制能发现（推送前复查时实际踩到过一次）。

### 局限

1. 探测与 `@parcel/watcher` 自己调用 `pipe2` / `inotify_init1` 之间有一个极小的跨进程竞争窗口：如果恰好在这两步之间配额被别的进程占满，仍然会卡死。
2. 探测要用 Bun FFI 按 soname 加载 libc（`libc.so.6`，或 musl 的 `libc.musl-<arch>.so.1`）。加载不到时（例如换了运行时）无法探测，这时同样放弃订阅并输出 ERROR 日志，日志里带加载失败的原因。也就是说，这种主机上文件监听会被关掉，而不是带着未经探测的订阅去冒险。
3. 探测是偏保守的。`@parcel/watcher` 在一个进程里只建一个 inotify 实例，之后的订阅都复用它；探测却每次都试。如果本进程的第一次订阅正好用掉了宿主机的最后一个配额，同一进程里后续 location 的订阅会因为探测失败被放弃，尽管 `@parcel/watcher` 本来可以复用已有的实例。这只发生在配额刚好用满的主机上，调大上限之后新建的 location 自动恢复。
4. 进程剩余的文件描述符很少时：少于 3 个由探测发现并放弃订阅；剩 3–4 个时探测能通过（借三个还三个），但 `@parcel/watcher` 启动后遍历目录还要再打开描述符，订阅会以它自己报的错误失败并记录日志。两种情况都不会卡死。
5. 作用域在订阅完成之前就关闭时，还没解析完的原生订阅不会被取消。这是原有问题，与卡死无关；上游 opencode 已经用 `Effect.onInterrupt` 修了。
6. 取消订阅不受探测保护。`@parcel/watcher` 的后端线程因为读写错误退出之后，`unsubscribe()` 会在调用它的线程上重新创建后端；如果此时配额已经耗尽，关闭 location 时的清理仍然会卡死。这是修复前就有的路径，要“后端出错”和“配额耗尽”同时发生才会触发，本次没有处理。

---

## 如何确认是这个问题

1. agent 日志：修复前停在 `watcher backend ... backend=inotify`；修复后在这条日志之后多了一条 `failed to subscribe`，`cause` 里写明 `inotify_init1 failed with EMFILE`，并且 agent 正常启动。
2. 在宿主机上统计各用户已占用的 inotify 实例数。如果 agent 运行用户的 `instances` 已经等于 `max_user_instances`，即可确认。agent 进程自己通常持有 2 个实例：文件搜索索引（`@ff-labs/fff`）一个，文件监听（`@parcel/watcher`）一个：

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

- `packages/core/test/filesystem/watcher.test.ts`：耗尽时订阅以错误结束并记录上述日志，而不是卡死。
- `packages/opencode/test/cli/acp/inotify-exhausted.test.ts`：耗尽时真实的 agent 进程对 git 仓库的 `session/new` 照常返回。

在仓库根目录执行（`seccomp-inotify-emfile.json` 取自上文，不要提交；容器里需要能联网安装依赖，实测约 2 分钟，取决于网络）：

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

预期两个用例都是 `(pass)`。两个对照：把 `packages/core/src/filesystem/watcher.ts` 换回修复前的版本后单独跑第二个用例，它会以 `TimeoutError` 失败，因为 agent 卡在了 `session/new` 上；把修复里的探测去掉后跑第一个用例，测试进程会卡住（`inotify_init1` 的原生调用不返回，测试自己的超时也触发不了）。

`-t exhausted` 不能省：这个文件里还有需要原生 binding 的用例要做真实的订阅，在 inotify 不可用的容器里会失败，其中一个会让测试进程卡住。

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
| 订阅泄漏 | 订阅完成之前作用域就关闭时，原生订阅不会被取消（见「局限」第 5 条）。可以按上游的做法，在订阅被中断时等挂起的 Promise 解析后再 `unsubscribe` |
| 更强的隔离 | 如果将来出现探测覆盖不到的卡死（例如「局限」第 1 条的竞争窗口、第 6 条的 `unsubscribe`），再考虑把 `@parcel/watcher` 的调用放进 Worker 并加超时 |
| 合并上游代码时留意 | 上游 opencode 已经把条目级监听改为 `fs.watch`，只有递归目录才用 `@parcel/watcher`；那种做法下默认路径根本不会调用 `@parcel/watcher`。本次没有采用它，因为这里无法验证 Windows 上 `fs.watch` 的行为 |

---

## 验证状态

已验证（2026-12-01，Linux 容器；除特别说明外，用的都是仓库的真实代码和 Linux 原生 binding）：

- 「根因分析 · 代码侧」列出的代码路径（行号、默认值、调用方式）已对照修复前的源码核对；「依赖侧」的路径已对照 `@parcel/watcher@2.5.1` 包内的原生源码核对。
- 「最小复现」第 1–3 节在 Docker 里用 Node 22 实际执行过，`@parcel/watcher@2.5.1` 与 `@parcel/watcher@2.6.0` 各跑了对照组和实验组。
- 修复后的 agent：以 `acp` 模式启动、对 git 仓库执行 `session/new`。从源码运行的结果如下，Bun 1.3.13 和 1.4.5 相同：

  | 环境 | 修复前 | 修复后 |
  |------|--------|--------|
  | inotify 可用 | 3 秒内返回，占用 2 个实例 | 3 秒内返回，占用 2 个实例 |
  | `inotify_init1` 返回 `EMFILE`（seccomp，内核强制） | 20 秒内无响应 | 输出 ERROR 日志，3 秒内返回 |
  | `inotify_init1` 返回 `EPERM`（seccomp，内核强制，相当于被沙箱拒绝） | 20 秒内无响应 | 输出 ERROR 日志，3 秒内返回 |
  | 配额剩 3 个（模拟） | 3 秒内返回 | 3 秒内返回 |
  | 配额剩 2 个（模拟，刚好够用） | 3 秒内返回 | 3 秒内返回 |
  | 配额剩 1 个（模拟） | 20 秒内无响应 | 输出 ERROR 日志，3 秒内返回，只占用搜索索引那 1 个实例 |
  | 配额耗尽（模拟） | 20 秒内无响应 | 输出 ERROR 日志，3 秒内返回 |

  Bun 1.4.5 的 linux-amd64（在 arm64 机器上模拟运行）下，inotify 可用、`EMFILE`、`EPERM` 三种环境的结果相同，只是模拟运行较慢，每次要 6 秒以上。用仓库的构建脚本在本机编出的 linux-arm64 二进制（`bun run script/build.ts --single --skip-embed-web-ui`）在上述环境中除“配额剩 3 个”之外的六种里，结果也与表中「修复后」一列相同，文件监听在可用时正常启动（agent 持有 2 个实例）。

- 探测本身：glibc 和 musl（alpine 镜像）上各连续调用 2000 次，inotify 可用、`EMFILE`、`EPERM` 三种情况下都不遗留文件描述符或 inotify 实例。
- libc 的名字：最终代码按构建目标选 soname，这一段在 alpine 上把源码原样提取出来验证过（musl 产物和源码运行两种取值都试了）。审查时提过一个隐患——Bun 的 `dlopen` 在按名字找不到库时会退而加载工作目录下的同名文件。在 alpine 和 glibc 容器里把带构造函数的假 `libc.so.6` 放进工作目录后运行探测，假库都没有被加载；alpine 上即使直接用 `libc.so.6` 也解析到了真正的 libc，所以这个隐患在 alpine 上并没有复现，改法属于稳妥起见。
- 进程剩余的文件描述符（真实的内核上限：先把描述符用到只剩 N 个，再通过原生监听器订阅一个目录）：

  | 剩余 | 修复前 | 已提交的初版 | 修复后 |
  |------|--------|--------------|--------|
  | 6 个及以上 | 正常订阅 | 正常订阅 | 正常订阅 |
  | 5 个 | `@parcel/watcher` 报 `Too many open files`，订阅失败 | 正常订阅 | 正常订阅 |
  | 4 个 | `@parcel/watcher` 报 `Too many open files`，订阅失败 | 同左 | 同左 |
  | 3 个 | 卡死 | `@parcel/watcher` 报 `Too many open files`，订阅失败 | 同左 |
  | 2 个 | 卡死 | 卡死 | 探测报 `inotify_init1 failed with EMFILE`，订阅被拒绝 |
  | 1 个 | 卡死 | 订阅被拒绝 | 探测报 `pipe2 failed with EMFILE`，订阅被拒绝 |
  | 0 个 | 卡死 | 订阅被拒绝 | 探测报 `pipe2 failed with EMFILE`，订阅被拒绝 |

  “订阅失败”和“订阅被拒绝”都不会卡死：前者是 `@parcel/watcher` 在后端启动之后自己报的错，后者是探测拦下的。修复前至少要剩 6 个才能订阅，修复后剩 5 个就可以；表里没有哪一行是修复前能正常订阅、修复后反而不能的。
- 同一进程先后打开两个 location、其间配额被别的进程用完：第二个 location 的订阅被探测拒绝，不卡死。
- `packages/core/test/filesystem/watcher.test.ts`：Linux 上整个文件 19 过、1 跳过（耗尽用例，需要上面的大门控变量）；macOS 上 14 过、5 跳过、1 个失败。
- Windows 11（x64，Bun 1.3.13）：`packages/core/test/filesystem/watcher.test.ts` 与 `test/npm.test.ts` 一起 19 过、6 跳过（Linux 专属的用例，以及要求原生 binding 的符号链接用例）、0 失败；`packages/core` 的类型检查通过；用仓库的构建脚本在本机编出的 windows-x64 二进制能启动，ACP 端到端里日志显示 `watcher backend ... backend=windows`，`session/new` 正常返回。跳过的是耗尽用例和只在 Linux 上运行的 4 个；失败的 `Watcher > publishes .git/HEAD events` 是修复前就有的平台差异（macOS 上期望 `change` 实得 `add`）。`Watcher subscriptions` 下的用例用假的原生监听器覆盖了禁用、正常订阅、订阅被拒绝时的日志（它们要求原生 binding 存在，但不做真实订阅）；`Watcher.makeNativeLayer` 下的两个用例不需要 binding，覆盖了探测失败和无法探测时的拒绝。
- 变异验证：下面这些改法都会让测试失败——不探测、忽略探测结果、只探测一次、四种错误的错误说明（只在 Linux 上测得到）、无法探测时放行、丢掉无法探测的原因、把原生订阅挪到 effect 之外（那个被拒绝的 Promise 会让用例失败）、去掉禁用开关的判断、探测里去掉 `pipe2`（Linux）、探测后不关闭描述符（Linux）。有两个改法没有测试覆盖：超时之后取消迟到的订阅（要等满 10 秒）；musl 产物也去加载 `libc.so.6`（只有 musl 主机才测得到，下文是在 alpine 上手工验证的）。
- 「局限」第 1 条和第 3 条各用模拟配额复现过：「最小复现」第 4 节的命令按文档原样执行过；「如何确认」一节的统计脚本在 Linux 容器里跑通。

未验证或只是推断：

- 配额边界用的是 `LD_PRELOAD` 模拟：让进程内每一次 `inotify_init1` 都按剩余配额判定。失败本身另由 seccomp 在内核层面强制过，但没有在真实配额耗尽的宿主机上跑过。
- linux-amd64 是在 arm64 机器上模拟运行的，不是真实的 x86 机器。
- musl 只验证了探测本身：把探测的源码原样提取出来，在 alpine 镜像里用 Bun 1.4.5 运行。没有在 musl 环境里运行整个 agent，也没有验证 musl 版的发布二进制；工作目录假库那项检查也只做过 linux-arm64。
- 编译后的二进制是本机用构建脚本编出来的 linux-arm64 版本，不是 CI 产出的发布件；linux-amd64 的二进制没有验证。
- macOS 和 Windows 不走 inotify 后端，探测不会执行。macOS 上 watcher 测试与修复前一致。Windows 上跑的是 Windows 11 x64（见上），没有在 Windows 10 上跑过；错误说明的用例只在 Linux 上断言具体的 errno 名字，另外两个拒绝订阅的用例按当前平台构造期望的消息，所以在 Windows 上也通过。
- 「局限」第 2 条（libc 无法加载）只验证了错误和日志里的原因（用一个不存在的库名触发），没有在真实的 Linux 主机上遇到过这种情形。
- 「局限」第 4 条里剩 3–4 个描述符的情况只在 glibc 上验证过。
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
