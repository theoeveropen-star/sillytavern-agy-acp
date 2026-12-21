# SillyTavern × AGY ACP (Native)

给 SillyTavern（酒馆）加一个 **AGY ACP (Native)** 聊天补全来源：酒馆在本机启动 Google 官方原版的 `agy acp`（Antigravity CLI 的 Agent Client Protocol 服务），通过 ACP 把对话交给它，再把回答流式送回聊天框。

不用 API key，也不用反代。登录、选模型、计额度都由官方 `agy` 自己处理。

*English summary at the bottom.*

---

## 为什么这么做

Google Antigravity Additional Terms of Service 第 6 条（2026-12-01 查阅）里写明允许：

> running the unmodified Antigravity harness through its supported interfaces … wrapping it with a third-party UI (e.g., via agent client protocol)

同一条也禁止：把 Antigravity 的凭据（如 OAuth token）直接用在第三方软件里；把运行时改造成给外部 agent 或推理后端用的「raw model proxy」；在多人之间共享、合用或转卖个人额度。

本项目按这条来设计。它在酒馆内部把 ACP 的流式回答转成酒馆认识的 OpenAI 格式，这一层只给酒馆自己的聊天框用；但「界面」和「模型代理」的分界条款没有细说，请自己判断。

| 设计 | 说明 |
|---|---|
| 只启动官方原版 `agy acp` | 不修改 `agy`、不打补丁、不注入；只用它自带的命令行参数 |
| 酒馆不解析、不转发 token | 登录由 `agy` 自己保存和使用。酒馆只在隔离目录里给 `agy` 的登录文件建一个软链接（建不了时复制一份，权限 600），从不读取里面的内容 |
| 只放行主聊天框那几种生成 | `normal` / `regenerate` / `swipe` / `continue` / `impersonate`。`quiet` 后台请求和没标类型的请求一律 403。注意：群聊自动轮流、自动继续、斜杠命令（`/trigger`、`/continue` 等）和调用 `generate('normal')` 的扩展也用这几种类型，会被放过去 |
| 模型一用工具就中止 | 实测 agy 1.5.20：执行命令会先请示，**读文件不请示**（工作目录外也照读），agy 的设置也拦不住。所以只要出现任何 `tool_call`，本通道立刻 `session/cancel`、结束这个 agy 进程、丢掉会话，并告诉你这一轮被停了。请示一律回 `cancelled`。读文件那一下可能已经发生，但内容不会留在会话里，也不会回到聊天框。角色卡、世界书是别人写的文字，可能藏着这类指令 |
| 隔离环境 | 单独的 `acp-home`（MCP 配置为空；`HOME`、`XDG_*`，以及 Windows 上的 `APPDATA` 都指向这里）和空的 `acp-workdir`，不加载你个人的 MCP、规则、技能。启动参数 `--disable-telemetry --include-default-customizations=false` |

> ⚠️ 本项目不是法律意见，跟 Google、SillyTavern 也没有任何关系。条款以 https://antigravity.google/terms 的原文为准，有改动时按新条款判断。

## 要求

- SillyTavern **1.19.1**（补丁按这个版本做，其他版本可能需要手动合并；安装脚本发现版本不同会提示）
- 单用户酒馆（`config.yaml` 里 `enableUserAccounts: false`，默认就是）。开了多用户时这个来源直接返回 403：所有用户会共用你一个人的 `agy` 登录，条款不允许
- Node.js 20+
- 官方 Antigravity CLI `agy`（1.5.20 实测），用**你自己的**谷歌账号登录过一次（终端运行一次 `agy`，按提示登录）

## 安装

```bash
git clone https://github.com/theoeveropen-star/sillytavern-agy-acp.git sillytavern-agy-acp
bash sillytavern-agy-acp/install.sh /path/to/SillyTavern
```

卸载：`bash sillytavern-agy-acp/install.sh --uninstall /path/to/SillyTavern`（反向打补丁并删掉 `agy-acp.js`、`agy-acp-context.js`；`data/_agy-acp/` 留着，不需要可以自己删）。

也可以手动装：把 `src/endpoints/backends/` 下的 `agy-acp.js` 和 `agy-acp-context.js` 复制到酒馆的同一路径下，然后在酒馆根目录执行 `git apply patches/sillytavern-1.19.1-agy-acp.patch`（如果酒馆文件夹本身不是 git 仓库、却放在别的 git 仓库里面，`git apply` 会什么都不改也不报错，这时用安装脚本，或者先设 `GIT_CEILING_DIRECTORIES` 为酒馆的上一级目录）。补丁改了 6 个文件：`src/constants.js`、`src/endpoints/backends/chat-completions.js`、`public/index.html`、`public/scripts/openai.js`、`public/scripts/RossAscends-mods.js`、`public/scripts/slash-commands.js`。

装完重启酒馆。

## 使用

1. API 连接 → 聊天补全 → 来源选 **AGY ACP (Native)**
2. 点 **Connect**，下拉框里会列出你这个账号可用的模型（以 `agy` 实际返回的为准）
3. 开聊。流式输出、思维链、停止生成都支持

**后台扩展**（自动总结、记忆、翻译等）会被 403 挡掉。请在 Connection Profile 里另存一个普通 API 配置，并把这些扩展绑到它上面。

### 行为

| 情况 | 结果 |
|---|---|
| 顺着聊 | 复用同一个 ACP 会话，只发新消息；新触发的世界书条目会增量补进去，能命中缓存 |
| 改楼、删楼、swipe、换模型 | 关掉旧会话，带着完整上下文开一个新会话 |
| 闲置 20 分钟 | 会话自动关闭 |
| 点停止 | 发 `session/cancel` 并关掉会话；还在启动就直接结束 `agy`；`agy` 5 秒内不停就强制结束 |
| 模型想用工具 | 中止本轮，返回错误，会话丢弃 |
| 模型拒答 / 空回复 | 返回错误，不会假装成功 |
| 回答被长度截断 | finish_reason 为 `length` |
| `agy` 进程数到上限且都在生成 | 429 |
| 开了多用户 | 403 |
| 同一个聊天还在生成时又发一条 | 409 |
| 本轮输入超过约 190 KB | 拆成最多 3 轮按顺序发送，内容一字不删（见下）；拆不开就 413，什么都不发 |

采样参数（temperature、top_p、惩罚项、stop、tools）和回复长度不会传给 ACP，由官方运行时自己决定。

### 长上下文（每轮约 192 KB 上限）

实测 `agy` 会把一轮输入里的所有文字拼成一条，超过约 **192,000 字节**（UTF-8，中文一个字 3 字节，约合 6 万多个汉字）就**悄悄截掉结尾**，不报错。结尾恰好是最新消息和预设末尾的指令，所以模型会答非所问。这个上限按每一轮 `session/prompt` 算，不按整个会话算：同一会话里先发 175 KB、再发 150 KB，两轮都完整送到。换模型、调 token 上限都不影响它。

所以本通道现在这样发：

1. 按实际要发的文字计字节，每轮预算 190,000 字节（给 `agy` 自己的封装留 2,000 字节）。没超就原样发，和以前一样
2. 超了就**无损拆分**：开头的说明、最新消息、图片和尽量多的近期内容留在最后一轮；更早的设定和聊天记录原样切成段，先作为「预加载」轮发过去，每段都要求模型只回 `OK`。这些回复不会出现在聊天框里，也不计入思维链。最多 3 轮（2 段预加载 + 正式一轮），内容一个字都不删
3. 3 轮装不下，或者最新一条消息本身就超过上限：在启动 `agy` 之前直接返回 **413**，说明字节数，什么都不发送。请调小「上下文长度」，或缩短最新消息、附加的世界书/设定

顺着聊时只发新消息，这一份也按同样的上限检查；超了就关掉旧会话，带完整上下文开新会话再按上面拆分。拆分发送成功的会话之后照常复用。响应头 `X-AGY-ACP-Turns`、`X-AGY-ACP-Text-Bytes` 写着本次发了几轮、共多少字节。

拆分的已知限制：

- 只有图片、没有文字的最新消息不会把前面的大段文字拆开：如果前面那一整块（比如聊天记录）单独就超过上限，就会 413
- 任何一段预加载没有正常结束（`stopReason` 不是 `end_turn`，比如被拒答）都按本轮失败处理：返回 502（流式时是一条错误事件）、丢弃会话，正式那一轮不会发
- 拆分后，开头那段「按角色回答、不要用工具」的说明排在已预加载的设定和记录**之后**（在正式那一轮里），而不是整段上下文最前面
- 需要超过 3 轮的请求不会自动删减内容，直接 413
- 预加载的每一轮都要等模型回一句 `OK`，所以长上下文的首字会慢一些，也会多用一点额度

离线测试（不联网、不用真的 `agy`、不调模型，用 `test/fake-agy.cjs` 假装 `agy`）：`node --test test/agy-acp.test.mjs`

### 已知限制

- 顺着聊时，新出现的系统提示（比如带 `{{time}}` 的预设、每轮变化的总结）会整段追加进会话，旧的不会撤掉；聊久了上下文会变长。改过预设或人设后，点一次 swipe 就能开一个干净的新会话
- 酒馆对回复做的后处理（正则、截断不完整句子等）会让下一轮对不上上一轮，于是每轮都重开会话：能用，但慢一点，也命中不了缓存。群聊几乎每轮都会重开
- 只发送最新一条消息里的图片

### 环境变量（都可以不设）

| 变量 | 默认 |
|---|---|
| `AGY_BIN` | `~/.local/bin/agy`，找不到就用 `PATH` 里的 `agy` |
| `AGY_ACP_HOME` | 酒馆数据目录下的 `_agy-acp/acp-home`（默认 `data/_agy-acp/acp-home`，`data/` 不进 git） |
| `AGY_ACP_WORKDIR` | 酒馆数据目录下的 `_agy-acp/acp-workdir` |
| `AGY_ACP_MAX_SESSIONS` | `4`：同时存在的 `agy` 进程上限。满了先关最久没用的空闲会话，都在生成就返回 429 |
| `AGY_SOURCE_HOME` | 当前用户主目录（`agy` 登录文件所在的位置） |
| `AGY_SOURCE_OAUTH_TOKEN` / `AGY_SOURCE_INSTALL_ID` | `agy` 登录文件和安装 ID 的完整路径（默认在 `AGY_SOURCE_HOME/.gemini/antigravity-cli/` 下） |

## 请不要

- 把酒馆的接口开放给别的程序、bot 或 agent 当模型 API 用。服务端的类型闸门只是防止扩展误用，**不是安全边界**：能访问你酒馆的人可以伪造请求类型。所以酒馆别暴露到公网，远程访问请用 SSH 转发或带认证的隧道
- 把 `agy` 的登录文件拷给别人，或者拿去配反代
- 共享账号：每个人用自己的谷歌账号登录自己的 `agy`
- 修改 `agy` 本体，或者加 `--dangerously-skip-permissions`

## 许可

AGPL-3.0，与 SillyTavern 相同。本项目是对 SillyTavern 1.19.1 的修改（2026 年 12 月），见 `LICENSE`。如果你把装了它的酒馆提供给别人通过网络使用，AGPL 第 13 条要求你把源码也提供给他们。

---

## English summary

Adds an **AGY ACP (Native)** chat-completion source to SillyTavern 1.19.1. SillyTavern spawns the unmodified official `agy acp` (Antigravity CLI, Agent Client Protocol over stdio) and streams the reply back into the chat. Internally the ACP stream is converted to the OpenAI-style format SillyTavern's chat box expects; it is meant for that chat box only.

- Designed to stay within §6 of the Google Antigravity Additional Terms (read 2026-12-01), which permits "wrapping [the unmodified harness] with a third-party UI (e.g., via agent client protocol)" and forbids a "raw model proxy for an external agent loop or inference backend". SillyTavern never parses or forwards the OAuth token; it only symlinks (or, failing that, copies with mode 600) agy's own login file into the isolated home.
- Only main-chat generation types (`normal`, `regenerate`, `swipe`, `continue`, `impersonate`) are served; quiet/background or unmarked requests get HTTP 403. Group auto-mode, auto-continue, slash commands and extensions calling `generate('normal')` use those same types and do pass. Bind background extensions to a regular API profile. The gate is not a security boundary, so don't expose SillyTavern publicly.
- agy 1.5.20 runs file reads WITHOUT asking permission (even outside the workdir), and its settings did not stop that in our tests. So on the first `tool_call` update the turn is cancelled, the agy process is killed, the session is dropped and an error is shown; permission requests are answered `cancelled`. The read itself may already have happened. Character cards and lorebooks are third-party text and may try this. The agent runs with HOME/XDG_*/APPDATA pointing at an isolated home with an empty MCP config and an empty workdir.
- Install: `bash install.sh /path/to/SillyTavern`, then pick **AGY ACP (Native)** and press Connect. Uninstall: `bash install.sh --uninstall /path/to/SillyTavern`.
- Single-user SillyTavern only: with `enableUserAccounts: true` the source answers 403, because every account would share one personal `agy` login.
- The isolated agy home/workdir live in SillyTavern's data folder (`data/_agy-acp/`); override with `AGY_ACP_HOME` / `AGY_ACP_WORKDIR`. `AGY_ACP_MAX_SESSIONS` (default 4) caps live `agy` processes.
- Do not share accounts, put the token into proxies, or modify `agy`.
- **Long prompts.** agy joins all text blocks of one prompt turn and silently cuts the *tail* at about 192,000 UTF-8 bytes (the tail is where the latest message and the preset's final instructions live). The cap is per `session/prompt` turn, not per session (175 KB + 150 KB in two turns of one session both arrived intact), and does not depend on the model. The channel budgets 190,000 bytes per turn: a prompt that fits is sent unchanged; a longer one is split losslessly into at most 3 turns: older scenario/history text goes ahead verbatim as text-only "preload" turns that the model only acknowledges with `OK` (hidden from the chat and from reasoning), and the last turn carries the header, the newest context, the latest message and all images. If that is not enough, or the latest message alone is over the cap, it answers **413** before starting agy and sends nothing; nothing is ever shortened. Warm reuse sends only the new message and is checked against the same cap (over it: fresh session, then split). Response headers `X-AGY-ACP-Turns` / `X-AGY-ACP-Text-Bytes` show what was sent. Known limits: an image-only latest message cannot split a preceding text block that is itself over the cap (413); a preload turn that ends with anything but `end_turn` fails the request (502, or an error event when streaming; session dropped); after a split the channel header sits after the preloaded context instead of at the very top; more than 3 turns is refused, not shortened; each preload turn waits for a short reply, so first tokens come later and use a little more quota.
- Offline tests (no network, no real agy, no model; a fake agy in `test/fake-agy.cjs`): `node --test test/agy-acp.test.mjs`.
- Not legal advice. Not affiliated with Google or SillyTavern. License: AGPL-3.0.
