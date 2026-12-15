# 音乐库逐字歌词

这里做的是音频和已有 LRC 原文的强制对齐。音频只在执行脚本的机器上解码。逐字时间轴单独保存在 `config/music-timings.json`，不会改动原歌词、译文、音频和下载内容。

## 日常使用

在项目根目录运行以下命令。第一条仅查看待处理歌曲，第二条只处理新增歌曲和音源地址或歌词已变化的歌曲。

```powershell
npm run lyrics:align
npm run lyrics:align -- --write
```

脚本默认从现有图床下载待处理音频到临时目录，完成后清理。已处理的歌曲按 ID 和音源地址、原 LRC 的 SHA-256 校验值跳过。若在同一地址直接覆盖音频，手动指定 ID 重新对齐。可以对本地文件运行，也可以让脚本下载当前音源。

```powershell
npm run lyrics:align -- --write --song "歌曲 ID" --audio "D:\Music\录音.m4a"
npm run lyrics:align -- --write --song "歌曲 ID" --language yue
```

自动模式按中文普通话、日文假名、韩文音节和英文单词处理。粤语与普通话的书面文字容易混淆，粤语使用 `--language yue`。同一行的中文翻译用两个空格分隔，或另起一行使用相同的时间戳。纯文本和缺少歌词的歌曲仍然可以发布，补好带时间的 LRC 后再运行脚本。

本地运行 `npm run dev`，从音乐页检查主歌、快唱、副歌和尾音。生成的 JSON 按句排列，键为 LRC 原始毫秒时间，值为按原文顺序排列的字词数组，每项记录 UTF-16 长度、起点毫秒和终点毫秒。需要回退的句子可以从 JSON 中移除。运行 `npm run build` 验证后再提交时间轴文件。脚本不会自动提交或部署。

## 初次准备

本次试听机器已配置。换机器时使用 Node.js 22.22 以上、Python 3.12 和 uv，在项目根目录执行以下 PowerShell 命令。

```powershell
uv venv --python 3.12 uploads/lyric-lab/.venv
uv pip install --python uploads/lyric-lab/.venv -r scripts/lyrics/requirements.txt
curl.exe -fL https://huggingface.co/xycld/lyric-align-mms-fa/resolve/main/mms_fa_uint8.onnx -o uploads/lyric-lab/mms.onnx
```

也可以用环境变量 `LYRIC_PYTHON` 和 `LYRIC_MODEL` 分别指定 Python 可执行文件和模型的绝对路径。脚本会检查模型校验值。模型来自 Meta MMS_FA，由 [xycld 转换为 ONNX](https://huggingface.co/xycld/lyric-align-mms-fa)，权重采用 [CC BY-NC 4.0](https://creativecommons.org/licenses/by-nc/4.0/) 许可。模型、虚拟环境和原始音频不进入仓库。

遇到明显错版或时间漂移时，可以先核对录音再单独校正。时间轴中只填数字的行表示校正后的句首毫秒，该句仍然逐行显示。

## 上传后自动处理

当前音乐管理页已能读取音频内嵌歌词或导入 LRC，上传音频和封面后提交 `config/music.json`。静态构建会匹配已生成的时间轴并为每份数据输出单独的 JSON。播放器只请求当前歌曲的文件，文件缺失、请求失败、音源地址变化或歌词改动时保留原 LRC。

GitHub Actions 的 `Music lyric alignment` 在 main 分支的 `config/music.json` 变化时启动，也可以手动运行。没有待处理歌曲时只运行检查步骤。只有“纯音乐，请欣赏”等提示语的歌曲会跳过，已有时间轴仍保留。

待处理歌曲按时长分给最多 4 台运行器。每台使用相同的歌单版本，按可用 CPU 数分配最多 8 个推理线程，逐首保存结果。分组结束后统一提交，每次只写回 `config/music-timings.json`。计算期间新增歌曲会由下一轮处理。已经删除、换源、改过歌词或手动校正过时间轴的曲目会在合并时跳过。推送遇到并发提交时，最多尝试 3 次，每次都重新核对最新版本。

单曲失败时其他歌曲的成功结果仍会合并，失败的任务会标红。修复音源或歌词后可重新启动一次工作流，默认只补缺失或过期的时间轴。手动运行时勾选“只读测速”可用歌单末尾 10 首测试并行对齐，忽略已有时间轴，跳过缺少同步歌词和仅含纯音乐提示的曲目，不向仓库写入结果。

本地可运行 `node scripts/align-lyrics.mjs --plan` 查看分组，运行 `node --test scripts/lyrics/*.test.mjs` 检查分组、增量合并和时间轴插值。

另一种方案是在站长电脑上运行本地脚本，发布后同步仓库并触发增量处理。这样不用改变站点架构，代价是电脑离线时新歌暂时只显示逐行歌词。现有播放器和站点统计都无需加载推理模型。

只有纯文本时，可以另行试验整曲对齐和重复段定位。没有歌词时则需要先获取原文或转写，尤其容易出现同音字、和声、重复副歌和中外语混唱问题。两种情况都建议先保留人工确认环节。

## 质量边界

模型使用两种音频分段方式，按原句时间约束字词的先后顺序。定位有分歧时保留可靠起点，在相邻可靠起点之间均分缺失的字词。整句缺少锚点时，使用句首、下一句起点和估计的演唱时长，避免把最后一个字延伸到尾奏。均分的时刻只是估计。首批歌曲还做过音频重复片段比对和个别歌曲的整体时差、时间漂移修正，强制重跑会覆盖这些修正。
