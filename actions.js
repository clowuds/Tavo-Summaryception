// =============================================================
// Summaryception — actions.js (plugin entry) — v9.5.9, Tavo 1.12+
// Thin dispatcher. Every contribution (input / sidebar / last-message
// actions, chat + message hooks, generation hook, slash commands) is
// forwarded to the panel fragment (ui/panel-sc.html), which holds all core
// logic, through tavo.plugin custom events.
//
// v8.0: the panel also keeps the World Memory (typed story memory). It rides
// inside sc_summary.assembled and the recall-result block, so this entry
// needed no transport change: the fallback below already carries it when
// the panel does not answer in time.
//
// Custom event names may only contain letters, digits, '-' and '_':
//   sc-event           entry → panel  { type, nonce?, ...payload }
//        type: open | force | stop | clear | settings-changed
//              chat-opened | chat-closed | chat-updated
//              message-added | message-deleted | message-updated
//              status | recall-search | remember | recall-message
//   sc-ack             panel → entry  { nonce, type }  (receipt of a command)
//   sc-recall-request  entry → panel  { reqId, query }   (generation:prepare)
//   sc-recall-result   panel → entry  { reqId, block }   (block: native mode)
//
// Nothing in this file may throw while loading: a single exception makes
// Tavo drop the whole plugin ("failed to load") and every action goes dead.
// Each registration therefore goes through pluginCall()/pluginOn(), which
// log the one API that is missing or rejected and keep the rest alive.
// =============================================================
;(function () {
  'use strict';

  var PLUGIN_ID = 'com.bitbear.summaryception';
  var EVT_EVENT = 'sc-event';
  var EVT_ACK = 'sc-ack';
  var EVT_RECALL_REQUEST = 'sc-recall-request';
  var EVT_RECALL_RESULT = 'sc-recall-result';
  // generation:prepare has no host timeout — bound the pre-send recall here.
  var RECALL_TIMEOUT_MS = 4000;
  // A command the panel does not acknowledge within this time gets a toast
  // instead of silently doing nothing.
  var ACK_TIMEOUT_MS = 1500;

  var _ackTimers = {};
  var _ackSeq = 0;
  // Is the panel fragment listening? 'unknown' until it answers, 'alive' once
  // it does, 'dead' after a command went unacknowledged (cleared when the chat
  // is reopened). Only 'dead' short-circuits the pre-send recall.
  var _panelState = 'unknown';

  // ─── Logging + guarded registration

  function logError(what, err) {
    try {
      console.error('[sc] ' + what + ': ' + (err && err.message ? err.message: err));
    } catch (e) {}
  }

  function logWarn(msg) {
    try {
      console.warn('[sc] ' + msg);
    } catch (e) {}
  }

  function pluginApi(name) {
    return typeof tavo !== 'undefined' && tavo && tavo.plugin && typeof tavo.plugin[name] === 'function';
  }

  // Calls a tavo.plugin helper (onInputAction, onLastMessageAction, …).
  // `optional` marks helpers that are simply absent on some Tavo builds:
  // their absence is expected and is not reported.
  function pluginCall(name, args, what, optional) {
    try {
      if (!pluginApi(name)) {
        if (!optional) logError(what + ': tavo.plugin.' + name + ' is not available');
        return false;
      }
      tavo.plugin[name].apply(tavo.plugin, args);
      return true;
    } catch (e) {
      logError(what + ' (' + name + ')', e);
      return false;
    }
  }

  // Registers a hook or custom-event listener.
  function pluginOn(type, handler, what) {
    try {
      if (!pluginApi('on')) {
        logWarn('tavo.plugin.on is not available — ' + what + ' disabled');
        return false;
      }
      tavo.plugin.on(type, handler);
      return true;
    } catch (e) {
      logError(what + ' (' + type + ')', e);
      return false;
    }
  }

  function own(obj, key) {
    return Object.prototype.hasOwnProperty.call(obj, key);
  }

  function emit(type, data) {
    try {
      tavo.plugin.emit(type, data || {});
    } catch (e) {
      logError('emit ' + type, e);
    }
  }

  function tt(key, vars) {
    try {
      return tavo.plugin.i18n.t(key, vars);
    } catch (e) {
      return key;
    }
  }

  function toast(key, vars) {
    try {
      tavo.utils.toast(tt(key, vars));
    } catch (e) {}
  }

  // Sends a command to the panel. With ackMode true, a command the panel does
  // not acknowledge within ACK_TIMEOUT_MS is reported to the user with a toast
  // instead of silently doing nothing.
  function scEmit(type, extra, ackMode) {
    var data = { type: type };
    if (extra) {
      for (var k in extra) {
        if (own(extra, k) && extra[k] !== undefined) data[k] = extra[k];
      }
    }
    if (ackMode) {
      var nonce = 'sc' + Date.now().toString(36) + '_' + (++_ackSeq);
      data.nonce = nonce;
      _ackTimers[nonce] = setTimeout(function () {
        delete _ackTimers[nonce];
        // Nobody answered: the panel fragment is not mounted. Say so once per
        // command, and stop paying the recall timeout on later sends until the
        // panel announces itself or the chat is reopened.
        _panelState = 'dead';
        if (ackMode === true) toast('toast.panelUnreachable');
      }, ACK_TIMEOUT_MS);
    }
    emit(EVT_EVENT, data);
  }

  pluginOn(EVT_ACK, function (data) {
    if (!data) return;
    _panelState = 'alive';
    // { hello: true } is the panel announcing itself when its fragment is
    // mounted — Tavo injects chat fragments only after chat:opened, so the
    // entry cannot probe for them, it has to wait for this.
    if (data.hello) return;
    if (!data.nonce) return;
    if (_ackTimers[data.nonce]) {
      clearTimeout(_ackTimers[data.nonce]);
      delete _ackTimers[data.nonce];
    }
    // Confirm only once the panel has actually taken the command.
    if (data.type === 'force') toast('toast.forceTriggered');
    else if (data.type === 'stop') toast('toast.stopSignalSent');
  }, 'panel acknowledgements');

  // During a chat transition a chat-bound call rejects with
  // code 'conflict' / details.reason 'chat_runtime_not_ready' and "may be
  // issued again after the new runtime for the current chat is ready".
  // withConflictRetry re-runs the handler from the next chat:opened.
  function isRuntimeNotReady(err) {
    return !!err && err.code === 'conflict' && !!err.details && err.details.reason === 'chat_runtime_not_ready';
  }

  var _retryQueue = [];

  function withConflictRetry(fn) {
    var wrapped = async function (event) {
      try {
        await fn(event);
      } catch (err) {
        if (!isRuntimeNotReady(err)) {
          logError('hook handler failed', err);
          return;
        }
        if (_retryQueue.length >= 20) _retryQueue.shift();
        _retryQueue.push(function () {
          return wrapped(event);
        });
      }
    };
    return wrapped;
  }

  async function drainRetryQueue() {
    var queue = _retryQueue;
    _retryQueue = [];
    for (var i = 0; i < queue.length; i++) {
      try {
        await queue[i]();
      } catch (err) {
        logError('retried hook handler failed', err);
      }
    }
  }

  // ─── Action dispatchers

  pluginCall('onInputAction', ['sc-open-panel', openPanel], 'input action "Summaryception"');
  pluginCall('onSidebarAction', ['sc-open-panel', openPanel], 'sidebar action "Summaryception"');

  pluginCall('onInputAction', ['sc-force', forceSummarize], 'input action "Force Summarize"');
  pluginCall('onSidebarAction', ['sc-force', forceSummarize], 'sidebar action "Force Summarize"');

  pluginCall('onInputAction', ['sc-stop', stopSummarize], 'input action "Stop"');
  pluginCall('onSidebarAction', ['sc-stop', stopSummarize], 'sidebar action "Stop"');

  pluginCall('onInputAction', ['sc-clear', clearMemory], 'input action "Clear Memory"');
  pluginCall('onSidebarAction', ['sc-clear', clearMemory], 'sidebar action "Clear Memory"');

  pluginCall('onLastMessageAction', ['sc-remember', function (info) {
    scEmit('remember', { messageId: info && info.messageId }, true);
  }], 'last-message action "Remember"');

  pluginCall('onLastMessageAction', ['sc-recall', function (info) {
    scEmit('recall-message', { messageId: info && info.messageId }, true);
  }], 'last-message action "Recall"');

  // Not part of Tavo's plugin API (it exists in no Tavo build so far) — if a
  // build ever provides it, settings changes reach the panel at once.
  pluginCall('onSettingsChanged', [PLUGIN_ID, function () {
    scEmit('settings-changed');
  }], 'settings change notifications', true);

  // ─── Handlers

  function openPanel() {
    scEmit('open', null, true);
  }

  function forceSummarize() {
    // The confirmation toast is sent from the acknowledgement.
    scEmit('force', null, true);
  }

  function stopSummarize() {
    scEmit('stop', null, true);
  }

  function clearMemory() {
    // The panel routes this through its inline confirm — nothing is cleared
    // until the user confirms.
    scEmit('clear', null, true);
  }

  // ─── Chat + message notifications → panel
  // Hooks can only be registered from the entry script; the panel fragment
  // receives them as sc-event re-emits.

  pluginOn('chat:opened', withConflictRetry(async function (event) {
    var chatId = event && event.chatId;
    _panelState = 'unknown';
    // Fallback rebind: a panel instance that was mounted before this event
    // re-subscribes from the window event (a fragment that is only being
    // mounted now never sees any of this and syncs itself on init).
    try {
      window.dispatchEvent(new CustomEvent('sc-plugin-rebind', { detail: { chatId: chatId } }));
    } catch (e) {}
    scEmit('chat-opened', { chatId: chatId });
    await drainRetryQueue();
  }), 'chat:opened');

  pluginOn('chat:closed', withConflictRetry(function (event) {
    _panelState = 'unknown';
    scEmit('chat-closed', { chatId: event && event.chatId });
  }), 'chat:closed');

  pluginOn('chat:updated', withConflictRetry(function (event) {
    scEmit('chat-updated', { chatId: event && event.chatId });
  }), 'chat:updated');

  pluginOn('message:added', withConflictRetry(function (event) {
    var msg = (event && event.message) || {};
    scEmit('message-added', { id: msg.id, role: msg.role });
  }), 'message:added');

  pluginOn('message:deleted', withConflictRetry(function (event) {
    var msg = (event && event.message) || {};
    scEmit('message-deleted', { id: msg.id, role: msg.role });
  }), 'message:deleted');

  pluginOn('message:updated', withConflictRetry(function (event) {
    var msg = (event && event.message) || {};
    scEmit('message-updated', { id: msg.id, role: msg.role });
  }), 'message:updated');

  // ─── Pre-send recall bridge (generation:prepare)
  // The entry owns the hook, the panel owns the archive: ask the panel to run
  // recall for the outgoing message, then either inject the returned block
  // natively (injectionMode 'native') or rely on the panel having written
  // tavo.memory ('ltm', the default).

  var _recallSeq = 0;
  var _pendingRecall = null; // { reqId, settle } — one in-flight request

  function requestRecall(query, timeoutMs) {
    return new Promise(function (resolve) {
      var reqId = 'sc' + Date.now().toString(36) + '_' + (++_recallSeq);
      var timer = null;
      var settled = false;
      function settle(result) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (_pendingRecall && _pendingRecall.reqId === reqId) _pendingRecall = null;
        resolve(result);
      }
      timer = setTimeout(function () {
        // Nobody answered. This is not held against the panel: a recall can
        // legitimately take longer (vector search behind a confirmation
        // dialog), so only an unacknowledged command marks it as dead.
        settle(null);
      }, timeoutMs);
      // A newer send supersedes the previous request.
      if (_pendingRecall) _pendingRecall.settle(null);
      _pendingRecall = { reqId: reqId, settle: settle };
      emit(EVT_RECALL_REQUEST, { reqId: reqId, query: query });
    });
  }

  pluginOn(EVT_RECALL_RESULT, function (data) {
    if (data && data.reqId) _panelState = 'alive';
    if (_pendingRecall && data && data.reqId === _pendingRecall.reqId) _pendingRecall.settle(data);
  }, 'recall results');

  // The panel's shared settings keep their injection choices in the global
  // sc_config variable; those win over the plugin settings (the hub's
  // injection card), which are the base while the variable holds nothing.
  async function readPanelInjection() {
    try {
      var cfg = await tavo.variable.get('sc_config', 'global');
      return (cfg && typeof cfg === 'object') ? cfg: {};
    } catch (e) {
      return {};
    }
  }
  function readInjectionConfig(panel) {
    panel = panel || {};
    function pick(key, fallback) {
      var v = panel[key];
      if (v == null || v === '') v = tavo.plugin.config.get(key);
      return (v == null || v === '') ? fallback : v;
    }
    var cfg = { mode: 'ltm', position: 'afterChatHistory', depth: 0, role: 'system' };
    try {
      cfg.mode = pick('injectionMode', 'ltm');
      cfg.position = pick('injectionPosition', 'afterChatHistory');
      cfg.depth = Math.max(0, Math.floor(Number(pick('injectionDepth', 0)) || 0));
      cfg.role = pick('injectionRole', 'system');
    } catch (e) {}
    return cfg;
  }

  var RELATIVE_POSITIONS = {
    beforeMainPrompt: true,
    afterMainPrompt: true,
    beforeChatHistory: true,
    afterChatHistory: true
  };

  function mapPosition(cfg) {
    if (cfg.position === 'atDepth') return { type: 'atDepth', depth: cfg.depth };
    return { type: RELATIVE_POSITIONS[cfg.position] ? cfg.position: 'afterChatHistory' };
  }

  async function readSummaryFallback() {
    try {
      var summary = await tavo.variable.get('sc_summary', 'chat');
      var assembled = summary && typeof summary.assembled === 'string' ? summary.assembled.trim(): '';
      return assembled || null;
    } catch (e) {
      return null;
    }
  }

  pluginOn('generation:prepare', async function (event) {
    try {
      scEmit('generation-start');
      var cfg = readInjectionConfig(await readPanelInjection());
      if (cfg.mode !== 'native' && cfg.mode !== 'ltm') return;
      // A panel that is known not to be there must not cost every send its
      // full timeout — fall back at once until it answers again.
      var result = null;
      if (_panelState !== 'dead') {
        var query = typeof event.text === 'string' ? event.text.trim(): '';
        result = await requestRecall(query, RECALL_TIMEOUT_MS);
      }
      if (cfg.mode !== 'native') return; // ltm: the panel already wrote tavo.memory
      var block = result && typeof result.block === 'string' ? result.block.trim(): '';
      if (!block) block = await readSummaryFallback();
      if (!block) return;
      event.addContext({ text: block, role: cfg.role, position: mapPosition(cfg) });
    } catch (e) {
      logError('generation:prepare', e);
    }
  }, 'generation:prepare');

  // A reply is being generated between generation:prepare and one of these
  // three terminal hooks (exactly one fires per generation): the panel hides
  // the FAB and Remember / Recall while the last message's action bar is gone.
  function generationEnded() {
    return function () {
      scEmit('generation-end');
    };
  }
  pluginOn('generation:success', generationEnded(), 'generation:success');
  pluginOn('generation:error', generationEnded(), 'generation:error');
  pluginOn('generation:cancelled', generationEnded(), 'generation:cancelled');

  // ─── Slash commands (input:beforeSend)
  // /sc, /sc-force, /sc-stop, /sc-clear, /sc-panel, /sc-status, /sc-recall <query>

  var SLASH_RE = /^\/sc(?:-(\w+))?(?:\s+([\s\S]*))?$/i;
  var SLASH_TYPES = { force: 'force', stop: 'stop', clear: 'clear', panel: 'open', status: 'status' };

  pluginOn('input:beforeSend', function (event) {
    try {
      var enabled = true;
      try {
        enabled = tavo.plugin.config.get('slashCommands') !== false;
      } catch (e) {}
      if (!enabled || typeof event.text !== 'string') return;
      var m = SLASH_RE.exec(event.text.trim());
      if (!m) return; // ordinary text (including "/scx" or "/sc" inside prose) is untouched
      var sub = (m[1] || '').toLowerCase();
      var rest = (m[2] || '').trim();
      event.cancel('Summaryception');
      if (sub === 'recall') {
        scEmit('recall-search', { query: rest }, true);
        return;
      }
      if (SLASH_TYPES[sub]) {
        scEmit(SLASH_TYPES[sub], null, true);
        return;
      }
      toast('slash.help');
    } catch (e) {
      logError('input:beforeSend', e);
    }
  }, 'slash commands');
})();
