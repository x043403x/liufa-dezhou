/* WebSocket-lookalike transport for the standalone (MQTT relay) guest page.
 * Wraps mqtt.js (window.mqtt, vendored) so app.js can keep speaking its
 * regular JSON protocol.  Topics: buckshot/v1/<key>/up (guest -> host) and
 * buckshot/v1/<key>/dn (host -> guest), relayed by broker.emqx.io over WSS.
 *
 * The public broker runs QoS 0 and drops a message now and then, so every
 * envelope carries a per-connection sid plus sequence/ack numbers:
 *   out : {"sid": s, "id": n, "ack": seq, "data": {...}}
 *   in  : {"sid": s, "seq": n, "data": {...}}    (re-sent until we ack seq)
 * Unacknowledged outgoing messages are re-published every RETRY_MS; incoming
 * messages are delivered strictly in seq order and acknowledged cumulatively. */
(function () {
  'use strict';

  var BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';
  var TOPIC_PREFIX = 'buckshot/v1/';
  var RETRY_MS = 1500;     // re-publish an unacked message after this
  var MAX_TRIES = 10;      // ...and give up after this many attempts
  var GAP_MS = 6000;       // skip a missing host message after waiting this long

  function decodePayload(payload) {
    if (typeof payload === 'string') return payload;
    try {
      if (typeof TextDecoder !== 'undefined') return new TextDecoder('utf-8').decode(payload);
    } catch (e) { /* fall through */ }
    return String(payload);
  }

  function randomSid() {
    var s = '';
    for (var i = 0; i < 8; i++) s += Math.floor(Math.random() * 16).toString(16);
    return s;
  }

  window.BhMqttGuest = {
    create: function (key) {
      var upTopic = TOPIC_PREFIX + key + '/up';
      var dnTopic = TOPIC_PREFIX + key + '/dn';
      var sid = randomSid();
      var sock = {
        readyState: 0,
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null
      };
      var closing = false;
      var closeFired = false;
      var pendingWrites = 0;
      var endTimer = null;
      var connectGuard = null;
      var retryTimer = null;
      var nextId = 1;
      var unacked = {};      // id -> { data, lastSent, tries }
      var lastSeq = 0;       // highest host seq delivered in order
      var outOfOrder = {};   // seq -> data waiting for a missing seq
      var gapSince = 0;
      var client = window.mqtt.connect(BROKER_URL, {
        clientId: 'bhg-' + Math.random().toString(16).slice(2, 10) + Date.now().toString(16).slice(-4),
        clean: true,
        keepalive: 15,
        reconnectPeriod: 0,
        connectTimeout: 10000,
        protocolVersion: 4
      });

      function publish(obj) {
        pendingWrites += 1;
        client.publish(upTopic, JSON.stringify(obj), { qos: 0 }, function () {
          pendingWrites -= 1;
          if (closing && pendingWrites <= 0) finishClose();
        });
      }

      function finishClose() {
        if (retryTimer) {
          window.clearInterval(retryTimer);
          retryTimer = null;
        }
        if (endTimer) {
          window.clearTimeout(endTimer);
          endTimer = null;
        }
        try { client.end(true); } catch (e) { /* ignore */ }
      }

      function fireClose() {
        if (closeFired) return;
        closeFired = true;
        sock.readyState = 3;
        if (typeof sock.onclose === 'function') sock.onclose({});
      }

      function sendAck() {
        if (closing || sock.readyState !== 1 || lastSeq <= 0) return;
        publish({ sid: sid, ack: lastSeq });
      }

      function deliver(data) {
        if (closing || sock.readyState !== 1) return;
        if (typeof sock.onmessage === 'function') sock.onmessage({ data: JSON.stringify(data) });
      }

      function drainOutOfOrder() {
        while (!closing && outOfOrder[lastSeq + 1] !== undefined) {
          var next = outOfOrder[lastSeq + 1];
          delete outOfOrder[lastSeq + 1];
          deliver(next);
          lastSeq += 1;
        }
        gapSince = 0;
      }

      function handleDn(text) {
        var env;
        try { env = JSON.parse(text); } catch (e) { return; }
        if (!env || typeof env !== 'object' || env.sid !== sid) return;
        if (typeof env.ack === 'number') delete unacked[env.ack];
        if (!env.data || typeof env.data !== 'object') return;
        if (typeof env.seq !== 'number') {
          deliver(env.data);
          return;
        }
        if (env.seq <= lastSeq) {
          sendAck();
          return;
        }
        if (env.seq > lastSeq + 1) {
          outOfOrder[env.seq] = env.data;
          if (!gapSince) gapSince = Date.now();
          return;
        }
        deliver(env.data);
        lastSeq = env.seq;
        drainOutOfOrder();
        sendAck();
      }

      function retryTick() {
        if (closing || sock.readyState !== 1) return;
        var now = Date.now();
        var giveUp = false;
        var id;
        for (id in unacked) {
          if (!Object.prototype.hasOwnProperty.call(unacked, id)) continue;
          var item = unacked[id];
          if (now - item.lastSent < RETRY_MS) continue;
          if (item.tries >= MAX_TRIES) {
            delete unacked[id];
            giveUp = true;
            continue;
          }
          item.tries += 1;
          item.lastSent = now;
          var env = { sid: sid, id: Number(id), data: item.data };
          if (lastSeq > 0) env.ack = lastSeq;
          publish(env);
        }
        if (giveUp) {
          // Nothing acknowledged for a long time: the link is dead, let the
          // app reconnect (it sends a resume hello on its own).
          closing = true;
          finishClose();
          fireClose();
          return;
        }
        // A host message went missing for good: deliver what is buffered so
        // the page catches up with the latest snapshot instead of stalling.
        if (gapSince && now - gapSince > GAP_MS) {
          var buffered = Object.keys(outOfOrder).map(Number).sort(function (a, b) { return a - b; });
          for (var i = 0; i < buffered.length && !closing; i++) {
            var seq = buffered[i];
            var data = outOfOrder[seq];
            delete outOfOrder[seq];
            deliver(data);
            lastSeq = seq;
          }
          outOfOrder = {};
          gapSince = 0;
          sendAck();
        }
      }

      // Safety net: never leave the app waiting on a stuck broker handshake.
      connectGuard = window.setTimeout(function () {
        if (sock.readyState === 1 || closing || closeFired) return;
        closing = true;
        finishClose();
        fireClose();
      }, 13000);

      client.on('connect', function () {
        if (closing) return;
        client.subscribe(dnTopic, { qos: 0 }, function (err) {
          if (closing) return;
          if (err) {
            window.clearTimeout(connectGuard);
            finishClose();
            fireClose();
            return;
          }
          window.clearTimeout(connectGuard);
          sock.readyState = 1;
          retryTimer = window.setInterval(retryTick, 500);
          if (typeof sock.onopen === 'function') sock.onopen({});
        });
      });

      client.on('message', function (topic, payload) {
        if (closing || sock.readyState !== 1) return;
        handleDn(decodePayload(payload));
      });

      client.on('error', function () { /* 'close' follows */ });

      client.on('close', function () {
        if (closing) return;
        closing = true;
        finishClose();
        fireClose();
      });

      sock.send = function (text) {
        if (sock.readyState !== 1) throw new Error('socket not open');
        var data;
        try { data = JSON.parse(text); } catch (e) { return; }
        if (!data || typeof data !== 'object') return;
        var id = nextId++;
        var env = { sid: sid, id: id, data: data };
        if (lastSeq > 0) env.ack = lastSeq;
        unacked[id] = { data: data, lastSent: Date.now(), tries: 0 };
        publish(env);
      };

      sock.close = function () {
        if (closing) return;
        closing = true;
        window.clearTimeout(connectGuard);
        if (retryTimer) {
          window.clearInterval(retryTimer);
          retryTimer = null;
        }
        sock.readyState = 3;
        if (pendingWrites > 0) {
          // Let queued publishes (e.g. "leave") reach the broker first.
          endTimer = window.setTimeout(finishClose, 400);
        } else {
          finishClose();
        }
      };

      return sock;
    }
  };
})();
