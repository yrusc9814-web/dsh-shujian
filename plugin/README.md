# 书见 DSH 插件

这是一个可安装到 DSH 0.2.0-rc.2 的正式插件包。Step 1 的骨架保留：

- 侧栏出现「书见」入口，点击后在主内容区打开插件页面。
- 插件页面通过官方 `ctx.connection.rpc.call('/api', endpoint, payload, signal)` 与 Host 半通信。
- Host 半用 `connection.fetch.register` 在共享 `/api` 通道上挂精确 Fetch 路由：`shujian/ping`、`shujian/delay-ping`、`shujian/state`、`shujian/db`。
- 延时 ping 可被调用方取消，Host 侧观察 `signal-aborted`；插件卸载时释放所有在途等待。

Step 2 为每个 profile 接上自己的 SQLite：

- 数据在 `<profileContext.dir>/data/shujian/`，与插件安装目录分开。库文件是 `shujian.sqlite`，书籍原件、临时文件、封面分别在 `originals/`、`temp/`、`covers/`。
- 插件包内带 Prisma 6.19.3 的 Client、Windows 引擎和全部 29 项 migration。首次启用部署迁移并建立 owner（`externalKey = dsh-profile:owner`），之后启用复用同一个库和同一个 `User.id`。
- 初始化失败只记录错误，不删除、不重建已有数据库。禁用时断开 Prisma 连接，不删除数据。

它**不是**书见前端，也**不应**发展为第二套书见前端。真正的业务迁移以现有
`../frontend/index.html` 与 `../backend/` 为基础另行进行。

## 为什么不使用 `connection.rpc.handle`

rc.2 的 `connection.rpc.handle(channel, handler)` 在真实 web 组合里对第三方插件不可用：
其内部 `owner.effect(() => owner.webServer.register(route))` 会经 connection 插件自身的
shadow ctx 读 `webServer`，抛 `cannot get property "webServer" without inject`。官方单测能过，
是因为测试把 webServer provide 在根 Context 上。生产组合里没有第二处调用。

同一 `HostConnectionService` 上受支持的替代者是 `connection.fetch.register`（精确 Fetch 路由），
Phase 4 capability probe 已实测它可被第三方插件注册并端到端工作。本插件采用该路径，
浏览器侧仍走文档化的 `rpc.call` 契约，因此取消语义（`request.signal`）由 Connection 自己接管。

## 结构

```
plugin/
  package.json         # name/exports/dsh.bundle.patch + dsh.client{platform:web}
  cordis.patch.yml     # insert: id shujian -> @shujian/dsh-plugin
  index.js             # Host 半：fetch.register 路由 + 数据库生命周期
  db.js                # profile SQLite：迁移、owner、连接关闭
  client.js            # Client 半：main keyed panel + sidebar.panellist（临时 shell 页）
  vendor/              # Prisma 6.19.3 运行时、Windows 引擎、schema 与 29 项 migration
  README.md
```

## 打包

`vendor/` 不入库。打包前从本仓库已安装的 Prisma 6.19.3 复制运行时，不下载任何东西：

```sh
cd plugin
npm run stage-prisma    # 复制 Client、引擎、migrate CLI 与 29 项 migration 到 vendor/
npm pack                # 生成 shujian-dsh-plugin-0.1.0.tgz
```

## 安装

```sh
dsh plugin --profile <profile> add /abs/path/to/shujian-dsh-plugin-0.1.0.tgz
```

安装后 reconcile 会把 `@shujian/dsh-plugin` 追加进 profile 的 `dsh.profile.bundles`，
其中的 insert patch 挂载插件行，`dsh.client` 使其前端 bundle 加入浏览器 boot graph。

## 禁用 / 重新启用

禁用与启用写 profile 自身的用户层补丁（`profiles/<name>/cordis.patch.yml`）：

```yaml
- id: shujian
  disabled: true
```

禁用后：`/api/shujian/*` 路由返回 404，在途延时等待被释放；
重新启用后：重新注册一次，计数 `applyCount` 递增，`routesRegistered` 不重复累计。

## 生命周期日志

Host 半把 apply/dispose/routes-registered/delay-ping-settled 追加写入：

```
$DSH_HOME/shujian-plugin/lifecycle.jsonl
```

这是验证证据，不是产品数据。
