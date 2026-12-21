/* ============================================================
   VALENCE GARAGE. AI engine router. js/aiengine.js (v13)

   One small brain-router for the Clinic:

     narrateAudio(features, ranked, hooks)   audio diagnosis prose
     analyzePhoto(file, hooks)               photo diagnosis
     setKey / getKey / clearKey / status     Gemini key management
     test(cb)                                one-shot key sanity check

   Engine order:
     1. Gemini through the Valence Cloudflare Worker (PROXY_URL), which
        holds the API key server side, with token streaming, so the user
        watches the model think. A key stored in localStorage still
        overrides the proxy if one exists, but the app offers no way to
        enter one.
     2. The knowledge base itself composes a deterministic writeup
        (never a dead end, still expert, just not generative).

   There is no on-device model. One was considered and rejected: about
   a gigabyte to download, slow and hot on a phone, and worse than the
   writeup in step 2.

   Photos: Gemini has eyes; without a key the local color/pattern
   analyzer (VGKnowledge.localPhotoAnalysis) reads the image and
   the text engines write around its findings.

   Never throws; every path ends in hooks.done or hooks.error.
   ============================================================ */
(function () {
  'use strict';

  var KEY_STORE = 'vg-gemini-key';
  // 'gemini-flash-latest' tracks Google's current free-tier flash model.
  // Pinned model names (2.0-flash, 2.5-flash) are closed to new keys.
  var MODEL = 'gemini-flash-latest';
  var BASE = 'https://generativelanguage.googleapis.com/v1beta/models/';

  // Cloudflare Worker proxy: when set, every user gets AI with no key at
  // all — the key lives server-side as a Worker secret. A locally pasted
  // key still wins (it is the user's own quota). Filled at deploy time.
  var PROXY_URL = 'https://valence-ai.aanyascgarg.workers.dev';

  function getKey() {
    try { return localStorage.getItem(KEY_STORE) || ''; } catch (e) { return ''; }
  }
  function setKey(k) {
    try {
      if (k) localStorage.setItem(KEY_STORE, k.trim());
      else localStorage.removeItem(KEY_STORE);
    } catch (e) { }
  }

  function haveGemini() {
    return !!getKey() || !!PROXY_URL;
  }

  function status() {
    return haveGemini() ? 'gemini' : 'local';
  }

  // ---- Gemini streaming ------------------------------------------------------

  // How long to wait before giving up on the AI. Without these, a Gemini
  // stall (seen in production: a 503 "high demand", then requests that never
  // answered at all) left Val on "Thinking" forever, because nothing ever
  // rejected and the offline fallback never got its turn.
  //   FIRST_TOKEN_MS: from send to the first word of the answer. Generous,
  //     because the model thinks silently before it writes.
  //   IDLE_MS: the longest gap allowed between words once it has started.
  var FIRST_TOKEN_MS = 20000;
  var IDLE_MS = 15000;

  // Wraps the raw stream with those two deadlines. If the answer stalls after
  // some text has arrived, the partial answer is kept rather than thrown away;
  // if nothing arrived, it rejects so callers fall back to the offline brain.
  function geminiStream(parts, onToken) {
    var ctl = (typeof AbortController === 'function') ? new AbortController() : null;
    var got = '';
    var timer = null;
    var settled = false;

    return new Promise(function (resolve, reject) {
      function finish(fn, v) {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(v);
      }
      function arm(ms) {
        if (timer) clearTimeout(timer);
        timer = setTimeout(function () {
          try { if (ctl) ctl.abort(); } catch (e) { }
          if (got) finish(resolve, got);
          else finish(reject, new Error('Gemini timed out'));
        }, ms);
      }
      arm(FIRST_TOKEN_MS);
      rawStream(parts, function (t) {
        if (settled) return;
        got += t;
        arm(IDLE_MS);
        if (onToken) onToken(t);
      }, ctl ? ctl.signal : undefined).then(function (full) {
        finish(resolve, full);
      }, function (err) {
        finish(reject, err);
      });
    });
  }

  function rawStream(parts, onToken, signal) {
    var key = getKey();
    var url, payload;
    if (key) {
      url = BASE + MODEL + ':streamGenerateContent?alt=sse&key=' +
        encodeURIComponent(key);
      payload = {
        contents: [{ role: 'user', parts: parts }],
        // NO thinkingConfig. 'gemini-flash-latest' now resolves to a model that
        // REJECTS thinkingBudget 0 with 400 INVALID_ARGUMENT (it insists on
        // thinking). Zeroing it used to be required to stop the whole budget
        // going to thought tokens; the current model returns answer text
        // normally, so we simply leave the budget alone and give the reply
        // generous room, since thought tokens are billed against this cap.
        generationConfig: {
          temperature: 0.6,
          maxOutputTokens: 2048
        }
      };
    } else {
      // Worker proxy: same SSE stream out the other side, key never here.
      url = PROXY_URL;
      payload = { parts: parts };
    }
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: signal
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          throw new Error('Gemini ' + res.status + ': ' + t.slice(0, 140));
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder();
      var buf = '';
      var full = '';
      function pump() {
        return reader.read().then(function (step) {
          if (step.done) return full;
          buf += dec.decode(step.value, { stream: true });
          var lines = buf.split('\n');
          buf = lines.pop();
          lines.forEach(function (line) {
            line = line.trim();
            if (line.indexOf('data:') !== 0) return;
            var payload = line.slice(5).trim();
            if (!payload || payload === '[DONE]') return;
            try {
              var j = JSON.parse(payload);
              var txt = j.candidates && j.candidates[0] &&
                j.candidates[0].content && j.candidates[0].content.parts &&
                j.candidates[0].content.parts[0] &&
                j.candidates[0].content.parts[0].text;
              if (txt) { full += txt; if (onToken) onToken(txt); }
            } catch (e) { /* partial frame, ignore */ }
          });
          return pump();
        });
      }
      return pump();
    });
  }

  // ---- deterministic knowledge writeup (the never-fails floor) ---------------

  function composeLocalAudio(f, ranked) {
    var K = window.VGKnowledge;
    var top = ranked[0];
    var lib = (K.FAULT_LIBRARY || []).filter(function (d) {
      return d.id === top.id;
    })[0];
    var out = 'Likeliest match: ' + top.name + ' (' + top.confidence +
      '% of classifier weight). ' + (lib ? lib.sound : '') + '\n\n';
    if (lib) {
      out += 'Typical causes: ' + lib.causes.join('; ') + '.\n\n' +
        'Urgency: ' + lib.urgency + '\n\n' +
        'At the counter: ' + lib.fairShop + '\n\n' +
        'Costs nothing to check first: ' + lib.diy.join(' ') + '\n\n' +
        'To be sure, answer these: ' + lib.followUps.join(' ');
    }
    if (ranked.length > 1) {
      out += '\n\nAlso plausible: ' + ranked.slice(1).map(function (r) {
        return r.name + ' (' + r.confidence + '%)';
      }).join(', ') + '.';
    }
    return out;
  }

  function composeLocalPhoto(findings) {
    if (!findings || !findings.length) {
      return 'The offline analyzer found no strong fluid-color or wear ' +
        'signature in this photo. It only recognizes fluid colors, oil films ' +
        'and rust tones. Connect to the internet and send the photo again ' +
        'for a full read of what it shows.';
    }
    var out = 'Offline analysis: the photo shows ' +
      findings.join('; also, ') + '.';
    out += '\n\nThis offline reading looks at colors and patterns, not ' +
      'context. Connect to the internet and send the photo again for a full ' +
      'diagnosis in plain language.';
    return out;
  }

  // ---- public: audio narration -------------------------------------------------

  function narrateAudio(f, ranked, hooks) {
    hooks = hooks || {};
    var prompt = window.VGKnowledge.buildAudioPrompt(f, ranked);

    if (haveGemini()) {
      if (hooks.engine) hooks.engine(getKey() ? 'Gemini · free tier' : 'Gemini · built-in');
      geminiStream([{ text: prompt }], hooks.token).then(function (full) {
        if (hooks.done) hooks.done(full, 'gemini');
      }, function (err) {
        // Key present but call failed: drop to local chain, tell the user.
        if (hooks.engine) hooks.engine('Gemini failed (' + err.message +
          '), using local engine');
        narrateLocal(f, ranked, hooks);
      });
      return;
    }
    narrateLocal(f, ranked, hooks);
  }

  // No connection, or the call failed: the knowledge base writes the piece
  // itself. There is no second model to try. An on-device model was weighed
  // and dropped: roughly a gigabyte to download, slow on a phone, and weaker
  // than the writeup below.
  function narrateLocal(f, ranked, hooks) {
    if (hooks.engine) hooks.engine('Knowledge base · offline');
    var text = composeLocalAudio(f, ranked);
    if (hooks.token) hooks.token(text);
    if (hooks.done) hooks.done(text, 'knowledge');
  }

  // ---- public: photo analysis ----------------------------------------------------

  function fileToJpegBase64(file, maxSide) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        try {
          var scale = Math.min(1, (maxSide || 1024) / Math.max(img.width, img.height));
          var c = document.createElement('canvas');
          c.width = Math.round(img.width * scale);
          c.height = Math.round(img.height * scale);
          var ctx = c.getContext('2d');
          ctx.drawImage(img, 0, 0, c.width, c.height);
          var dataUrl = c.toDataURL('image/jpeg', 0.85);
          URL.revokeObjectURL(url);
          resolve({
            b64: dataUrl.split(',')[1],
            imageData: ctx.getImageData(0, 0, c.width, c.height),
            previewUrl: dataUrl
          });
        } catch (e) { reject(e); }
      };
      img.onerror = function () { reject(new Error('unreadable image')); };
      img.src = url;
    });
  }

  function analyzePhoto(file, hooks) {
    hooks = hooks || {};
    fileToJpegBase64(file, 1024).then(function (pack) {
      if (hooks.preview) hooks.preview(pack.previewUrl);
      var findings = [];
      try {
        findings = window.VGKnowledge.localPhotoAnalysis(pack.imageData);
      } catch (e) { }

      if (haveGemini()) {
        if (hooks.engine) hooks.engine(getKey() ? 'Gemini vision · free tier' : 'Gemini vision · built-in');
        var prompt = window.VGKnowledge.buildPhotoPrompt(findings);
        geminiStream([
          { text: prompt },
          { inline_data: { mime_type: 'image/jpeg', data: pack.b64 } }
        ], hooks.token).then(function (full) {
          if (hooks.done) hooks.done(full, 'gemini');
        }, function (err) {
          if (hooks.engine) hooks.engine('Gemini failed (' + err.message +
            '), local analyzer only');
          localOut(findings);
        });
        return;
      }
      localOut(findings);

      function localOut(fnd) {
        if (hooks.engine) hooks.engine('Local color analyzer · no key');
        var text = composeLocalPhoto(fnd);
        if (hooks.token) hooks.token(text);
        if (hooks.done) hooks.done(text, 'local');
      }
    }, function (err) {
      if (hooks.error) hooks.error('Could not read that image: ' + err.message);
    });
  }

  // ---- public: open conversation (the Advisor's brain) -----------------------------
  //
  // The Advisor used to run a 1B on-device model (WebLLM), which meant a
  // several-hundred-megabyte download and a warmup that phones simply could not
  // finish. It now shares this engine, so replies arrive in about a second on
  // any device and the reasoning is frontier grade.
  //
  // The Worker proxy accepts a single user turn, so multi-turn context travels
  // as a flattened transcript. That keeps the deployed proxy unchanged and
  // works identically whether the caller has their own key or not.
  function chat(systemPrompt, history, userText, hooks) {
    hooks = hooks || {};
    if (!haveGemini()) {
      if (hooks.error) hooks.error('AI unavailable');
      return;
    }
    var lines = [systemPrompt, ''];
    if (history && history.length) {
      lines.push('The conversation so far:');
      for (var i = 0; i < history.length; i++) {
        var m = history[i];
        lines.push((m.role === 'user' ? 'Owner: ' : 'Advisor: ') + m.content);
      }
      lines.push('');
    }
    lines.push('Owner: ' + userText);
    lines.push('Advisor:');

    geminiStream([{ text: lines.join('\n') }], hooks.token).then(function (full) {
      var text = (full || '').trim();
      if (!text) {
        if (hooks.error) hooks.error('empty reply');
        return;
      }
      if (hooks.done) hooks.done(text);
    }, function (err) {
      if (hooks.error) hooks.error(err && err.message ? err.message : String(err));
    });
  }

  // ---- key sanity test --------------------------------------------------------------

  function test(cb) {
    if (!getKey()) { cb('No key saved.'); return; }
    fetch(BASE + MODEL + ':generateContent?key=' + encodeURIComponent(getKey()), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: 'Reply with exactly: VALENCE OK' }] }],
        // Room for thought tokens too (see geminiStream): a tight cap here made
        // the check fail on a thinking model even when the key was good.
        generationConfig: { maxOutputTokens: 512 }
      })
    }).then(function (r) {
      if (r.ok) cb(null, 'Key verified: Gemini responding.');
      else if (r.status === 400 || r.status === 403) cb('Key rejected (' + r.status + '). Re-copy it from aistudio.google.com/apikey.');
      else cb('Gemini returned ' + r.status + '. Try again shortly.');
    }, function () {
      cb('Network error reaching Gemini.');
    });
  }

  window.AIEngine = {
    getKey: getKey,
    setKey: setKey,
    status: status,
    available: haveGemini,
    chat: function (sys, hist, text, h) {
      try { chat(sys, hist, text, h); }
      catch (e) { if (h && h.error) h.error(String(e)); }
    },
    narrateAudio: function (f, r, h) { try { narrateAudio(f, r, h); } catch (e) { if (h && h.error) h.error(String(e)); } },
    analyzePhoto: function (file, h) { try { analyzePhoto(file, h); } catch (e) { if (h && h.error) h.error(String(e)); } },
    test: function (cb) { try { test(cb); } catch (e) { cb(String(e)); } }
  };
})();
