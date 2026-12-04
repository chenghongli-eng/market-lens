# 开发与运行环境备忘

> 记录这台开发机上踩过的坑，以及换机器时需要重新准备的东西。

## 依赖

- **bun 装在 `~/.bun/bin`**，不在 PATH 里。新 shell 需要：
  ```bash
  export PATH="$HOME/.bun/bin:$PATH"
  ```
  项目是 Bun workspace，**npm 不支持 `workspace:*` 协议**，用 npm install 会直接失败。
- **Electron 二进制需要手动触发下载**（某些网络环境下 `bun install` 不会拉下来）：
  ```bash
  node node_modules/.bun/electron@*/node_modules/electron/install.js
  ```
- **启动 Electron 必须带 `--no-sandbox`**，否则窗口起不来。仓库里的 e2e 脚本都是这么传参的，
  手工启动也照做：`bun run dev` 起的桌面端，或直接跑 e2e。

## LongBridge CLI（用户自行安装，仓库不打包）

```bash
curl -sSL https://open.longbridge.com/longbridge/longbridge-terminal/install | sh
longbridge auth login
```

## 网络代理

本机直连 github.com:443 不通，需要走 clash 代理（`127.0.0.1:7897`，GNOME 系统代理同样是这个端口）：

```bash
export HTTPS_PROXY=http://127.0.0.1:7897 HTTP_PROXY=http://127.0.0.1:7897
git push origin main
```

不设这两个变量时 `git push` 会挂在 "Failed to connect to github.com port 443"。
桌面端主进程已内置系统代理自动探测（见 `apps/electron/src/main/` 的 proxy 处理），无需手动设置。

## npm 镜像噪音

本机 npm registry 指向 `registry.npmmirror.com`，因此 `bun install` 会把镜像 URL 写进 `bun.lock`
（可能产生上百行 diff）。

**不要直接提交这种 lock 改动**——它会把所有协作者强制到国内镜像。发现时先还原：

```bash
git checkout -- bun.lock
```

## 密钥与本地文件（已 gitignore，不要提交）

| 文件 | 内容 |
|---|---|
| `.env.local` | `MARKETLENS_MASSIVE_API_KEY`、可选的 `HTTPS_PROXY` / `HTTP_PROXY`；由 `apps/electron/src/main/loadEnv.ts` 加载 |
| `packages/longbridge-tools/src/testing/fixtures/*.json` | 从真实账户抓的持仓/资产/现金流快照，**含账户信息**，用 `src/testing/capture.sh` 重新生成 |
| `artifacts/`、`output/` | 本地评测与 e2e 产物 |

凭证本身走 Electron `safeStorage` 加密后存在主进程凭证库里，不落明文。
