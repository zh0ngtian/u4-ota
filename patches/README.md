# U4 的 OTA 源码补丁

在需要分发 U4 增量功能时，用 `sync` 检出目标 IPA 提交，编辑客户端，再用 `export-patch` 将 Git 二进制 diff 保存为 `patches/u4.patch`。补丁目前为空。已包含在 IPA 中的品牌、原生 OTA 设置和缓存隔离由 IPA 对应的 Git 提交提供。

可将移动端 JS、UI 资源和客户端共享代码放入补丁。需要改变原生指纹的修改随新 IPA 发布。用目标 IPA 的 `release.json` 和发布标签对应同一份已验证的补丁。
