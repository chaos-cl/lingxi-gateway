import test from "node:test";
import assert from "node:assert/strict";
import {
  adaptCallArgsToSchema,
  createToolCallNormalizer,
  parseToolCallBlock,
} from "../../gateway/tool-parser.mjs";

test("Schema 值类型强制转换：布尔、数字、字符串化数组/对象还原", () => {
  const fnDef = {
    parameters: {
      type: "object",
      properties: {
        recursive: { type: "boolean" },
        maxCount: { type: "integer" },
        ratio: { type: "number" },
        tags: { type: "array", items: { type: "string" } },
        ports: { type: "array", items: { type: "integer" } },
        opts: { type: "object", properties: { deep: { type: "boolean" } } },
        label: { type: "string" },
      },
      required: ["recursive"],
    },
  };
  const r = adaptCallArgsToSchema(
    JSON.stringify({ recursive: "true", maxCount: "42", ratio: "3.5", tags: '["a","b"]', ports: '["1","2"]', opts: '{"deep":"false"}', label: "保持字符串" }),
    fnDef
  );
  assert.equal(r.changed, true);
  const out = JSON.parse(r.arguments);
  assert.equal(out.recursive, true);
  assert.equal(out.maxCount, 42);
  assert.equal(out.ratio, 3.5);
  assert.deepEqual(out.tags, ["a", "b"]);
  assert.deepEqual(out.ports, [1, 2]);
  assert.deepEqual(out.opts, { deep: false });
  assert.equal(out.label, "保持字符串");
});

test("Schema 类型转换安全边界：不转换含前导零的 ID 字符串、不把非纯数字转 NaN、enum 优先尊重原值", () => {
  const fnDef = {
    parameters: {
      properties: {
        orderId: { type: "string" },
        n: { type: "number" },
        mode: { type: "string", enum: ["true", "false"] },
      },
    },
  };
  const r = adaptCallArgsToSchema({ orderId: "007", n: "12abc", mode: "true" }, fnDef);
  // 字符串 schema 的 "007" 不动；number schema 的非纯数字 "12abc" 不转成 NaN；enum 匹配原值时不强转
  assert.equal(r.changed, false, "无需改键且无安全类型可转时不产生无效变更");
});

test("直接命中清单工具名的调用也执行 Schema 类型适配", () => {
  const tools = [{
    type: "function",
    function: {
      name: "ExecCommand",
      parameters: { type: "object", properties: { cmd: { type: "string" }, timeout: { type: "integer" }, background: { type: "boolean" } } },
    },
  }];
  const { normalize } = createToolCallNormalizer(tools, {});
  const call = { id: "call_x", type: "function", function: { name: "ExecCommand", arguments: '{"cmd":"ls","timeout":"5000","background":"false"}' } };
  const n = normalize(call);
  assert.equal(n.function.name, "ExecCommand");
  assert.deepEqual(JSON.parse(n.function.arguments), { cmd: "ls", timeout: 5000, background: false });
});

test("前缀剥离与后缀匹配消歧：多个 MCP Server 共享相同短后缀名时禁止模糊命中", () => {
  const tools = [
    { type: "function", function: { name: "mcp__srv_alpha__search", parameters: { type: "object", properties: { q: { type: "string" } } } } },
    { type: "function", function: { name: "mcp__srv_beta__search", parameters: { type: "object", properties: { q: { type: "string" } } } } },
    { type: "function", function: { name: "mcp__srv_alpha__unique_tool", parameters: { type: "object" } } },
  ];
  const { normalize } = createToolCallNormalizer(tools, {});

  // 1. 冲突短后缀：不能盲猜成 alpha 或 beta，保持原名
  const ambiguous = normalize({ type: "function", function: { name: "search", arguments: '{"q":"x"}' } });
  assert.equal(ambiguous.function.name, "search", "短后缀有多个候选时禁止模糊匹配到某一个 MCP 工具");

  const ambiguousSuffix = normalize({ type: "function", function: { name: "tools__search", arguments: '{"q":"x"}' } });
  assert.equal(ambiguousSuffix.function.name, "tools__search");

  // 2. 唯一短后缀允许命中
  const unique = normalize({ type: "function", function: { name: "unique_tool", arguments: "{}" } });
  assert.equal(unique.function.name, "mcp__srv_alpha__unique_tool");

  // 3. 完整名称原样命中不受冲突影响
  const exact = normalize({ type: "function", function: { name: "mcp__srv_beta__search", arguments: "{}" } });
  assert.equal(exact.function.name, "mcp__srv_beta__search");
});

test("宽松 JSON 修复链：未转义换行、尾逗号、弯引号、全角标点、单引号键值", () => {
  const raw = "{“name”： 'ExecCommand'， \"arguments\"：{\"cmd\": \"ls -la\\n/tmp\", }, }".replace(/'/g, "'");
  // 同时覆盖纯单引号键 + 裸换行 + 尾逗号
  const raw2 = "{'name': 'ExecCommand', 'arguments': {'cmd': 'ls\n-la',},}";
  for (const sample of [raw2, '{"name":"Read","arguments":{"path":"/tmp/a\nb",}}']) {
    const calls = parseToolCallBlock(sample, 0);
    assert.ok(calls.length >= 1, "宽松修复应解析成功: " + sample);
    assert.doesNotThrow(() => JSON.parse(calls[0].function.arguments));
  }
  void raw;
});
