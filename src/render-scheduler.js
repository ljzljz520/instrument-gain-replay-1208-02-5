export class FrameScheduler {
  constructor(options = {}) {
    this.now = options.now ?? (() => globalThis.performance?.now?.() ?? Date.now());
    this.render = options.render ?? (() => {});
    this.scheduleFrame = options.scheduleFrame ?? defaultSchedule;
    this.onCalibrationVisible = options.onCalibrationVisible ?? (() => {});
    this.scheduled = false;
    this.dirty = false;
    this.pendingCalibrations = [];
    this.frameCount = 0;
  }

  request() {
    this.dirty = true;
    if (this.scheduled) return;
    this.scheduled = true;
    this.scheduleFrame(() => this.#flush());
  }

  noteCalibration(event) {
    this.pendingCalibrations.push(event);
    this.request();
  }

  noteChange() {
    this.request();
  }

  flushNow() {
    if (this.scheduled) {
      this.scheduled = false;
    }
    this.#flush();
  }

  #flush() {
    const calibrations = this.pendingCalibrations.splice(0);
    if (!this.dirty && calibrations.length === 0) {
      this.scheduled = false;
      return;
    }
    this.scheduled = false;
    this.dirty = false;
    this.render(calibrations, this.now());
    const visibleAt = this.now();
    for (const calibration of calibrations) {
      const latency = visibleAt - calibration.completedAt;
      this.onCalibrationVisible(calibration, latency, visibleAt);
    }
    this.frameCount += 1;
  }
}

function defaultSchedule(callback) {
  if (typeof globalThis.requestAnimationFrame === 'function') {
    return globalThis.requestAnimationFrame(callback);
  }
  return setTimeout(callback, 16);
}
