# U4 iOS OTA

U4 是基于 T3 Code 的非官方 iOS 客户端。这里分发 U4 的 Expo Updates。签名前的 IPA 和安装说明在 [U4 IPA Releases](https://github.com/zh0ngtian/t3code/releases)，安装入口沿用 [SignOs 软件源](https://signos-source-aggregator.305301890.workers.dev/sources/yao.json)。

U4 的「设置 → 高级 → OTA 更新」选择「自定义服务器」。地址填 `https://u4-ota.305301890.workers.dev/v1/manifest`，通道填 `stable`（日常）或 `beta`（测试）。保存后完全退出并重开 U4。日常使用可开启自动检查，也可在同一页手动检查。

## 初始化另一台 Mac

安装 Git、GitHub CLI 和带 npm 的 Node 24 或更新版本。在本机登录有仓库推送权限的 GitHub 帐号。需要登记新 IPA 的机器还需 Python 3.11+。原生回归使用对应的 Xcode 和 CocoaPods。

```sh
gh auth login --hostname github.com --git-protocol https
git clone https://github.com/zh0ngtian/u4-ota.git
cd u4-ota
git switch beta
npm run ota -- status
```

`status` 显示每个 IPA 的精确源码提交、指纹、Node 与 pnpm 版本，以及 stable 和 beta 分发状态。`--history` 从 Git 的分发历史列出曾经启用的标签，`--json` 提供机器可读结果。基线记录来自 [release-index](https://github.com/zh0ngtian/u4-ota/tree/release-index/releases/ipa)。

后续命令使用目标 IPA 锁定的 Node 和 pnpm。以 `u4-v2.6.2` 为例，已有 `26.14.0` 和 `12.26.0` 可直接运行 `init`，也可用 npm 从公开注册表启动包含这两个版本的临时 shell。

```sh
npm exec --yes --package=node@26.14.0 --package=pnpm@12.26.0 -- sh
U4_IPA_TAG=u4-v2.6.2
npm run ota -- init --ipa-tag "$U4_IPA_TAG"
```

`init` 核对工具版本和本机 GitHub 登录状态，并在当前克隆中设置 GitHub CLI 凭证助手。`sync` 按目标 IPA 锁文件安装开发依赖，Worker 部署工具按下方运维命令安装。按需在克隆中设置自己的 `git config --local user.name` 和 `git config --local user.email`。两台 Mac 均从 GitHub 和公开注册表取得源码和依赖，使用自己的本机授权。

## 同步基线和编辑补丁

```sh
npm run ota -- sync --ipa-tag "$U4_IPA_TAG"
npm run ota -- apply-patch --ipa-tag "$U4_IPA_TAG"
# 在 .work/sources/$U4_IPA_TAG 中编辑客户端
npm run ota -- export-patch --ipa-tag "$U4_IPA_TAG"
npm run ota -- check --ipa-tag "$U4_IPA_TAG"
git add patches/u4.patch
git commit -m "feat: describe the U4 update"
```

`sync` 检出目标 IPA 的精确提交并安装锁定依赖。默认源码目录为 `.work/sources/<IPA 标签>`，可用 `--destination` 新建到其他位置，再用 `--source` 指向该目录。源码下载或依赖安装中断后可重跑同一条命令，检出完成的干净基线会被复用。`apply-patch` 应用当前 OTA 分支已提交的补丁，也可用 `--from` 读取指定 Git 标签或引用下的补丁。`export-patch` 把编辑目录中已修改和新增的允许文件导出为 `patches/u4.patch`，保留源码目录原有的暂存状态。`check` 在干净源码上读取刚导出的补丁，应用前后都重新计算 iOS 指纹。构建和发布读取已提交的补丁。

## 构建与发布

```sh
# 本地验证指纹、回归测试、导出 bundle 和资源
npm run ota -- build --ipa-tag "$U4_IPA_TAG" --channel beta

# 在 beta 上从干净源码重跑构建并发布
npm run ota -- publish --ipa-tag "$U4_IPA_TAG" --channel beta

# 检查线上选版、已更新响应和每个资源
npm run ota -- verify-live --ipa-tag "$U4_IPA_TAG" --channel beta
```

构建和检查默认拉取隔离源码。可以用 `--source /path/to/clean-checkout` 指定检出目标提交的**可丢弃**源码目录。工具会核对 Node、pnpm 和锁文件，再在该目录安装锁定依赖、应用补丁。首次无补丁验收可在 beta 显式使用 `--baseline-smoke`。有补丁的发布使用普通命令。执行记录和失败诊断位于 `.work/`。

两个通道的活动记录按平台、原生指纹及 Embedded Update ID 隔离。发布脚本验证所有资源上传成功且匿名下载字节无误后，才切换对应条目。若资产已归档但索引推送失败，该版本仍不活跃。遇到远端改动时，检查新状态并重新构建。GitHub Raw CDN 与 Worker 目录缓存会延迟索引传播，用 `verify-live` 确认发布与回滚已经生效。

## 将 beta 提升到 stable

先通过 `status --history` 选择同一 IPA 下曾启用、有自定义补丁的 beta 标签，并验收该版本。将审核过的同一份 `patches/u4.patch` 提交到 `main`，再用显式的 beta 标签提升。`--dry-run` 可以先验证候选。提升重新检查目标 IPA 的指纹和全部归档资源的 SHA-256，生成新的 stable Manifest 和收据，直接复用该 beta 的 Hermes 包和资源 URL。

```sh
# 将 U4_OTA_BETA_TAG 设为已验收的 beta 发布标签
git fetch --tags origin
git switch main
git restore --source "$U4_OTA_BETA_TAG" -- patches/u4.patch
git diff -- patches/u4.patch
# 审核通过后提交，若 main 已有完全相同的补丁则直接提升
git add patches/u4.patch
git commit -m "release: approve the verified U4 beta patch"
npm run ota -- promote --ipa-tag "$U4_IPA_TAG" --from "$U4_OTA_BETA_TAG" --dry-run
npm run ota -- promote --ipa-tag "$U4_IPA_TAG" --from "$U4_OTA_BETA_TAG"
npm run ota -- verify-live --ipa-tag "$U4_IPA_TAG" --channel stable
```

提升完成后保留被 stable 引用的 beta 归档。每周对新 IPA 适配已发布稳定补丁，继续使用下方的稳定构建命令。

## 回滚

```sh
# 将 U4_OTA_HISTORY_TAG 设为同一 IPA、同一通道内已归档的历史 OTA 标签
npm run ota -- rollback --ipa-tag "$U4_IPA_TAG" --channel beta --to "$U4_OTA_HISTORY_TAG"
npm run ota -- rollback --ipa-tag "$U4_IPA_TAG" --channel beta --to embedded
npm run ota -- verify-live --ipa-tag "$U4_IPA_TAG" --channel beta
```

回滚只切换指定 IPA 和通道。恢复历史 OTA 时发布较新的 Manifest 并复用已验证的原始文件。恢复内置版时 Worker 给出 Expo 回滚指令。若回滚的记录正是每周稳定维护基准，历史回滚改用该历史补丁，内置回滚暂停该稳定基准的每周自动发布。

## 每周 IPA 发布之后

原任务继续从上游 rebase、构建并发布 IPA，在 SignOs 核验通过后，在隔离的 OTA `main` 克隆中登记本轮基线。以下变量由本轮 IPA 发布步骤提供。

```sh
npm run ota -- record-ipa --ipa-tag "$IPA_TAG" --source "$IPA_SOURCE" \
  --upstream "$UPSTREAM_SHA" --ipa "$VERIFIED_IPA"
npm run --silent ota -- stable-patch
```

稳定标签为空就结束 OTA 阶段。有标签时从该标签读取 `patches/u4.patch`，在目标 IPA 的隔离源码中验证或做兼容性适配。Git 三方应用可以解决结构变动，人工处理需遵守 [AGENTS.md](AGENTS.md) 并按原行为验证。将适配后的 diff 提交到 OTA 克隆的本地 `main`，再从干净源码发布。脚本将已验证的 `main` 和对应分发指针一起推送。

```sh
npm run ota -- publish --ipa-tag "$IPA_TAG" --channel stable --stable-base "$STABLE_PATCH_TAG"
npm run ota -- verify-live --ipa-tag "$IPA_TAG" --channel stable
```

必须使用真实 IPA 的指纹。若不匹配，查看 `.work/` 中的 `fingerprint-diff-*.json`，两台 Mac 对照变动的原生输入、依赖树和公开构建配置。保留已成功发布的 IPA，记录 OTA 阶段和冲突文件，恢复后重试该阶段。

## Worker 运维

```sh
npm ci
npm test
npm run deploy -- --dry-run
# 首次授权或授权过期时在本机运行
CLOUDFLARE_AUTH_USE_KEYRING=true npx wrangler auth create u4-ota \
  --scopes account:read user:read workers_scripts:write
# U4_CLOUDFLARE_ACCOUNT_ID 为既有 SignOs 所在账户的 ID
CLOUDFLARE_AUTH_USE_KEYRING=true CLOUDFLARE_ACCOUNT_ID="$U4_CLOUDFLARE_ACCOUNT_ID" \
  npm run deploy -- --profile u4-ota
```

首次部署需要同一账户的 Workers 产品级 Admin 权限。后续可以使用限定到 `u4-ota` 的 Editor 权限。仅 Worker 代码有变动时部署，日常 beta、stable 和回滚都通过 GitHub。Wrangler OAuth 保存在本机钥匙串。Worker 从 GitHub 读取缓存的索引和不可变 Manifest，客户端直接从 GitHub Releases 下载资源。
