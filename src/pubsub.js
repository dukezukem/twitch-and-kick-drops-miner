import { EventEmitter } from 'node:events';
import { PUBSUB_URL, DROPS_TOPIC_PREFIX } from './constants.js';

/**
 * Twitch PubSub client for the user drop topic.
 * Emits "connected", "disconnected" and "drops" (parsed drop event).
 */
export class PubSub extends EventEmitter {
  constructor({
    userId,
    token,
    url = PUBSUB_URL,
    log = () => {},
    reconnectDelayMs = 5000,
    pingIntervalMs = 30_000,
    timeoutMs = 90_000,
  }) {
    super();
    this.userId = String(userId);
    this.token = token;
    this.url = url;
    this.log = log;
    this.reconnectDelayMs = reconnectDelayMs;
    this.pingIntervalMs = pingIntervalMs;
    this.timeoutMs = timeoutMs;
    this.ws = null;
    this.stopped = true;
    this.lastSeen = 0;
    this.pingTimer = null;
    this.reconnectTimer = null;
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    if (typeof WebSocket === 'undefined') {
      this.log('warn', 'This Node.js has no WebSocket support. Live drop events are off; auto claim still works.');
      return;
    }
    this._connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.reconnectTimer);
    clearInterval(this.pingTimer);
    this.reconnectTimer = null;
    this.pingTimer = null;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  _connect() {
    if (this.stopped) return;
    let ws;
    try {
      ws = new WebSocket(this.url);
    } catch (err) {
      this.log('warn', `PubSub connect error: ${err.message}`);
      this._scheduleReconnect();
      return;
    }
    this.ws = ws;
    this.lastSeen = Date.now();

    ws.addEventListener('open', () => {
      this.lastSeen = Date.now();
      this._send({
        type: 'LISTEN',
        data: {
          topics: [`${DROPS_TOPIC_PREFIX}.${this.userId}`],
          auth_token: this.token,
        },
      });
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => {
        if (Date.now() - this.lastSeen > this.timeoutMs) {
          try {
            ws.close();
          } catch {
            // ignore
          }
          return;
        }
        this._send({ type: 'PING' });
      }, this.pingIntervalMs);
      this.pingTimer.unref?.();
      this.emit('connected');
    });

    ws.addEventListener('message', (event) => {
      this.lastSeen = Date.now();
      let msg;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      this._onMessage(msg);
    });

    ws.addEventListener('error', () => {
      // "close" fires after this and handles the reconnect.
    });

    ws.addEventListener('close', () => {
      clearInterval(this.pingTimer);
      if (this.ws === ws) this.ws = null;
      if (!this.stopped) {
        this.emit('disconnected');
        this._scheduleReconnect();
      }
    });
  }

  _onMessage(msg) {
    switch (msg.type) {
      case 'MESSAGE': {
        try {
          const body = JSON.parse(msg.data?.message ?? 'null');
          if (body) this.emit('drops', body);
        } catch {
          // ignore malformed payloads
        }
        break;
      }
      case 'PING':
        this._send({ type: 'PONG' });
        break;
      case 'RECONNECT':
        try {
          this.ws?.close();
        } catch {
          // ignore
        }
        break;
      case 'RESPONSE':
        if (msg.error) this.log('warn', `PubSub error: ${msg.error}`);
        break;
      default:
        break;
    }
  }

  _send(payload) {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(payload));
      return true;
    }
    return false;
  }

  _scheduleReconnect() {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, this.reconnectDelayMs);
    this.reconnectTimer.unref?.();
  }
}
