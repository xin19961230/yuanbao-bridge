/*!
 * Yuanbao Bridge — 标记协议解析器（纯函数，零 DOM 依赖）
 * UMD：浏览器挂 window.YBParser；Node 走 module.exports（供 node:test）。
 *
 * 协议（RFC v2 §2.1）：
 *   [[TOOL]] <tool_name> <json-args> [[/TOOL]]
 *   提取规则：只执行回复中第一个工具调用；JSON 用字符串感知的括号匹配；
 *   内容中的 [[/TOOL]] 字面量不影响解析；不完整 → 交给调用方看门狗处理。
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  } else {
    root.YBParser = factory();
  }
}(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var START = '[[TOOL]]';
  var END = '[[/TOOL]]';
  var NAME_RE = /^[a-z_][a-z0-9_]*/;   // 仅小写工具名（RFC §2.1）
  var LINE_FALLBACK_TOOLS = { read_file: true, list_dir: true };

  function isWs(c) {
    return c === ' ' || c === '\t' || c === '\n' || c === '\r';
  }

  /**
   * 从字符串感知的括号匹配中提取 JSON 子串。
   * @returns {{end: number}|null} end 为闭合下标（含）；null 表示未闭合
   */
  function matchJson(text, start) {
    var depth = 0;
    var inStr = false;
    var esc = false;
    for (var i = start; i < text.length; i++) {
      var c = text[i];
      if (inStr) {
        if (esc) { esc = false; }
        else if (c === '\\') { esc = true; }
        else if (c === '"') { inStr = false; }
        continue;
      }
      if (c === '"') { inStr = true; }
      else if (c === '{' || c === '[') { depth++; }
      else if (c === '}' || c === ']') {
        depth--;
        if (depth === 0) { return { end: i }; }
      }
    }
    return null;
  }

  /**
   * 解析回复文本中的工具调用。
   * @returns {{kind:'none'}|{kind:'tool',tool:string,args:object}|
   *           {kind:'incomplete',tool?:string}|{kind:'error',tool?:string,reason:string}}
   */
  function parseToolCall(text) {
    if (typeof text !== 'string') { return { kind: 'none' }; }
    var i = text.indexOf(START);
    if (i === -1) { return { kind: 'none' }; }

    var pos = i + START.length;
    while (pos < text.length && isWs(text[pos])) { pos++; }

    var m = NAME_RE.exec(text.slice(pos));
    if (!m) { return { kind: 'incomplete' }; }
    var tool = m[0];
    pos += tool.length;
    while (pos < text.length && isWs(text[pos])) { pos++; }
    if (pos >= text.length) { return { kind: 'incomplete', tool: tool }; }

    if (text[pos] === '{') {
      var span = matchJson(text, pos);
      if (!span) { return { kind: 'incomplete', tool: tool }; }
      var jsonStr = text.slice(pos, span.end + 1);
      var args;
      try {
        args = JSON.parse(jsonStr);
      } catch (e) {
        return { kind: 'error', tool: tool, reason: 'json_parse_failed' };
      }
      var p = span.end + 1;
      while (p < text.length && isWs(text[p])) { p++; }
      if (!text.startsWith(END, p)) {
        // 剩余不足以构成完整 END → 仍可能是流式中途
        if (text.length - p < END.length) { return { kind: 'incomplete', tool: tool }; }
        return { kind: 'error', tool: tool, reason: 'missing_end_tag' };
      }
      return { kind: 'tool', tool: tool, args: args };
    }

    // 退化解析：仅 read_file / list_dir 允许"整行即路径"
    if (LINE_FALLBACK_TOOLS[tool]) {
      var lineEnd = text.indexOf('\n', pos);
      var endIdx = text.indexOf(END, pos);
      if (endIdx !== -1 && (lineEnd === -1 || endIdx < lineEnd)) { lineEnd = endIdx; }
      if (lineEnd === -1) { return { kind: 'incomplete', tool: tool }; }
      var path = text.slice(pos, lineEnd).trim();
      if (!path) { return { kind: 'error', tool: tool, reason: 'empty_path' }; }
      return { kind: 'tool', tool: tool, args: { path: path } };
    }
    return { kind: 'error', tool: tool, reason: 'fallback_not_allowed' };
  }

  /**
   * 结果消毒（RFC §2.1）：[[ → ⟦、]] → ⟧，并剥离 [[TOOL 字面量。
   * 掐断"模型字面复述注入标记"的最常见路径（P1-5）。
   */
  function sanitizeResult(s) {
    return String(s)
      .replace(/\[\[/g, '⟦')
      .replace(/\]\]/g, '⟧')
      .replace(/⟦\s*TOOL/gi, '⟦tool');
  }

  return {
    parseToolCall: parseToolCall,
    sanitizeResult: sanitizeResult,
    START: START,
    END: END
  };
}));
