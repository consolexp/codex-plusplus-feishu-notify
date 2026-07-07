/**
 * Debug logger with a single user-facing switch that internally gates BOTH:
 *   1. log-string assembly (avoid building strings / GC pressure when off)
 *   2. disk write
 *
 * Requirement §18.14 + technical requirement #3:
 *   - debug-level logs are fully gated by the switch (no assembly, no write)
 *   - info/warn/error ALWAYS write to disk so operational status and failures
 *     are never silently swallowed (requirement §17: never fail silently)
 *   - logs go to an INDEPENDENT log file, not mixed with other features
 *
 * To avoid string assembly when the switch is off, prefer passing a thunk:
 *   log.debug("tag", () => `expensive ${build()}`)
 * The thunk is only invoked when the debug switch is on.
 */

const fs = require("fs");
const path = require("path");

class Logger {
  constructor(config, tweakDataDir) {
    this._enabled = !!(config && config.debugLog);
    this.logDir = path.join(tweakDataDir, "logs");
    this.logFile = path.join(
      this.logDir,
      `feishu-notify-${new Date().toISOString().slice(0, 10)}.log`
    );
    this._ensureDir();
  }

  _ensureDir() {
    try {
      if (!fs.existsSync(this.logDir)) fs.mkdirSync(this.logDir, { recursive: true });
    } catch {
      /* best-effort */
    }
  }

  updateConfig(config) {
    this._enabled = !!(config && config.debugLog);
  }

  _resolve(value) {
    return typeof value === "function" ? value() : value;
  }

  _format(level, tag, message, extra) {
    const ts = new Date().toISOString();
    let line = `[${ts}] [${level}] [${tag}] ${this._resolve(message)}`;
    if (extra !== undefined) {
      const resolved = this._resolve(extra);
      try {
        line += " " + (typeof resolved === "string" ? resolved : JSON.stringify(resolved));
      } catch {
        line += " [unserializable]";
      }
    }
    return line;
  }

  _write(line) {
    try {
      fs.appendFileSync(this.logFile, line + "\n", "utf8");
    } catch {
      /* best-effort */
    }
  }

  /**
   * Debug logs: gated by the switch for BOTH assembly and write.
   * When disabled, message/extra thunks are never invoked.
   */
  debug(tag, message, extra) {
    if (!this._enabled) return;
    this._write(this._format("DEBUG", tag, message, extra));
  }

  // info/warn/error always write so failures are visible.
  info(tag, message, extra) {
    this._write(this._format("INFO", tag, message, extra));
  }

  warn(tag, message, extra) {
    this._write(this._format("WARN", tag, message, extra));
  }

  error(tag, message, extra) {
    this._write(this._format("ERROR", tag, message, extra));
  }
}

module.exports = { Logger };
