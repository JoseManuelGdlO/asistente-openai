const REFRESH_MS = 20000;
const MAX_MS = 90000;

class TypingRefresh {
  constructor() {
    this.timers = new Map();
  }

  start({ phoneNumberId, messageId, showTyping }) {
    this.stopMessage(messageId);
    const tick = () => {
      Promise.resolve(showTyping()).catch((error) => {
        console.error('No se pudo mostrar typing:', error.message);
      });
    };
    tick();
    const interval = setInterval(tick, REFRESH_MS);
    const timeout = setTimeout(() => this.stopMessage(messageId), MAX_MS);
    if (typeof interval.unref === 'function') interval.unref();
    if (typeof timeout.unref === 'function') timeout.unref();
    this.timers.set(messageId, { phoneNumberId, interval, timeout });
    return () => this.stopMessage(messageId);
  }

  stopMessage(messageId) {
    const entry = this.timers.get(messageId);
    if (!entry) return false;
    clearInterval(entry.interval);
    clearTimeout(entry.timeout);
    this.timers.delete(messageId);
    return true;
  }

  stopPhone(phoneNumberId) {
    let stopped = false;
    for (const [messageId, entry] of this.timers.entries()) {
      if (entry.phoneNumberId === phoneNumberId) {
        this.stopMessage(messageId);
        stopped = true;
      }
    }
    return stopped;
  }
}

module.exports = TypingRefresh;
