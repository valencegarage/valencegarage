/* ============================================================
   VALENCE GARAGE. AI engine. js/aiengine.js

   The one road between the app and its AI:

     chat(system, history, text, hooks)      Val, the Advisor
     narrateAudio(features, ranked, hooks)   the Clinic's sound write-up
     analyzePhoto(file, hooks)               the Clinic's photo diagnosis

   All three call the Valence AI server (tools/cf-worker/worker.js), which
   answers with Llama and falls back to Gemini. There is no key in the
   app. The server names the engine that answered in a header, passed on
   as the second argument of hooks.done.

   With no connection, or if both engines fail, the Clinic's knowledge
   base writes the answer itself and Val uses the offline rules.

   Never throws; every path ends in hooks.done or hooks.error.
   ============================================================ */
(function () {
  'use strict';

  var SERVER = 'https://valence-ai.aanyascgarg.workers.dev';

  function online() { return navigator.onLine !== false; }

  // ---- streaming -------------------------------------------------------------

  // How long to wait before giving up on the AI. Without these, an AI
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
  function stream(ask, onToken) {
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
          if (got) finish(resolve, { text: got, engine: ask.engine });
          else finish(reject, new Error('timed out'));
        }, ms);
      }
      arm(FIRST_TOKEN_MS);
      rawStream(ask, function (t) {
        if (settled) return;
        got += t;
        arm(IDLE_MS);
        if (onToken) onToken(t);
      }, ctl ? ctl.signal : undefined).then(function (full) {
        finish(resolve, { text: full, engine: ask.engine });
      }, function (err) {
        finish(reject, err);
      });
    });
  }

  function rawStream(ask, onToken, signal) {
    return fetch(SERVER, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(ask.body),
      signal: signal
    }).then(function (res) {
      if (!res.ok) {
        return res.text().then(function (t) {
          throw new Error(res.status + ': ' + t.slice(0, 140));
        });
      }
      ask.engine = res.headers.get('X-Valence-Engine') || 'ai';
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

    if (online()) {
      if (hooks.engine) hooks.engine('Val · writing');
      stream({ body: { messages: [{ role: 'user', content: prompt }] } }, hooks.token).then(function (r) {
        if (hooks.engine) hooks.engine('Val');
        if (hooks.done) hooks.done(r.text, r.engine);
      }, function () {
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

      if (online()) {
        if (hooks.engine) hooks.engine('Val · looking');
        stream({ body: { parts: [
          { text: window.VGKnowledge.buildPhotoPrompt(findings) },
          { inline_data: { mime_type: 'image/jpeg', data: pack.b64 } }
        ] } }, hooks.token).then(function (r) {
          if (hooks.engine) hooks.engine('Val');
          if (hooks.done) hooks.done(r.text, r.engine);
        }, function () {
          localOut(findings);
        });
        return;
      }
      localOut(findings);

      function localOut(fnd) {
        if (hooks.engine) hooks.engine('Offline color analyzer');
        var text = composeLocalPhoto(fnd);
        if (hooks.token) hooks.token(text);
        if (hooks.done) hooks.done(text, 'local');
      }
    }, function (err) {
      if (hooks.error) hooks.error('Could not read that image: ' + err.message);
    });
  }

  // ---- public: conversation --------------------------------------------------

  function chat(systemPrompt, history, userText, hooks) {
    hooks = hooks || {};
    if (!online()) {
      if (hooks.error) hooks.error('offline');
      return;
    }
    var messages = [{ role: 'system', content: systemPrompt }].concat(history || [],
      [{ role: 'user', content: userText }]);
    stream({ body: { messages: messages } }, hooks.token).then(function (r) {
      var text = (r.text || '').trim();
      if (!text) {
        if (hooks.error) hooks.error('empty reply');
        return;
      }
      if (hooks.done) hooks.done(text, r.engine);
    }, function (err) {
      if (hooks.error) hooks.error(err && err.message ? err.message : String(err));
    });
  }

  window.AIEngine = {
    // 'ai' or 'local'. Being online is the only requirement.
    status: function () { return online() ? 'ai' : 'local'; },
    available: online,
    chat: function (sys, hist, text, h) {
      try { chat(sys, hist, text, h); }
      catch (e) { if (h && h.error) h.error(String(e)); }
    },
    narrateAudio: function (f, r, h) { try { narrateAudio(f, r, h); } catch (e) { if (h && h.error) h.error(String(e)); } },
    analyzePhoto: function (file, h) { try { analyzePhoto(file, h); } catch (e) { if (h && h.error) h.error(String(e)); } }
  };
})();
