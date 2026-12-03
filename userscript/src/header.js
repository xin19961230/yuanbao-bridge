// ==UserScript==
// @name         Yuanbao Bridge — 元宝网页版本地工具桥
// @namespace    https://github.com/local/yuanbao-bridge
// @version      0.2.3
// @description  让元宝网页版通过 [[TOOL]] 标记调用本地受控工具（文件读写/命令执行）。需配合本地服务运行。
// @match        https://yuanbao.tencent.com/*
// @match        http://127.0.0.1:8765/mock*
// @match        http://localhost:8765/mock*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @connect      127.0.0.1
// @connect      localhost
// @run-at       document-idle
// @noframes
// ==/UserScript==
