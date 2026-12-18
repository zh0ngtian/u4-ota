# U4 iOS OTA

U4 是基于 T3 Code 的非官方 iOS 客户端。这里分发 U4 的 Expo Updates。签名前的 IPA 和安装说明在 [U4 IPA Releases](https://github.com/zh0ngtian/t3code/releases)，安装入口沿用 [SignOs 软件源](https://signos-source-aggregator.305301890.workers.dev/sources/yao.json)。

U4 的「设置 → 高级 → OTA 更新」选择「自定义服务器」。地址填 `https://u4-ota.305301890.workers.dev/v1/manifest`，通道填 `stable`（日常）或 `beta`（测试）。保存后完全退出并重开 U4。日常使用可开启自动检查，也可在同一页手动检查。

## 另一台 Mac

安装 Git、GitHub CLI、Python 3.11+，以及目标 T3 Code 提交的 `package.json` 声明的 Node 和 pnpm。首个基线声明 Node 26.14.0、pnpm 12.26.0。需要原生回归时使用对应 Xcode 和 CocoaPods。用本机 GitHub 授权访问 OTA 仓库。

```sh
gh auth login
gh auth setup-git
git clone https://github.com/zh0ngtian/u4-ota.git
cd u4-ota
git switch beta
npm ci
```

基线记录位于 [release-index](https://github.com/zh0ngtian/u4-ota/tree/release-index/releases/ipa)。准备隔离源代码，在该目录编辑客户端并用 `git diff --binary HEAD` 生成补丁。新文件先用 `git add -N <文件>` 登记。发布工具从 Git 提交读取补丁，所以先在 OTA 仓库提交 `patches/u4.patch`。

```sh
npm run ota -- prepare --ipa-tag u4-v2.6.2 --destination ../t3-u4-beta
# 在 ../t3-u4-beta 编辑客户端，再从 u4-ota 导出补丁
git -C ../t3-u4-beta diff --binary HEAD > patches/u4.patch
git add patches/u4.patch
git commit -m "feat: describe the U4 update"
```

## 构建与发布

```sh
# 本地验证指纹、回归测试、导出 bundle 和资源
npm run ota -- build --ipa-tag u4-v2.6.2 --channel beta

# 在 beta 上从干净源码重跑构建并发布
npm run ota -- publish --ipa-tag u4-v2.6.2 --channel beta

# 在 main 上发布已审核、提交的稳定补丁
git switch main
npm run ota -- publish --ipa-tag u4-v2.6.2 --channel stable

# 检查线上选版、已更新响应和每个资源
npm run ota -- verify-live --ipa-tag u4-v2.6.2 --channel stable
```

构建默认拉取隔离源码。可以用 `--source /path/to/clean-checkout` 指定检出目标提交的**可丢弃**源码目录。构建会校验 Node、pnpm 和锁文件，再在该目录安装锁定依赖、应用补丁。首次无补丁验收可在 beta 显式使用 `--baseline-smoke`。有补丁的发布使用普通命令。执行记录和失败诊断位于 `.work/`。

两个通道的活动记录按平台、原生指纹及 Embedded Update ID 隔离。发布脚本验证所有资源上传成功且匿名下载字节无误后，才切换对应条目。若资产已归档但索引推送失败，该版本仍不活跃。遇到远端改动时，检查新状态并重新构建。GitHub Raw CDN 与 Worker 目录缓存会延迟索引传播，用 `verify-live` 确认发布与回滚已经生效。

## 回滚

```sh
# 将 OTA_HISTORY_TAG 设为同一 IPA、同一通道内已归档的历史 OTA 标签
npm run ota -- rollback --ipa-tag u4-v2.6.2 --channel beta --to "$OTA_HISTORY_TAG"
npm run ota -- rollback --ipa-tag u4-v2.6.2 --channel beta --to embedded
npm run ota -- verify-live --ipa-tag u4-v2.6.2 --channel beta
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
