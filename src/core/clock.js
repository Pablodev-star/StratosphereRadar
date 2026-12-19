// Simulation clock: real time by default, with optional time-lapse for exploring the day/season.
export class SimClock {
  constructor() { this.offset = 0; this.rate = 1; this.anchorReal = Date.now(); this.anchorSim = Date.now(); this.listeners = new Set(); }
  get now() { return this.anchorSim + (Date.now() - this.anchorReal) * this.rate; }
  get isLive() { return this.rate === 1 && Math.abs(this.now - Date.now()) < 2000; }
  setRate(r) { const n = this.now; this.anchorReal = Date.now(); this.anchorSim = n; this.rate = r; this.emit(); }
  setTime(ms) { this.anchorReal = Date.now(); this.anchorSim = ms; this.emit(); }
  live() { this.rate = 1; this.setTime(Date.now()); }
  on(f) { this.listeners.add(f); return () => this.listeners.delete(f); }
  emit() { for (const f of this.listeners) f(this); }
}
export const clock = new SimClock();
