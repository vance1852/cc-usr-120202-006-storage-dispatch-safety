import { fail } from "./errors.mjs";
import { toTime } from "./time.mjs";

let meterSequence = 0;

/**
 * The energy meter is the settlement authority.  Like a BMS it has a device
 * generation: a replacement creates a new `epoch`, and a sample belongs to the
 * generation that was valid *when the sample was observed*.  A late sample from
 * a previous generation can therefore explain the interval it originally
 * observed, but it can never become a current reading or settle a later interval
 * by mistake.
 */
export class EnergyMeter {
  constructor(spec = {}) {
    this.meterId = spec.meterId ?? `meter-${meterSequence++}`;
    this._initialEpoch = String(spec.epoch ?? "meter-epoch-1");
    this._epochs = [{ epoch: this._initialEpoch, from: Number.NEGATIVE_INFINITY, to: Number.POSITIVE_INFINITY }];
    this._samples = [];
    this._sampleIds = new Set();
  }

  get epoch() {
    return this._epochs.at(-1).epoch;
  }

  replace({ epoch, at, reason = "meter_replacement" } = {}) {
    if (epoch === undefined || epoch === null) fail("invalid_epoch", "电表更换必须给出新代际");
    if (String(epoch) === this.epoch) fail("invalid_epoch", "新代际不能与当前代际相同");
    const previous = this.epoch;
    const from = toTime(at ?? Date.now(), "replace.at");
    this._epochs.at(-1).to = from;
    this._epochs.push({ epoch: String(epoch), from, to: Number.POSITIVE_INFINITY, reason });
    return { at: from, previous, next: this.epoch, reason };
  }

  get replacements() {
    // Each entry records the generation that ended and the one that began.
    return this._epochs.slice(1).map((item) => ({
      at: item.from,
      next: item.epoch,
      previous: this._epochs.find((epoch) => epoch.to === item.from)?.epoch ?? this._initialEpoch,
      reason: item.reason,
    }));
  }

  /** Which generation was responsible for measurements observed at `at`. */
  epochAt(at) {
    const when = toTime(at, "meter.epochAt.at");
    return this._epochs.find((item) => item.from <= when && item.to > when)?.epoch ?? null;
  }

  ingest(input) {
    if (!input || !input.sampleId) fail("invalid_sample", "电表读数缺少 sampleId");
    const observedAt = toTime(input.observedAt, "meter.observedAt");
    const receivedAt = toTime(input.receivedAt ?? input.observedAt, "meter.receivedAt");
    if (receivedAt < observedAt) fail("invalid_sample", "电表读数 receivedAt 不能早于 observedAt");
    if (this._sampleIds.has(input.sampleId)) {
      return { accepted: false, reason: "duplicate", sampleId: input.sampleId, observedAt };
    }
    const sample = {
      sampleId: input.sampleId,
      deviceEpoch: String(input.deviceEpoch ?? this.epoch),
      observedAt,
      receivedAt,
      units: input.units ?? input.energy ?? null,
      power: input.power ?? null,
      direction: input.direction ?? null,
    };
    this._sampleIds.add(sample.sampleId);
    this._samples.push(sample);
    this._samples.sort((a, b) => a.observedAt - b.observedAt || a.sampleId.localeCompare(b.sampleId));
    const responsible = this.epochAt(observedAt);
    const generationValid = responsible !== null && sample.deviceEpoch === responsible;
    return {
      accepted: true,
      sampleId: sample.sampleId,
      epoch: sample.deviceEpoch,
      currentEpoch: this.epoch,
      generationValid,
      usableForSettlement: generationValid,
      usableAsCurrent: sample.deviceEpoch === this.epoch,
      originalInterval: { from: observedAt, to: observedAt },
    };
  }

  get samples() {
    return this._samples.map((sample) => {
      const responsible = this.epochAt(sample.observedAt);
      return {
        ...sample,
        generationValid: responsible !== null && sample.deviceEpoch === responsible,
        usableForSettlement: responsible !== null && sample.deviceEpoch === responsible,
        usableAsCurrent: sample.deviceEpoch === this.epoch,
      };
    });
  }

  /**
   * Readings that may settle / explain [from, to].  Only samples whose
   * generation was valid for their original observation interval are returned;
   * a stale-generation sample offered for a later interval is excluded.
   */
  readingsBetween(from, to) {
    const start = toTime(from, "readingsBetween.from");
    const end = toTime(to, "readingsBetween.to");
    if (end < start) fail("invalid_interval", "区间结束不能早于开始");
    return this.samples.filter((sample) => sample.observedAt >= start && sample.observedAt <= end && sample.generationValid);
  }

  /** Samples observed in the interval even if they cannot settle it. */
  explanatorySamples(from, to) {
    const start = toTime(from, "explanatorySamples.from");
    const end = toTime(to, "explanatorySamples.to");
    return this.samples.filter((sample) => sample.observedAt >= start && sample.observedAt <= end);
  }

  currentReading() {
    const usable = this.samples.filter((sample) => sample.usableAsCurrent && sample.generationValid);
    return usable.at(-1) ?? null;
  }

  /**
   * Settlement measurement for a window.  Readings observed inside the window
   * count even if they arrived late, because they explain that original interval.
   * Each reading is treated as the energy delivered over its sample slot unless
   * a `power` reading is supplied, in which case `units` should be provided.
   */
  measureWindow(from, to) {
    const start = toTime(from, "measureWindow.from");
    const end = toTime(to, "measureWindow.to");
    const samples = this.readingsBetween(start, end);
    const excluded = this.explanatorySamples(start, end).filter((sample) => !sample.generationValid);
    const measuredUnits = samples.reduce((sum, sample) => {
      if (typeof sample.units === "number" && Number.isFinite(sample.units)) return sum + sample.units;
      return sum;
    }, 0);
    return {
      meterId: this.meterId,
      from: start,
      to: end,
      measuredUnits,
      samples,
      lateSamples: samples.filter((sample) => sample.receivedAt > end),
      priorGenerationSamples: samples.filter((sample) => sample.deviceEpoch !== this.epoch),
      excludedSamples: excluded,
      hasEvidence: samples.length > 0,
    };
  }

  plain() {
    return { meterId: this.meterId, epoch: this.epoch, generations: this._epochs.map((item) => ({ ...item })) };
  }
}
