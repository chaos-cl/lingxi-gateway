/**
 * 模型表与别名解析（数据来源：2026-12-24 线上 POST /chat/config/get（x-yun-api-version: v2）+ WSS 逐款识图实测）
 *
 * 注意：自 2026-12 上游协议升级后，对话通过 WebSocket `wss://ai.yun.139.com/ws/agent/chat` 的
 * `chat.send` 发送，并在 `params.modelCode` 中**按请求独立指定模型**（不再依赖账号级全局 POST /chat/config）。
 * 另注意区分两个上限：
 *   - `maxInputLength`（config/get 下发，如 800000）：会话级上下文预算（token 级，同 sessionId 多轮累积生效）；
 *   - 单条 `message` 硬上限（2026-12-24 实测）：50,000 字符（>50,000 即报 `01000001 消息内容超过最大长度限制`）。
 *     网关层会在 upstream.mjs 中把超 5 万字符的单轮输入自动分段送入同一 sessionId（因此 dialogue 总预算仍按 maxInputLength 计）。
 *   - 带图对话同样受「单条 message ≤ 50,000 字符」约束，但上下文总预算仍可达会话级上限（imageMaxDialogueChars 默认按 maxInputLength 控制）。
 */
export const MODELS = [
  { id: "blian_qwen38_max",  name: "Qwen3.8-Max",     maxInput: 800000, maxSingleInput: 50000, thinkable: true,  vision: true,  desc: "自主规划能力强，适配复杂任务（实测多模态识图通过）" },
  { id: "blian_qwen38_flash", name: "Qwen3.8-Flash",  maxInput: 800000, maxSingleInput: 50000, thinkable: true,  vision: true,  desc: "默认模型，轻量高效，适配高频次问答场景（实测多模态识图通过）" },
  { id: "blian_qwen37_plus", name: "Qwen3.7-Plus",     maxInput: 800000, maxSingleInput: 50000, thinkable: true,  vision: true,  desc: "全域思考，跨模态统一推理（实测多模态识图通过）" },
  { id: "blian_qwen36_plus", name: "Qwen3.6-Plus",     maxInput: 800000, maxSingleInput: 50000, thinkable: true,  vision: true,  desc: "自主编程，超长上下文理解（2026-12-24 实测多模态识图通过）" },
  { id: "blian_qwen35_plus", name: "Qwen3.5-Plus",     maxInput: 800000, maxSingleInput: 50000, thinkable: true,  vision: true,  desc: "原生多模态，超长上下文跨模态理解（实测多模态识图通过）" },
  { id: "huoshan_deepseek_v4_1_flash", name: "DeepSeek-V4.1-Flash", maxInput: 40000, maxSingleInput: 40000, thinkable: false, vision: true, desc: "原生多模态，强推理与项目开发能力出色（新增；上下文 40k，不支持思考开关）" },
  { id: "huoshan_glm_5_3",   name: "GLM-5.3",          maxInput: 40000,  maxSingleInput: 40000, thinkable: false, vision: false, desc: "深度推理能力出众，擅长拆解难题（始终思考，不支持思考开关）" },
  { id: "blian_deepseek_v4_pro", name: "DeepSeek-V4-Pro",  maxInput: 40000, maxSingleInput: 40000, thinkable: true, vision: false, desc: "深度逻辑推理，复杂任务分析" },
  { id: "blian_deepseek_v4_flash", name: "DeepSeek-V4-Flash", maxInput: 40000, maxSingleInput: 40000, thinkable: true, vision: false, desc: "低延迟推理快，适配日常办公与高频问答" },
  { id: "vlm_huoshan_2_0_lite_thinking_vision", name: "豆包-2.0-Lite", maxInput: 40000, maxSingleInput: 40000, thinkable: true, vision: true, desc: "视觉深度思考，跨模态感知（原 Seed-2.0-Lite 改名）" },
  { id: "vlm_huoshan_2_0_mini_thinking_vision", name: "豆包-2.0-Mini", maxInput: 40000, maxSingleInput: 40000, thinkable: true, vision: true, desc: "高性价比对话与简单任务（新增，40k 上下文）" },
  { id: "moma_glm_5_2", name: "GLM-5.2", maxInput: 40000, maxSingleInput: 40000, thinkable: true, vision: false, desc: "深度推理，复杂资料分析（新增，40k 上下文）" },
  { id: "jiutian", name: "九天大模型", maxInput: 9000, maxSingleInput: 9000, thinkable: false, vision: false, desc: "中国移动自研，行业增强与安全特性" },
];

// 别名归一化：小写 + 去掉非字母数字；剥离上游前缀后 modelType 与显示名可互匹配
const EXTRA_ALIASES = {
  jiutian: "jiutian",
  九天大模型: "jiutian",
  九天: "jiutian",
  // 保留 Seed-2.0-Lite 旧别名兼容已有客户端配置
  seed20lite: "vlm_huoshan_2_0_lite_thinking_vision",
  seed: "vlm_huoshan_2_0_lite_thinking_vision",
  vision: "vlm_huoshan_2_0_lite_thinking_vision",
  doubao20lite: "vlm_huoshan_2_0_lite_thinking_vision",
  doubao20mini: "vlm_huoshan_2_0_mini_thinking_vision",
  doubao: "vlm_huoshan_2_0_lite_thinking_vision",
  deepseekv41flash: "huoshan_deepseek_v4_1_flash",
  glm52: "moma_glm_5_2",
};

function normalize(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]/g, "");
}

function modelKey(id) {
  return normalize(String(id).replace(/^(blian_|huoshan_|vlm_|moma_)/, ""));
}

const LOOKUP = new Map();
for (const m of MODELS) {
  LOOKUP.set(normalize(m.id), m);
  LOOKUP.set(modelKey(m.id), m); // 剥前缀形式，如 qwen38max
  LOOKUP.set(normalize(m.name), m); // 显示名，如 glm53
  for (const [alias, target] of Object.entries(EXTRA_ALIASES)) {
    if (target === m.id) LOOKUP.set(normalize(alias), m);
  }
}

/** 解析调用方传入的模型名 → 模型对象；找不到返回 null */
export function resolveModel(name) {
  if (!name) return null;
  return LOOKUP.get(normalize(name)) || LOOKUP.get(modelKey(name)) || null;
}

/** OpenAI /v1/models 格式 */
export function openaiModels() {
  return {
    object: "list",
    data: MODELS.map((m) => ({
      id: m.id,
      object: "model",
      created: 1728864000,
      owned_by: "139-mail-lingxi",
      // 附加信息（非标准字段，方便客户端展示）
      display_name: m.name,
      max_input_chars: m.maxInput,
      max_single_message_chars: m.maxSingleInput || 50000,
      supports_thinking: m.thinkable,
      supports_vision: !!m.vision,
      description: m.desc,
    })),
  };
}
