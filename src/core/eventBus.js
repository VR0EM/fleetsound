export class EventBus {
  constructor(maxLogs = 120) {
    this.listeners = new Set();
    this.logs = [];
    this.maxLogs = maxLogs;
  }

  subscribe(fn) {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  emit(event, payload) {
    for (const listener of this.listeners) {
      try {
        listener(event, payload);
      } catch {
        // Ignore closed SSE connections
      }
    }
  }

  log(source, message, level = 'info') {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      time: new Date().toLocaleTimeString('en-GB', { hour12: false }),
      source,
      level,
      message,
    };
    this.logs.unshift(entry);
    if (this.logs.length > this.maxLogs) {
      this.logs.length = this.maxLogs;
    }
    this.emit('log', entry);
    return entry;
  }
}
