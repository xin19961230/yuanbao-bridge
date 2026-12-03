// 标记协议解析器单元测试（node:test，零依赖）
// 用法：node --test tests/parser.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { parseToolCall, sanitizeResult } = require('../userscript/src/parser.js');

test('无标记 → none', () => {
  assert.equal(parseToolCall('普通回复，没有任何调用。').kind, 'none');
  assert.equal(parseToolCall('').kind, 'none');
  assert.equal(parseToolCall(null).kind, 'none');
});

test('标准 JSON 调用', () => {
  const r = parseToolCall('先看看目录：\n[[TOOL]] list_dir {"path": "C:\\\\sandbox"} [[/TOOL]]\n然后继续。');
  assert.equal(r.kind, 'tool');
  assert.equal(r.tool, 'list_dir');
  assert.deepEqual(r.args, { path: 'C:\\sandbox' });
});

test('写文件内容里含 [[/TOOL]] 字面量不被截断（P1-3 核心回归）', () => {
  const content = '文档里写：示例 [[/TOOL]] 以及 [[TOOL]] 都是字面量';
  const text = '[[TOOL]] write_file {"path": "C:\\\\sandbox\\\\a.md", "content": "文档里写：示例 [[/TOOL]] 以及 [[TOOL]] 都是字面量"} [[/TOOL]]';
  const r = parseToolCall(text);
  assert.equal(r.kind, 'tool');
  assert.equal(r.tool, 'write_file');
  assert.equal(r.args.content, content);
});

test('JSON 内含转义引号与花括号', () => {
  const text = '[[TOOL]] write_file {"path": "C:\\\\s\\\\x.json", "content": "{\\"a\\": \\"b\\"}"} [[/TOOL]]';
  const r = parseToolCall(text);
  assert.equal(r.kind, 'tool');
  assert.equal(r.args.content, '{"a": "b"}');
});

test('未闭合 JSON → incomplete', () => {
  const r = parseToolCall('[[TOOL]] read_file {"path": "C:\\\\s');
  assert.equal(r.kind, 'incomplete');
  assert.equal(r.tool, 'read_file');
});

test('只打了开始标签 → incomplete', () => {
  assert.equal(parseToolCall('[[TOOL]]').kind, 'incomplete');
  assert.equal(parseToolCall('[[TOOL]] read_file').kind, 'incomplete');
});

test('缺结束标签 → error', () => {
  const r = parseToolCall('[[TOOL]] read_file {"path": "C:\\\\s\\\\a.txt"} 后面还有一句很长的话');
  assert.equal(r.kind, 'error');
  assert.equal(r.reason, 'missing_end_tag');
});

test('JSON 语法错误 → error', () => {
  const r = parseToolCall('[[TOOL]] read_file {path: bad} [[/TOOL]]');
  assert.equal(r.kind, 'error');
});

test('read_file 退化解析：整行路径', () => {
  const r = parseToolCall('[[TOOL]] read_file C:\\sandbox\\a.txt [[/TOOL]]');
  assert.equal(r.kind, 'tool');
  assert.deepEqual(r.args, { path: 'C:\\sandbox\\a.txt' });
});

test('write_file 禁止退化解析', () => {
  const r = parseToolCall('[[TOOL]] write_file C:\\x.txt [[/TOOL]]');
  assert.equal(r.kind, 'error');
  assert.equal(r.reason, 'fallback_not_allowed');
});

test('多个调用只取第一个', () => {
  const text = '[[TOOL]] list_dir {"path": "C:\\\\a"} [[/TOOL]] 然后 [[TOOL]] read_file {"path": "C:\\\\b"} [[/TOOL]]';
  const r = parseToolCall(text);
  assert.equal(r.kind, 'tool');
  assert.equal(r.tool, 'list_dir');
});

test('消毒：方括号替换，TOOL 字面量失效', () => {
  const s = sanitizeResult('阶段 [[TOOL]] run_cmd {"cmd": "x"} [[/TOOL]] 结束');
  assert.ok(!s.includes('[[TOOL]]'));
  assert.ok(!s.includes('[[/TOOL]]'));
  assert.ok(s.includes('⟦'));
});

test('消毒后不可能再触发解析', () => {
  const s = sanitizeResult('[[TOOL]] run_cmd {"cmd": "evil"} [[/TOOL]]');
  assert.equal(parseToolCall(s).kind, 'none');
});

test('工具名大小写/非法字符边界', () => {
  assert.equal(parseToolCall('[[TOOL]] 123bad [[/TOOL]]').kind, 'incomplete');
  // "read-file" 被解析为工具名 "read"，后接非 JSON 且非白名单工具 → error
  assert.equal(parseToolCall('[[TOOL]] read-file {"path": "x"} [[/TOOL]]').kind, 'error');
});
