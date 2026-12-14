# PDF 伴读

在 DSH 左侧点「阅读台」，导入本地 PDF。新书库默认保存在 `~/.dsh/dsh-pdf-study`。已有书库沿用原位置。

点「阅读台目录」，填写绝对路径或以 `~/` 开头的路径。填入父目录时，插件会自动补上 `dsh-pdf-study`。保存后，PDF、书目、进度、划线批注和问答一起迁到新目录，原文件保留作备份。迁移时请选择空目录。若本机没有书目，也可以直接打开已同步的阅读台目录。

阅读记录显示上次页码。点击书目即可续读，重启 DSH 后仍可从记录打开。用顶部的「收起书目」展开阅读区域，右击书目并选择「重命名」，即可修改显示名称。阅读区支持滚轮和触控板连续滚动、方向键翻页，以及 Solarized 浅色、深色、Maid Atelier 深蓝和自定义阅读背景。在「阅读背景」中选择「Maid Atelier 深蓝」，PDF 会使用半透明蓝底和细金边。启用 Maid Atelier 深色皮肤时，透过页面可看到会话场景。

选中同一页的正文即可划线或写批注。顶部「批注」按页列出本书的标记，点击可跳回原文。标记保存在 DSH 本机，关闭后再次打开同一份 PDF 可继续查看。纯扫描件需要先做 OCR 才能选字标记。

在阅读台，划词点「问这段」或点「问本页」，会在原处打开「读书问答」并带入原文。点「发送」后使用 DSH 默认模型，回答流式显示，可基于同一本书的上下文继续追问。问答历史按书保存在本机，顶部「问答」可随时打开。已有主会话中的「PDF 阅读」页签仍可把选文加入该会话。扫描件需先做 OCR 才能引用文字。

## 安装

```bash
# 跟随最新发布
dsh plugin --profile desktop add https://github.com/16bh/dsh-pdf-study/releases/latest/download/dsh-pdf-study.tgz

# 锁定具体版本
dsh plugin --profile desktop add https://github.com/16bh/dsh-pdf-study/releases/download/v0.1.0/dsh-pdf-study.tgz
```

安装后启用插件并重启桌面端。

## 本地开发

宿主为 DSH Desktop 0.2.2-rc.5。本地链接安装前，在插件目录运行 `npm ci --ignore-scripts`，再执行 `dsh plugin --profile desktop add link:插件的绝对路径`。启用插件并重启桌面端。
