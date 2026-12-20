# alicesw-novel-downloader

专为新版 **爱丽丝书屋（`alicesw.com`）** 打造的轻量级单站油猴脚本，零构建、零外部依赖，导出阅读器友好的 **TXT** 文件，方便导入 **Readest** 等阅读器自动识别分章并转换为 EPUB。

> 参考项目：[404-novel-project/novel-downloader](https://github.com/404-novel-project/novel-downloader)

## 特性

- **单文件零构建**：直接维护一个 [`alicesw-novel-downloader.user.js`](./alicesw-novel-downloader.user.js)，无外部依赖。
- **适配新版 Next.js 架构**：支持 SPA 路由切换（`pushState` / `replaceState` / `popstate`），仅在书籍详情/目录页（`/books/<bookNo>` 与 `/books/id/<bookId>`）显示悬浮按钮，不打扰正文阅读。
- **阅读器友好 TXT 排版**：
  - 顶部包含书名、作者、分类（如有）、来源链接、章节范围与简介。
  - 多分卷书籍自动插入分卷标题。
  - 保留已有章节号标题（如 `第1章`、`序章`、`番外` 等），无前缀章节自动补齐 `第N章 `，便于 **Readest** 自动分章转 EPUB。
  - 自动清理零宽字符、规范换行与段落空行，移除重复的首行标题。
  - 文件名默认 `书名 - 作者.txt`（区间下载时自动附加 ` (起-止章)`）。
- **轻量悬浮面板（Shadow DOM 隔离）**：
  - 支持深色/浅色主题自适应。
  - 支持全本 / 指定章节范围下载。
  - 支持并发数（`1–3`，默认 `2`）与请求间隔（`0–5000ms`，默认 `800ms`）调节。
  - 支持暂停/继续、取消、失败章节查看与单独重试，支持随时导出已成功下载的章节。
  - 纯内存态管理，不占用浏览器本地存储（`localStorage` / `IndexedDB`）。
- **遵循站点正常访问方式**：
  - 通过公开目录接口（含页面 DOM 兜底）获取书籍信息与章节列表。
  - 通过当前浏览器会话的同源隐藏 `iframe` 打开官方阅读页等待自然渲染正文；无权或付费章节会按站点提示跳过。

## 安装

1. 在浏览器中安装任一用户脚本管理器：
   - [Tampermonkey（油猴）](https://www.tampermonkey.net/)
   - [Violentmonkey（暴力猴）](https://violentmonkey.github.io/)
   - [ScriptCat（脚本猫）](https://docs.scriptcat.org/)
2. 打开脚本文件并安装：
   - 直接点击 GitHub Raw 链接一键安装到油猴：
     https://raw.githubusercontent.com/Jenision/alicesw-novel-downloader/main/alicesw-novel-downloader.user.js
   - 或者在脚本管理器中选择「新建脚本」，将 `alicesw-novel-downloader.user.js` 的内容完整粘贴并保存。

## 使用方法

1. 打开任意爱丽丝书屋书籍详情页（例如 `https://www.alicesw.com/books/413012`）。
2. 点击右下角的 **「下载 TXT」** 悬浮按钮（也可从油猴扩展菜单点击「打开小说下载面板」）。
3. 面板打开后会自动加载书籍信息与章节目录（平时浏览书籍页不会主动发请求）。
4. 按需设置章节范围、并发数与请求间隔，点击 **「开始下载」**。
5. 下载完成后点击 **「导出 TXT」** 即可保存文件。

### Readest 导入小贴士

将导出的 `.txt` 文件直接拖入 **Readest** 即可自动识别章节标题（`第N章` / `序章` / `番外` 等）并生成目录或转换为 EPUB。

## 常见问题

- **为什么下载速度不是特别快？**
  为了避免对站点造成压力或触发限流，默认使用温和并发（`2`）与 `800ms` 请求间隔，且每章通过同源官方阅读页自然渲染完成。你可在面板中适当调整参数。
- **为什么某些章节失败并提示无权阅读或暂不可用？**
  脚本复用你当前浏览器登录状态，不绕过任何付费或访问权限限制；若遇需登录或未解锁章节，会标记为不可重试的失败并跳过，不影响其余章节导出。
- **刷新页面后进度会保留吗？**
  不会。按轻量化设计仅使用内存状态，不占用浏览器本地存储；追更长篇时可直接使用面板中的「下载章节范围」功能只下载新章节。

## 致谢与许可

- 参考了 [404-novel-project/novel-downloader](https://github.com/404-novel-project/novel-downloader) 的新版站点目录解析与同源页面渲染思路。
- 本项目基于 [MIT License](./LICENSE) 开源，仅供个人学习与合理备份使用，请尊重作者与站点权益。
