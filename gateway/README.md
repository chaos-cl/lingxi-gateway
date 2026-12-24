# 139灵犀 · OpenAI 兼容网关

把 139邮箱 AI工作台（灵犀/MClaw）的 10 个免费模型封装成标准 OpenAI API 的本地轻量网关。**零依赖**（纯 Node 18+，无需 `npm install`、无需浏览器、无需任何启动参数）。

```
OpenAI 客户端/Agent ──HTTP──▶ 本网关(127.0.0.1:8317) ──▶ ai.yun.139.com（139 AI 中台）
                                │
                                └──▶ smsrebuild10.mail.10086.cn（token 铸造，仅刷新时调用）
```

## 快速开始

```bash
# 1. 配置凭据（一次性）：把邮箱 sid + cookie 写入 credentials.json
#    （登录 mail.10086.cn → 打开 AI工作台 → DevTools 导出，详见下节）
# 2. 启动
node gateway/server.mjs
# 3. 使用
curl http://127.0.0.1:8317/v1/models
```

## 凭据获取（credentials.json）

```json
{ "sid": "03c5MTk0OTM...", "cookie": "RMKEY=xxx; JSESSIONID=xxx; ..." }
```

| 字段 | 获取方式 |
|---|---|
| `sid` | 登录邮箱打开 AI工作台后，webai iframe URL 里的 `sid=` 参数（或 localStorage 的 `userSid`） |
| `cookie` | `smsrebuild10.mail.10086.cn` 域请求携带的完整 Cookie 头（**必须含 RMKEY 等 httpOnly 项**，JS 读不到，需用 DevTools→Network 复制请求头，或浏览器插件/CDP 导出） |

也可用环境变量 `MAIL_SID` / `MAIL_COOKIE` 传入。凭据只在**铸造/刷新 token** 时用到（约 25 天一次），日常对话不依赖邮箱会话。

## 配置（config.json，可选）

```json
{ "port": 8317, "apiKey": "", "defaultModel": "blian_qwen38_flash" }
```

- `apiKey`：设置后客户端须带 `Authorization: Bearer <key>`（强烈建议暴露到局域网时开启）
- 环境变量优先：`GATEWAY_PORT` / `GATEWAY_API_KEY`

## API

### GET /v1/models

OpenAI 格式模型列表。模型名同时接受 `id`（如 `blian_qwen38_max`）、显示名（`qwen3.8-Max`）及常用写法（`glm-5.3`、`qwen3.8-max`、`deepseek-v4-pro`）。

> 模型表来源：2026-12-24 线上 `POST /chat/config/get`（header `x-yun-api-version: v2`）+ WSS 多模态实测。对话传输已全面改用 **WebSocket `wss://ai.yun.139.com/ws/agent/chat` 的 `chat.send`**（上游已废弃 `POST /chat/v2/add`）。

**注意区分两个上限**：
- **单条 `message` 服务端硬上限 = 50,000 字符**（实测 50,020 即报 `01000001 消息内容超过最大长度限制`）。网关渲染后的 `dialogue` 超过 `maxSingleMessageChars`（默认 45,000）时，会**自动拆成多段在同一服务端 `sessionId` 内顺序投喂**，吞掉前 N-1 段的确认文本，只向客户端输出最后一段的正文。
- **`maxInputLength`（下表「会话预算」）** 是同 `sessionId` 多轮累积的上下文预算（官方前端也将其作为输入框 `maxlength` 展示，但受服务端单帧 5 万字符限制）。

| model id | 名称 | 会话预算 (`maxInput`) | 单段上限 | 多模态 | 思考开关 |
|---|---|---|---|---|---|
| blian_qwen38_max | Qwen3.8-Max | 800,000 | 45,000（自动分段） | ✓（WSS 识图实测） | ✓ |
| blian_qwen38_flash | Qwen3.8-Flash（默认） | 800,000 | 45,000（自动分段） | ✓（WSS 识图实测） | ✓ |
| blian_qwen37_plus | Qwen3.7-Plus | 800,000 | 45,000（自动分段） | ✓（WSS 识图实测） | ✓ |
| blian_qwen36_plus | Qwen3.6-Plus | 800,000 | 45,000（自动分段） | ✓（WSS 识图实测，旧表误标 false 已修正） | ✓ |
| blian_qwen35_plus | Qwen3.5-Plus | 800,000 | 45,000（自动分段） | ✓（WSS 识图实测） | ✓ |
| huoshan_deepseek_v4_1_flash | DeepSeek-V4.1-Flash（新增） | 40,000 | 40,000 | ✓（据官方描述，未实测） | ✗（不支持开关） |
| huoshan_glm_5_3 | GLM-5.3 | 40,000 | 40,000 | ✗ | 始终思考（不支持开关） |
| blian_deepseek_v4_pro | DeepSeek-V4-Pro | 40,000 | 40,000 | ✗ | ✓ |
| blian_deepseek_v4_flash | DeepSeek-V4-Flash | 40,000 | 40,000 | ✗ | ✓ |
| vlm_huoshan_2_0_lite_thinking_vision | 豆包-2.0-Lite（原 Seed-2.0-Lite 改名） | 40,000 | 40,000 | ✓（沿用旧结论） | ✓ |
| vlm_huoshan_2_0_mini_thinking_vision | 豆包-2.0-Mini（新增） | 40,000 | 40,000 | ✓（据命名推断，未实测） | ✓ |
| moma_glm_5_2 | GLM-5.2（新增） | 40,000 | 40,000 | ✗ | ✓ |
| jiutian | 九天大模型 | 9,000 | 9,000 | ✗ | ✗ |


#### 多模态与上下文预算实测结论（2026-12-24，WSS 真机直连 + 网关 Upstream 实测）

- **入选「多模态 + 500k 以上上下文」的模型只有 5 款 800k Qwen**（其余 8 款或为 40k/9k 预算，或为纯文本，不纳入长上下文实测）。这 5 款均已实测准确识别带字图片（`7294` 及随机 4 位数字图）。
- **单条 50,000 字符 vs 会话累积 50 万+ 字符**：单条 `chat.send` 的 `message` 超过 50,000 字符会被上游直接拒绝（`01000001`）；但**同一 `sessionId` 下多轮累积 53.5 万字符**（本轮纪要 + 第 2/7/12 批随机暗号），5 款模型**全部 `3/3` 召回跨期暗号，`compaction=false`（未触发上下文压缩），上游未报超限**。
- **超长上下文后带图**：在上述已累积 >53.5 万字符的同一 `sessionId` 中再次附带一张新图提问，5 款模型**均能读取并识别出新图片上的数字**（需将视觉问题明确放在提示词主体位置；若提示词主体要求「只回复 OK」而把读图问题塞在末尾，模型可能不触发上游 `图片读取` 工具而靠先验猜测数字——这是上游 agent 工具调度策略，非附件传输问题）。
- **网关端到端自动分段实测**：对 `Upstream.chat()` 单次传入 **547,634 字符**长文（含首尾暗号）并附带图片，网关自动拆为 **13 段**在同一 `sessionId` 顺序投喂，耗时约 316 秒完成，返回 `finishReason:"stop"`，**首尾两枚暗号全中 + 图片数字 `7294` 识别正确**，中间段确认文本零泄漏。
- **注意工具调度提示词写法**：带图请求若同时有超长背景文本，建议把读图问题写在对话最前/最末独立强调，避免模型因背景里的格式约束（如「只回复 OK」）跳过图片读取工具。

### 视觉（图片识别）

OpenAI 标准视觉格式（`content` 数组 + `image_url`，支持 `data:base64` 与 `https://`）：

```bash
curl http://127.0.0.1:8317/v1/chat/completions -H "Content-Type: application/json" -d '{
  "model": "qwen3.8-Max",
  "messages": [{"role": "user", "content": [
    {"type": "text", "text": "图片里有什么？"},
    {"type": "image_url", "image_url": {"url": "data:image/png;base64,..."}}
  ]}]
}'
```

- **视觉能力门禁**：模型表显式声明 `vision: true | false`（`/v1/models` 同步返回 `supports_vision`）。非视觉模型带图默认返回 **HTTP 400**（列出支持视觉的模型），不会静默发给上游；设 `visionPolicy: "fallback"` 可自动切到 `defaultVisionModel`（默认 `blian_qwen38_max`）并在响应头返回 `x-lingxi-model-fallback`
- **支持视觉的模型**：800k 预算 5 款 Qwen（`blian_qwen38_max`、`blian_qwen38_flash`、`blian_qwen37_plus`、`blian_qwen36_plus`、`blian_qwen35_plus`，均已 WSS 带图识图实测通过）；40k 档视觉模型 `vlm_huoshan_2_0_lite_thinking_vision`（豆包-2.0-Lite）、`vlm_huoshan_2_0_mini_thinking_vision`（豆包-2.0-Mini，未实测识图）、`huoshan_deepseek_v4_1_flash`（据描述原生多模态，未实测识图）
- **安全与魔数校验**：仅接受 `image/*`（PNG/JPEG/GIF/WEBP 按**文件头魔数**识别，不信 `Content-Type`；PDF/音频/视频/文件块等返回 **HTTP 400**）；单图上限 **20MB**（远程流式边读边计数超限即断）；远程 `http(s)://` 拉图带 15s 超时、手动处理最多 5 跳重定向并**逐跳做 SSRF 校验**（封禁 IPv4/IPv6 私网、回环、链路本地、`100.64.0.0/10`、`::ffff:*` 等）
- **失败显式报错（默认不静默丢图）**：坏图、魔数伪造、下载失败、SSRF 拦截、云盘上传失败默认返回明确 HTTP 错误；如需旧版「忽略坏图降级纯文本」行为，设 `imageErrorPolicy: "text-fallback"`（**凭据失效 401/403 不受此开关影响，始终如实返回 401/403**）
- **云盘按账号隔离与自愈**：上传目录 ID 与 sha256→`fileId` 缓存绑定当前凭据哈希（`sid+cookie` 的 SHA-256），切换凭据立即清空缓存；云盘 401/Token 失效自动「清目录缓存 → invalidate 内存 Token（不删磁盘缓存）→ 强制重铸 → 重建目录重试」，目录被外部删除（`04000105`）自动重建目录并重试
- **上传协议**：自动上传 139 云盘（`hcy/file` 三步协议：create → 预签名 PUT → complete），**sha256 去重 + 平台秒传**；WSS `chat.send` 的 `params.attachments` 数组携带 `{ kind:"image", attachmentId: String(fileId), name, fileType:"image", fileSize, size, parentFileId, ... }`（与官方网页 WSS 附件结构一致，不再需要旧 HTTP 的 `command:036`），单次最多 6 张
- **多模态上下文预算**：默认 `imageMaxDialogueChars = 0`（不再额外一刀切丢图），直接按模型自身 `maxInput` 控制会话预算、单条 5 万字符由 `upstream.mjs` 自动分段且图片附在末段。若显式配置 `imageMaxDialogueChars > 0`，超过阈值时默认返回 HTTP 200 并注入响应头 **`x-lingxi-warning: images-dropped-dialogue-too-long`** 省略图片；设 `strictImageBudget: true` 则直接返回 **HTTP 400** 拒绝

### POST /v1/chat/completions

完全兼容 OpenAI 格式：

```bash
curl http://127.0.0.1:8317/v1/chat/completions -H "Content-Type: application/json" -d '{
  "model": "glm-5.3",
  "messages": [
    {"role": "system", "content": "你是一个简洁的助手"},
    {"role": "user", "content": "一句话介绍量子计算"}
  ]
}'
```

流式：`"stream": true`（SSE，与 OpenAI chunk 格式一致）；思考流映射为 `delta.reasoning_content`（DeepSeek 风格）。

**usage 末帧门控（默认关闭）**：遵循 OpenAI `stream_options.include_usage` 官方语义——默认**不发送** `choices: []` 的 usage 末帧（避免严格 SDK 因空 `choices` 报错）。如需 usage 与 TPS 统计，任选其一开启：

1. 请求级：客户端传 `"stream_options": { "include_usage": true }`（优先级最高，显式传 `false` 也可覆盖全局开启）；
2. 配置级：`config.json` 设置 `"includeUsage": true`；
3. 环境变量：`GATEWAY_INCLUDE_USAGE=1`。

非流式响应的 `usage` 字段始终返回。

**思考开关**（自动归一化，任选其一）：

| 参数风格 | 示例 | 谁在用 |
|---|---|---|
| DashScope 布尔 | `"enable_thinking": true` | 通义系 SDK |
| Anthropic 对象 | `"thinking": {"type": "enabled"}` | **OpenBitFun**、Claude 风格客户端 |
| OpenAI 档位 | `"reasoning_effort": "medium"` | **OpenBitFun**（low/medium/high 任意值即开） |
| 布尔简写 | `"thinking": true` | 通用 |

`thinking.type: "disabled"` 显式关闭；不支持思考开关的模型（GLM-5.3 始终思考、九天）自动忽略。

> **思考强度档位可调吗？——不可调。** 139 上游协议只有布尔开关，没有 effort/budget/档位字段：
> `reasoning_effort: "low"/"medium"/"high"` 等档位写法会被归一为「开思考」，强度由上游模型自行决定。
> 查证方式：灵犀网页版 SPA 全量静态分析（主包 + 对话页分包，2026-11），思考相关字段仅
> 当前 WSS `chat.send` 协议为 `params.extra.enableModelThinking`（旧 HTTP 为 `modelThinkingStatus`/`enableModelThinking`），均为 boolean；
> `effort/budget/strength/level/思考强度` 等关键词全仓零命中。网页版思考按钮只对部分模型显示，且仅开/关两态。

**其他扩展参数**（非标准，可选）：

| 参数 | 作用 |
|---|---|
| `web_search: true` | 联网搜索，引用列表在 `x_citations` 字段返回 |
| `session_id: "..."` | 会话复用模式（也可用请求头 `x-139-session-id`） |

**会话模式**：

- **默认无状态**：每次请求新建会话，`messages` 全量渲染为单条输入。并发安全、兼容一切 OpenAI 客户端。
- **有状态复用**：传 `x-139-session-id`（首次从响应的 `x_139.session_id` 拿到），之后只发最新 user 消息，上下文由 139 服务端原生保持（省 token、真多轮）：

```bash
# 第一轮（响应里拿 x_139.session_id）
curl ... -d '{"model":"glm-5.3","messages":[{"role":"user","content":"我叫小明，喜欢蓝色"}]}'
# 第二轮（复用会话，模型记得上一轮）
curl ... -H "x-139-session-id: <上轮session_id>" \
          -d '{"model":"glm-5.3","messages":[{"role":"user","content":"我叫什么名字？"}]}'
```

响应附加元数据（`x_139` 字段 / 结束 chunk）：`session_id`、`model_used`（服务端实际模型）、`statement`（官方署名）、`citations`。

### 工具调用（function calling，文本协议模拟）

139 上游无原生 function calling。网关在**请求侧**把 `tools` 数组注入对话文本（qwen HERMES 模板风格），**响应侧**用流式状态机把模型输出的 `<tool_call>{"name":...,"arguments":{...}}</tool_call>` 块转回 OpenAI 结构化 `delta.tool_calls`（`finish_reason: "tool_calls"`）：

- 历史 `assistant.tool_calls` → 渲染为 `<tool_call>` 块；`role:"tool"` 结果 → `<tool_response>` 块，模型可正确续接多轮工具循环
- 跨 chunk 标签边界、markdown 围栏包裹、arguments 字符串/对象双形态、双开标签/多余闭合标签/HERMES XML 参数均有容错（散文中孤立非工具文本原样回退为正文，不吞字）
- 工具块**被上游截断**时自动发起 `tool-repair` 续写补全；**续写后仍无法恢复**时不伪造 `{}` 空参调用（避免客户端带空参执行报错或死循环），改为在正文输出 `[网关] ...` 明确降级说明，且不把残片当工具执行
- OpenBitFun / OpenAI SDK / Claude Code 等 agent 客户端可直接使用

### OpenAI SDK / Agent 接入

任何支持自定义 `base_url` 的客户端都能直接用：

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8317/v1", api_key="any")
r = client.chat.completions.create(model="blian_qwen38_max", messages=[...])
```

Claude Code / 其他 Agent：配置 `OPENAI_BASE_URL=http://127.0.0.1:8317/v1` 即可。

## Token 生命周期（自动管理）

```
sid+cookie ──POST queryUserToken──▶ RCS token(≈25天) ──▶ Basic 头调 AI 接口
     ▲                                                        │
     └────────── 有效期前1天 / 收到401 时自动重铸 ◀────────────┘
```

- token 内存缓存，过期时间从 realToken 内嵌时间戳解析，提前 24h 主动刷新
- **铸造超时与并发合并**：`queryUserToken` 强制 10s 超时（`AbortSignal.timeout(10000)`），上游挂起不会锁死所有请求；并发请求共享同一次铸造 Promise
- **落盘原子写 + 失效保护**：写临时文件后 `rename` 原子替换；`invalidate()` **只清内存缓存，绝不删除磁盘 `token.json`**（重铸失败时旧缓存仍留盘可诊断）
- 重铸产生新 token，旧 token 过期前仍有效（互不影响进行中的流）
- `sid/cookie` 失效（`FA_INVALID_SESSION`）→ 网关如实返回 **HTTP 401**（`type: "authentication_error"`，含图片上传阶段鉴权失效），需重新登录邮箱导出一次凭据（唯一人工介入点）

## 上游流式与并发可靠性加固

- **WSS 按请求指定模型，并发天然隔离**：上游已废弃 `POST /chat/v2/add`（调用仅建空会话并报 `01000001 参数错误`），改用 WebSocket `wss://ai.yun.139.com/ws/agent/chat` 的 `chat.send`，模型通过 `params.modelCode` **按请求独立指定**，不再调用账号级全局 `/chat/config` 切模型。因此不再需要 State Barrier 或全局互斥锁，不同模型并发请求互不覆盖（也不会改变你网页端的默认模型）
- **多块正文合并对齐官方网页语义**：忽略 `tool`（推荐问题）/`lead_copy`/`reasoning` 等非正文块；多段 `content` 正文按官方 `qr()` 算法用 `\n\n` 合并（前段 trim 后 ≥20 字且后段以其开头时视为复述段替换为后段）；增量只取 `phase:"update"` 的 `deltaContent.content`（按 `blockId` + `index` 去重），`phase:"final"` 的 `fullContent` 仅补差值不重复拼接
- **断流如实上报，绝不谎报 `stop`**：只有收到 `stream:"lifecycle", phase:"final"` 才判 `finish_reason:"stop"`。最后输出段中途 WS 断开/空闲超时且未收到 lifecycle final 时，保留已收正文并如实上报 `finish_reason:"length"`（旧 HTTP 的 `last-event-id` 续传在新接口已不适用，网关不会盲目重发已流出的正文）；超长分段投喂的中间段（尚未向客户端输出正文）若断流，直接返回 **HTTP 502** 明确报错，不伪装成空回复截断
- **单条 5 万字符自动分段投喂**：单轮 `dialogue` 超过 `maxSingleMessageChars`（默认 45,000）时自动切分，在同一服务端 `sessionId` 下逐段发送，中间段要求模型只回复确认（确认文本不输出给客户端），图片只附在最后一段；分段期间发出内部进度心跳刷新网关 idle 计时器
- **WSS 心跳与 idle 超时**：客户端定期发 `PING` 维持连接，但收到 `PONG` 心跳**不重置业务 idle 计时器**（默认 120s 无业务帧判超时），避免模型真卡死时因心跳存活而永久挂起
- **流前真实错误透传**：429 配额/限流、401 鉴权失败、4xx 参数错误在 SSE 响应头写出前预取首事件判断，直接返回真实 HTTP 状态码（不会被提前 `writeHead(200)` 吞成 200 SSE 假成功）；慢首包先发 SSE 头后按周期发送 `: PING` 注释帧保活（客户端断开立即停止上游并安全停止写入）
- **精准鉴权识别**：不再用裸正则 `token|session` 匹配文案（避免「session 中 token 数超限」等业务错误被误判成 Token 失效而触发误重铸），只认 HTTP 401、明确错误码（如 `FA_INVALID_SESSION`）与明确鉴权失效短语
- **输入上限前置校验**：`messages` 渲染后超过模型 `maxInput` 在网关侧直接返回 HTTP 400（附当前字数、上限与更大上下文模型建议），不浪费上游配额

## 自测与真实日志回放

零外部运行时依赖，离线测试全部打本地可编程 Mock（`Mock139Server`），绝不触碰真实 139 上游：

```bash
npm test                  # 离线全量（单元 + 集成 + Fixture 脱敏回放）
npm run test:unit         # 仅单元测试（tests/unit/）
npm run test:integration  # 仅集成测试（tests/integration/）
node tests/tool-calls.test.mjs     # 旧版工具解析脚本回归
node tests/real-failures.test.mjs  # 线上真实失败样本回归（临时目录自动清理）
node tests/gateway-e2e.test.mjs    # 旧版网关端到端脚本回归

# 真机冒烟（默认自动 skip，需有效邮箱凭据，严格串行跑 5 条黄金路径）
npm run test:live                 # 等价于 LINGXI_LIVE_TEST=1 node --test tests/live/*.test.mjs
# 也可直接打已运行的网关：LINGXI_LIVE_TEST=1 GATEWAY_URL=http://127.0.0.1:8317 npm run test:live

# 从真实会话日志提取脱敏回归 Fixture（自动识别 data/sessions 或桌面端会话目录）
node scripts/session-to-fixture.mjs --input <sessions目录> --output tests/fixtures --limit 6
```

- 脱敏脚本只提取 `rounds[].out / reasoning / finish` 与工具名，不复制大体量原始 `dialogue`；对手机号、Cookie、`sid`、Token、`Authorization`、密钥、`userDomainId`、`fileId` 等做脱敏/伪 ID 映射，写出前二次扫描防泄漏
- `tests/fixtures/replay.test.mjs` 自动发现并回放目录内所有 `.json` Fixture（同时跑非流式与切碎字节 + CRLF 的流式），断言 OpenAI 协议合法性、无闭合标签泄漏、工具参数合法 JSON 且流式/非流式结果一致

## 重要说明与风险

1. **非官方接口**：协议来自网页端逆向，可能随服务端变更失效；请勿高并发滥用，有风控/封号风险
2. **并发与模型隔离**：WSS `chat.send` 按请求指定 `modelCode`，网关侧不同模型并发互不覆盖、也不会改变网页端默认模型；但上游仍对同一账号有并发与频控限制，请避免超高峰值并发
3. `temperature`/`top_p` 等采样参数上游不暴露，会被忽略
4. 内容经平台审核记录（`outAuditStatus`），勿传敏感数据
5. `credentials.json` 含登录凭据，注意文件权限，勿提交/外传

## token 用量与缓存命中（估算）

**上游不提供任何计量数据**，这是链路上三跳共同决定的：

1. **百炼侧**：OpenAI 兼容接口的流式计量需要调用方显式设置 `stream_options.include_usage = true`（**默认 `false`**），否则最后一个数据块不含 `usage`；
2. **139 平台侧**：当前 WSS `chat.send`（以及旧 `/chat/v2/add`）的 `params` 均与网页版官方客户端一致，**没有任何请求计量的参数**；官方前端包全量扫描也**零命中** `include_usage`/`stream_options`/`prompt_tokens`/`cached_tokens` 等标识，网页版自身也不展示任何用量/计费信息；
3. 因此**真实计量开关在「139 平台 → 百炼」那一跳，客户端无从控制**，上游真实 `usage` 不可能到达我们这里（网关发出的 `usage` 均为下述本地估算值）。

网关只能估算。估算值通过以下方式返回：

- **非流式**：始终包含在响应 JSON 的 `usage` 字段中（`x_139.usage_source = "estimated"`）；
- **流式**：遵循 OpenAI `include_usage` 语义，默认**不发送** `choices: []` 专用 usage 末帧；需显式传 `stream_options.include_usage: true`，或在 `config.json` 设 `"includeUsage": true` / 环境变量 `GATEWAY_INCLUDE_USAGE=1` 开启（例如客户端不发 `stream_options` 却依赖流内 usage 计算 TPS 时，开启配置项即可恢复）。

| 指标 | 估算方式 | 落盘字段 |
|---|---|---|
| `prompt_tokens` / `completion_tokens` | 字符分桶估算 `estTokensText`：CJK 汉字 ≈1.5 字/token、CJK 标点与全角字符及 emoji ≈1 字/token、ASCII/代码 ≈3.5 字/token | `promptTokens` / `completionTokens` |
| 缓存命中 `cached_tokens` | **前缀复用**：与同一会话上一轮请求的最长公共前缀（字符数）× 同一把 `estTokensText` 尺子换算 | `cacheTokens` |

> 缓存命中与 prompt **必须同一把尺子**：曾经缓存按 `字符×0.6`、prompt 按语言分桶，两套换算在 ASCII 重的上下文里算出过 >100% 的"命中率"（cached_tokens > prompt_tokens）。现已统一，`cached ≤ prompt` 恒成立。

**为什么前缀复用等价于缓存命中**：百炼的隐式上下文缓存自动开启、**无法关闭**，机制就是「按最长匹配前缀命中」，命中部分按输入单价的 10%~40% 计费。对话逐轮追加时，上一轮发送的全部内容即本轮 prompt 的前缀 —— 该前缀就是理论上可命中的部分。

**按百炼文档校准的两条规则**：

- **最少可缓存 Token 数 = 1024**：低于该值百炼不会建立缓存，网关因此上报 0（避免假命中）；原始前缀量仍在 `x_139.cache_prefix_tokens` 中给出
- 隐式缓存**无固定有效期**（系统定期清理）且**命中率不保证**，所以本值是**可缓存前缀的上限估算**，不等于实际命中

响应同时给出 `usage.prompt_cache_hit_tokens`（DeepSeek 扩展，OpenBitFun 优先读取）、
`usage.prompt_tokens_details.cached_tokens`（OpenAI 标准）与 `prompt_cache_miss_tokens`，
并标记 `x_139.usage_source = "estimated"`。

- 统计页的命中率分母只包含**上报过缓存字段**的调用，历史记录不会稀释命中率
- 关闭估算：环境变量 `GATEWAY_CACHE_ESTIMATE=0`，或 `config.json` 写 `{"cacheEstimate": false}`
  （关闭后仍会发送 `cached_tokens: 0`，客户端通常显示为「未上报缓存」）

## 会话全量日志（data/sessions/）

每次对话请求落一个 JSON（默认开启，保留最近 200 份，旧的自动清理），记录排查问题所需的完整现场：

| 字段 | 内容 |
|---|---|
| `dialogue` | 发给上游的**完整渲染输入**（多轮转录稿 + 工具说明 + 强制/续写指令） |
| `rounds[]` | 每次上游往返一条：`kind`（initial / retry / prose-continuation / tool-choice-forced / tool-repair / nudge）、`note`（续写指令原文）、`out` / `reasoning`（该轮原始输出）、`finish`、`ms` |
| `toolCalls` | 最终下发给客户端的结构化调用（与客户端看到的一致） |
| `content` / `reasoning` / `usage` / `finish` / `ms` | 最终响应与用量估算 |
| `error` / `cancelled` | 失败/取消现场（含已发生的轮次） |

- 位置：`<数据目录>/data/sessions/`（CLI 为 `gateway/data/sessions/`，桌面版在 `%APPDATA%\灵犀网关\data\sessions\`）
- 关闭：环境变量 `GATEWAY_SESSION_LOG=0`，或 `config.json` 写 `{"sessionLog": false}`
- 隐私提示：日志包含完整对话内容，仅落本地盘（该目录已在 .gitignore 内），排查完可整目录删除

> **想要真实计量**只能从调用方（139/中国移动）的百炼账号侧取：百炼控制台 →「模型监控」的
> `cache_tokens` 指标，或「账单明细」按计费类型筛选「缓存命中」。本网关拿不到该账号。

## 文件结构

```
gateway/
├── app.mjs           # HTTP 服务 + OpenAI 协议转换 + 视觉门禁/预算策略
├── upstream.mjs      # 139 上游 WSS 客户端（chat.send + 按请求 modelCode + 5万字符自动分段 + 官方多块合并）
├── sse.mjs           # 增量 SSE 解码器（供离线脚本/旧回放工具兼容使用）
├── tool-parser.mjs   # 工具调用状态机 + Schema 参数适配（截断不伪造空参）
├── multimodal.mjs    # 图片魔数/SSRF 守卫 + 按账号隔离的云盘上传与自愈
├── token.mjs         # token 铸造/缓存/原子落盘（10s 超时，invalidate 不删盘）
├── des.mjs           # DES-ECB 解密（原生 + 纯JS回退，Node24 免参数）
├── models.mjs        # 模型表（含 vision 能力声明）+ 别名解析
├── config.mjs        # 配置加载
├── credentials.json  # 邮箱凭据（敏感）
└── config.json       # 可选运行配置
```
