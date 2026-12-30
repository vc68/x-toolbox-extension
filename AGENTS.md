# AGENTS.md — 给 AI 维护者的说明

本仓库是一个 **Chrome / Chromium Manifest V3 浏览器扩展**（X 工具箱：一键「点赞 → 图片开原图 / 视频点下载」，自动切回当前标签页），无构建步骤，源码即产物。

## 目录

- `manifest.json`：扩展清单，**版本号在这里**；权限、host_permissions、content script、快捷键也在
- `sw.js`：Service Worker
- `content-x.js`：X / Twitter 页面主逻辑（点赞、按媒体类型分流、开原图/点下载、回跳、清理图片标签页标题乱码）
- `content-img.js`：图片标签页相关逻辑
- `popup.html` / `popup.js`：弹窗与设置
- `icon16/48/128.png`：图标
- `README.md`：功能、版本变更、回跳时机、快捷键、排查（改动前先读，里面记录了多个已修 bug 的原因）

## 本地加载 / 调试

1. 打开 `chrome://extensions`，开启「开发者模式」
2. 「加载已解压的扩展程序」选择仓库根目录
3. **重新加载后请刷新已打开的 X 页面**，否则旧页面里没有新的内容脚本
4. 改完在扩展页点「重新加载」

## 发版流程（发布 zip 安装包）

下载链接固定为：

```
https://github.com/vc68/x-toolbox-extension/releases/latest/download/x-toolbox-extension.zip
```

1. 修改 `manifest.json` 的 `version`
2. 提交并 push 到 `main`
3. 打包 zip：**根目录即 `manifest.json`**（排除 `.git/`、`.gitignore`），**文件名必须是 `x-toolbox-extension.zip`**
4. 发布 Release：
   ```bash
   gh release create v<版本> x-toolbox-extension.zip --repo vc68/x-toolbox-extension --title "v<版本>" --notes "更新说明"
   ```
5. 验证 `https://github.com/vc68/x-toolbox-extension/releases/latest/download/x-toolbox-extension.zip` 可下载且解压后根目录有 `manifest.json`

## 约束与注意

- 不要改仓库名、zip 文件名、`latest/download` 链接格式
- 没有自动化测试：改动后需在 X 实测：图片推文（单图 / 多图）、视频推文、引用推文、快捷键、回跳时机
- 1.6 起按媒体类型分流：图片推文开原图、视频推文点下载；1.6.1 修复了视频推文仍去点「原始图片」的问题，不要回退
- 回跳（自动切回原标签页）逻辑脆弱，修改前读 README 里 1.4 / 1.5 的修复记录
