(function () {
  'use strict';

  var THINKING = '[class*="think" i], [class*="reason" i], [class*="thought" i], details[class*="think" i]';
  var ASSISTANT = '.agent-chat__list__item--ai, .agent-chat__bubble--ai, [data-speaker="ai"], [data-role="assistant"]';
  var USER = '.agent-chat__list__item--human, .agent-chat__bubble--human, [data-speaker="human"], [class*="user"], [class*="mine"], [data-role="user"]';
  var INPUT = '.ql-editor[contenteditable="true"], textarea, [contenteditable="true"]';
  var SEND = '#yuanbao-send-btn, [class*="SendButton_sendButton"], button[type="submit"], [class*="send"]';
  var STOP = '#yuanbao-send-btn[class*="SendButton_sendStop__"], [aria-label*="停止"], [aria-label*="Stop"]';

  function visible(el) {
    return el && (el.offsetParent !== null || el.getClientRects().length > 0);
  }

  function findInput() {
    var list = document.querySelectorAll(INPUT);
    for (var i = list.length - 1; i >= 0; i--) if (visible(list[i])) return list[i];
    return null;
  }

  function inputText(el) {
    if (!el) return '';
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value;
    function walk(node) {
      if (node.nodeType === 3) return node.data;
      if (node.nodeType !== 1) return '';
      if (node.tagName === 'BR') return '\n';
      if (node.childNodes.length === 1 && node.firstChild.nodeName === 'BR') return '';
      var text = '';
      var previousBlock = false;
      Array.prototype.forEach.call(node.childNodes, function (child, index) {
        var block = child.nodeType === 1 && /^(P|DIV|LI|PRE|H[1-6])$/.test(child.tagName);
        if (index > 0 && (block || previousBlock)) text += '\n';
        text += walk(child);
        previousBlock = block;
      });
      return text;
    }
    return walk(el);
  }

  function normalize(text) {
    return String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  }

  function setInputValue(el, text) {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      var proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    el.focus();
    var selection = window.getSelection();
    var range = document.createRange();
    range.selectNodeContents(el);
    selection.removeAllRanges();
    selection.addRange(range);
    var inserted = false;
    try { inserted = document.execCommand('insertText', false, text); } catch (e) { inserted = false; }
    if (!inserted || normalize(inputText(el)) !== normalize(text)) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
    }
  }

  function findSendButton() {
    var list = document.querySelectorAll(SEND);
    for (var i = list.length - 1; i >= 0; i--) {
      var el = list[i];
      if (!visible(el)) continue;
      if (el.disabled) continue;
      if (el.getAttribute('aria-disabled') === 'true') continue;
      if (/disabled|sendStop/i.test(el.className || '')) continue;
      return el;
    }
    return null;
  }

  function isGenerating() {
    var list = document.querySelectorAll(STOP);
    for (var i = 0; i < list.length; i++) if (visible(list[i])) return true;
    return false;
  }

  function clickSend(input) {
    var button = findSendButton();
    if (button) { button.click(); return; }
    if (input) input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true }));
  }

  function items() {
    var selectors = ['.agent-chat__list__item', '[data-speaker]', '.agent-chat__bubble__content', '[class*="bubble"]'];
    for (var i = 0; i < selectors.length; i++) {
      var nodes = document.querySelectorAll(selectors[i]);
      if (nodes.length) return Array.prototype.slice.call(nodes);
    }
    return [];
  }

  function isUserItem(el) {
    try { return !!el.closest(USER); } catch (e) { return false; }
  }

  function isAssistantItem(el) {
    try { return !!el.closest(ASSISTANT); } catch (e) { return false; }
  }

  function findAnchor(marker) {
    var all = items();
    for (var i = all.length - 1; i >= 0; i--) {
      var el = all[i];
      if (!isUserItem(el)) continue;
      if ((el.innerText || el.textContent || '').indexOf(marker) !== -1) return el;
    }
    return null;
  }

  function domToText(node) {
    if (!node) return '';
    if (node.nodeType === 3) return node.data;
    if (node.nodeType !== 1) return '';
    if (node.tagName === 'BR') return '\n';
    var tag = node.tagName;
    var block = /^(P|DIV|LI|TR|H[1-6]|BLOCKQUOTE|SECTION|ARTICLE|PRE|HR)$/.test(tag);
    var text = '';
    if (tag === 'TD' || tag === 'TH') text += '';
    Array.prototype.forEach.call(node.childNodes, function (child) {
      if (child.nodeType === 1) {
        if (child.matches && child.matches(THINKING)) return;
        if (child.hasAttribute && child.hasAttribute('data-yba-internal-host')) return;
      }
      text += domToText(child);
    });
    if (tag === 'TD' || tag === 'TH') text += '\t';
    return block ? text + '\n' : text;
  }

  function cleanText(el) {
    var clone = el.cloneNode(true);
    Array.prototype.forEach.call(clone.querySelectorAll(THINKING), function (node) { node.remove(); });
    Array.prototype.forEach.call(clone.querySelectorAll('[data-yba-internal-host]'), function (node) { node.remove(); });
    return domToText(clone).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  }

  function collectSince(anchor) {
    var all = items();
    var start = all.indexOf(anchor);
    if (start === -1) return { found: false, assistants: [], rightUser: null, tail: [] };
    var assistants = [];
    var rightUser = null;
    var tail = [];
    for (var i = start + 1; i < all.length; i++) {
      var el = all[i];
      if (isUserItem(el)) { rightUser = el; break; }
      tail.push(el);
      if (isAssistantItem(el)) {
        var text = cleanText(el);
        if (text) assistants.push({ el: el, text: text });
      }
    }
    return { found: true, assistants: assistants, rightUser: rightUser, tail: tail };
  }

  function signatureOf(tail) {
    var text = '';
    var height = 0;
    for (var i = 0; i < tail.length; i++) {
      text += (tail[i].innerText || tail[i].textContent || '');
      height += tail[i].getBoundingClientRect ? Math.round(tail[i].getBoundingClientRect().height) : 0;
    }
    return text.length + ':' + tail.length + ':' + height + ':' + text.slice(-120);
  }

  function looksLikePlaceholder(text) {
    return /正在深度思考|思考中|正在生成|请稍候/.test(text) && text.length < 40;
  }

  function sendInternal(prompt, marker) {
    return new Promise(function (resolve) {
      var input = findInput();
      if (!input) { resolve({ ok: false, reason: 'no_input' }); return; }
      var draft = inputText(input);
      if (normalize(draft) && normalize(draft).indexOf('YBA-INTERNAL') === -1) {
        resolve({ ok: false, reason: 'draft_present', draft: draft });
        return;
      }
      if (isGenerating()) { resolve({ ok: false, reason: 'generating' }); return; }
      setInputValue(input, prompt);
      function attempt(retry) {
        var current = inputText(input);
        if (normalize(current).indexOf(normalize(marker)) === -1) {
          if (retry) {
            setInputValue(input, prompt);
            setTimeout(function () { attempt(false); }, 500);
            return;
          }
          resolve({ ok: false, reason: 'fill_failed', current: normalize(current).slice(0, 160), expected: normalize(marker) });
          return;
        }
        clickSend(input);
        setTimeout(function () {
          var after = inputText(input);
          var anchor = findAnchor(marker);
          if (anchor || !normalize(after)) resolve({ ok: true, anchor: anchor });
          else {
            clickSend(input);
            setTimeout(function () {
              resolve({ ok: true, anchor: findAnchor(marker) });
            }, 800);
          }
        }, 1200);
      }
      setTimeout(function () { attempt(true); }, 500);
    });
  }

  function waitReply(anchor, marker, options) {
    var deadline = options && options.deadline || Date.now() + 110000;
    var stopSignal = options && options.signal || { cancelled: false };
    var started = Date.now();
    var lastSignature = '';
    var stableSince = 0;
    return new Promise(function (resolve) {
      function tick() {
        if (stopSignal.cancelled) { resolve({ cancelled: true }); return; }
        if (Date.now() > deadline) { resolve({ timeout: true }); return; }
        if (!document.body.contains(anchor)) { resolve({ anchorLost: true, reason: 'anchor_removed' }); return; }
        var collected = collectSince(anchor);
        if (!collected.found) { resolve({ anchorLost: true, reason: 'anchor_missing' }); return; }
        if (collected.rightUser) {
          if (!collected.assistants.length) { resolve({ anchorLost: true, reason: 'user_message' }); return; }
        }
        if (collected.assistants.length) {
          var text = collected.assistants.map(function (item) { return item.text; }).join('\n');
          var signature = signatureOf(collected.tail);
          if (signature !== lastSignature) { lastSignature = signature; stableSince = Date.now(); }
          var actionMode = text.indexOf('"request_id"') !== -1;
          var stableMs = actionMode ? 3000 : 4000;
          var generating = isGenerating();
          if (!generating && Date.now() - stableSince >= stableMs && !looksLikePlaceholder(text)) {
            resolve({ text: text, domComplete: true, assistantCount: collected.assistants.length });
            return;
          }
        }
        setTimeout(tick, 300);
      }
      tick();
    });
  }

  function stopGenerating() {
    var list = document.querySelectorAll(STOP);
    for (var i = 0; i < list.length; i++) {
      if (visible(list[i])) { list[i].click(); return true; }
    }
    return false;
  }

  function foldInternal(marker, taskId) {
    var all = items();
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      var text = el.innerText || el.textContent || '';
      if (isUserItem(el) && text.indexOf(marker) !== -1) {
        el.setAttribute('data-yba-internal', '1');
      } else if (isAssistantItem(el) && /"request_id"\s*:/.test(text) && text.length < 2000) {
        el.setAttribute('data-yba-internal', '1');
      } else if (el.getAttribute('data-yba-internal') === '1' && !/"request_id"\s*:/.test(text) && text.indexOf(marker) === -1) {
        el.removeAttribute('data-yba-internal');
      }
    }
  }

  function installStyles() {
    if (document.getElementById('yba-internal-style')) return;
    var style = document.createElement('style');
    style.id = 'yba-internal-style';
    style.textContent = [
      'html:not(.yba-show-raw) [data-yba-internal="1"] { display:none !important; }',
      '#yba-agent-panel { position:fixed; right:16px; bottom:16px; z-index:2147483647; width:min(380px,calc(100vw - 32px)); box-sizing:border-box; background:#20242b; color:#f4f6fa; border:1px solid #536078; border-radius:10px; padding:12px; font:13px/1.5 sans-serif; box-shadow:0 4px 20px #0004; }',
      '#yba-agent-panel button { padding:4px 9px; margin:0 6px 6px 0; cursor:pointer; }',
      '#yba-agent-events { max-height:240px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; font:12px/1.5 monospace; background:#171a20; padding:6px; border-radius:6px; }'
    ].join('\n');
    document.head.appendChild(style);
  }

  window.YBADom = {
    findInput: findInput,
    inputText: inputText,
    setInputValue: setInputValue,
    findSendButton: findSendButton,
    isGenerating: isGenerating,
    sendInternal: sendInternal,
    waitReply: waitReply,
    stopGenerating: stopGenerating,
    findAnchor: findAnchor,
    foldInternal: foldInternal,
    installStyles: installStyles,
    normalize: normalize,
    isUserItem: isUserItem,
    isAssistantItem: isAssistantItem,
    collectSince: collectSince
  };
}());
