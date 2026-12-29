import { callHelman } from "../cards/shared/data/helman-commands";
import { LitElement, css, html, nothing } from "lit";
import type { TemplateResult } from "lit";
import { property, state } from "lit/decorators.js";
import {
  getLocalizeFunction,
} from "../cards/localize/localize";
import { formatAge } from "../cards/shared/format";
import type { DeviceStats } from "../cards/helman-api";
import type { SharedMember } from "../cards/shared/devices/device-energy";

/**
 * The Training tab's status surface, read from `helman/training/status`.
 *
 * Every visual state here is driven by the job's normalized `health`, which
 * each job derives from its own outcomes on the backend. The raw outcome is
 * only ever looked up as a label -- never matched -- because the same string
 * means different things per job.
 */

export type TrainingHealth = "ok" | "degraded" | "failed" | "idle";

export interface TrainingJobStatus {
  id: string;
  enabled: boolean;
  health: TrainingHealth;
  lastOutcome: string | null;
  errorReason: string | null;
  trainedAt: string | null;
  /** `null` means not recorded (a pre-upgrade document), never "never attempted". */
  lastAttemptAt: string | null;
  artifactInUse: boolean;
  usingOlderArtifact: boolean;
  /** `null` means unknown: the live fingerprint could not be read. */
  isStale: boolean | null;
  issues: { subject: string; reason: string }[];
  /** Present on `appliance_energy` only: learned kWh per running hour, by controllable id. */
  estimates?: Record<string, number>;
  /** Present on `appliance_energy` only: every device's usage record, by deviceKey. */
  devices?: Record<string, DeviceStats>;
  /** Present on `appliance_energy` only: what each child without a meter learned, by controllable id. */
  sharedMembers?: Record<string, SharedMember>;
  /** Present on `solar_bias` only: the Training tab's diagnostics. */
  details?: SolarBiasDetails;
}

/** The solar bias figures the Training tab shows beside the job's status. */
export interface SolarBiasDetails {
  minHistoryDays: number;
  usableDays: number;
  omittedSlotCount: number;
  invalidatedSlotCount: number;
  factorSummary: { min: number | null; max: number | null; median: number | null };
  effectiveVariant: string;
  fallbackReason: string | null;
}

export interface TrainingStatus {
  trainingTime: string;
  nextScheduledTrainingAt: string | null;
  isRunning: boolean;
  /** May be `null` while `isRunning` -- the batch is still starting. */
  currentJob: string | null;
  anyFailed: boolean;
  jobs: TrainingJobStatus[];
}

/**
 * Fired when a Train now request goes out (`started`) and after it settles.
 * `status` is the payload the command returned, or `null` when it returned
 * none and the owner should poll.
 */
export const TRAINING_STATUS_CHANGED = "helman-training-status-changed";

export interface TrainingStatusChangedDetail {
  status: TrainingStatus | null;
  /** The request just went out: no event announces a run starting, so the owner marks it running itself. */
  started?: boolean;
}

/** A websocket answer that is a status payload, or `null`. */
export function asTrainingStatus(value: unknown): TrainingStatus | null {
  const candidate = value as TrainingStatus | null | undefined;
  return candidate && Array.isArray(candidate.jobs) ? candidate : null;
}

const trainingStatusStyles = css`
  :host {
    display: block;
  }

  .container {
    display: grid;
    gap: 12px;
  }

  /* The status list with its Train now to the right; a narrow panel puts the button under it. */
  .status-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    gap: 12px 16px;
  }

  .status-list {
    flex: 1 1 280px;
    min-width: 0;
    border: 1px solid var(--divider-color);
    border-radius: 12px;
  }

  .status-row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    padding: 9px 14px;
  }

  .status-row + .status-row {
    border-top: 1px solid var(--divider-color);
  }

  .status-label {
    flex-shrink: 0;
    font-size: 0.9rem;
    color: var(--primary-text-color);
  }

  .status-value {
    color: var(--secondary-text-color);
    font-size: 0.9rem;
    text-align: right;
    overflow-wrap: anywhere;
  }

  .section-title {
    font-weight: 600;
    font-size: 0.95rem;
    color: var(--primary-text-color);
    border-bottom: 1px solid var(--divider-color);
    padding-bottom: 8px;
  }

  .badge {
    display: block;
    padding: 2px 8px;
    border: 1px solid color-mix(in srgb, var(--health-color) 50%, transparent);
    border-radius: 999px;
    background: color-mix(in srgb, var(--health-color) 15%, transparent);
    /* Pulled towards the text colour, so the chip reads on a light theme and a dark one. */
    color: color-mix(in srgb, var(--health-color) 60%, var(--primary-text-color));
    font-size: 0.76rem;
    font-weight: 500;
    white-space: nowrap;
  }

  .health-ok {
    --health-color: #43a047;
  }

  .health-degraded {
    --health-color: #f57f17;
  }

  .health-failed {
    --health-color: #e53935;
  }

  .health-idle {
    --health-color: #2196f3;
  }

  .notice {
    padding: 12px;
    border-radius: 4px;
    font-size: 0.9rem;
    color: var(--primary-text-color);
  }

  .notice.warning {
    background: rgba(245, 127, 23, 0.1);
    border-left: 3px solid #f57f17;
  }

  .notice.error {
    background: rgba(198, 40, 40, 0.15);
    border-left: 6px solid #c62828;
    font-weight: 600;
  }

  .issues {
    margin: 0;
    padding-left: 20px;
    font-size: 0.9rem;
    color: var(--secondary-text-color);
  }

  .issues li {
    padding: 2px 0;
  }

  .stale {
    color: #f57f17;
    font-weight: 500;
  }

  .quiet {
    color: var(--secondary-text-color);
    font-size: 0.85rem;
  }

  button {
    padding: 8px 16px;
    border: none;
    border-radius: 999px;
    background: var(--primary-color);
    color: var(--text-primary-color, white);
    font: inherit;
    font-size: 0.9rem;
    font-weight: 500;
    cursor: pointer;
  }

  button:hover:not(:disabled) {
    opacity: 0.9;
  }

  button:disabled {
    opacity: 0.5;
    cursor: not-allowed;
  }

  .message {
    padding: 8px 12px;
    border-radius: 6px;
    font-size: 0.9rem;
  }

  .message.success {
    background: rgba(46, 125, 50, 0.2);
    color: #2e7d32;
  }

  .message.warning {
    background: rgba(245, 127, 23, 0.2);
    color: #b45309;
  }

  .message.error {
    background: rgba(198, 40, 40, 0.2);
    color: #c62828;
  }
`;

type MessageKind = "success" | "warning" | "error";

/** What the overview and the job panels share: localizing, dates, Train now. */
class TrainingStatusBase extends LitElement {
  @property({ attribute: false }) hass: any;
  /** The editor has a draft the backend training command cannot see. */
  @property({ type: Boolean }) disabled = false;

  @state() protected _requesting = false;
  @state() protected _message = "";
  @state() protected _messageKind: MessageKind = "success";

  static styles = trainingStatusStyles;

  /**
   * Run `job`, or the whole batch when it is omitted.
   *
   * The backend rejects a request while a run is in flight rather than
   * joining it, and reports a job it skipped as `skipped_*` -- both are
   * "did not run", never success.
   */
  protected async _trainNow(job?: string): Promise<void> {
    if (this.disabled || this._requesting || !this.hass) return;
    this._requesting = true;
    this._message = "";
    this._announce({ status: null, started: true });
    let status: TrainingStatus | null = null;
    try {
      const result = await callHelman(this.hass, "helman/training/train_now", { ...(job ? { job } : {}) });
      status = asTrainingStatus(result?.status);
      const outcomes = Object.entries(result?.outcomes ?? {});
      const failed = outcomes.filter(
        ([failedJob, outcome]) =>
          outcome === "training_failed" ||
          outcome === "entity_missing" ||
          status?.jobs.find((candidate) => candidate.id === failedJob)?.health === "failed",
      );
      const skipped = outcomes.filter(
        ([, outcome]) => typeof outcome === "string" && outcome.startsWith("skipped_"),
      );
      if (failed.length > 0) {
        this._setMessage(
          "error",
          failed
            .map(([failedJob, outcome]) =>
              this._t("training.outcome_failed", {
                job: this._jobLabel(failedJob),
                reason: this._tValue(
                  `training.outcomes.${failedJob}.${String(outcome)}`,
                  String(outcome),
                ),
              }),
            )
            .join(" "),
        );
      } else if (skipped.length > 0) {
        this._setMessage(
          "warning",
          skipped
            .map(([skippedJob, outcome]) => this._didNotRun(skippedJob, outcome as string))
            .join(" "),
        );
      } else {
        this._setMessage("success", this._t("training.completed"));
      }
    } catch (error: any) {
      const code = typeof error?.code === "string" ? error.code : "";
      if (code === "training_in_progress" || code === "job_disabled") {
        this._setMessage("warning", this._didNotRun(job, code));
      } else {
        this._setMessage(
          "error",
          this._t("training.request_failed", {
            error: error?.message || this._t("common.unknown"),
          }),
        );
      }
    } finally {
      this._requesting = false;
    }
    this._announce({ status });
  }

  private _announce(detail: TrainingStatusChangedDetail): void {
    this.dispatchEvent(
      new CustomEvent<TrainingStatusChangedDetail>(TRAINING_STATUS_CHANGED, {
        detail,
        bubbles: true,
        composed: true,
      }),
    );
  }

  private _didNotRun(job: string | undefined, reason: string): string {
    return this._t("training.did_not_run", {
      job: job ? this._jobLabel(job) : this._t("training.all_jobs"),
      reason: this._tValue(`training.did_not_run_reasons.${reason}`, reason),
    });
  }

  private _setMessage(kind: MessageKind, text: string): void {
    this._messageKind = kind;
    this._message = text;
  }

  protected _renderMessage(): TemplateResult | typeof nothing {
    return this._message
      ? html`<div class="message ${this._messageKind}">${this._message}</div>`
      : nothing;
  }

  protected _renderRow(label: string, value: unknown, className = ""): TemplateResult {
    return html`
      <div class="status-row ${className}">
        <span class="status-label">${label}</span>
        <span class="status-value">${value}</span>
      </div>
    `;
  }

  protected _jobLabel(job: string): string {
    return this._tValue(`training.jobs.${job}`, job);
  }

  private get _language(): string | undefined {
    return this.hass?.locale?.language ?? this.hass?.language;
  }

  protected _formatDate(value: string | null): string {
    if (!value) return this._t("common.not_available");
    const date = new Date(value);
    return Number.isNaN(date.getTime())
      ? value
      : date.toLocaleString(this._language, {
          year: "numeric",
          month: "numeric",
          day: "numeric",
          hour: "numeric",
          minute: "2-digit",
        });
  }

  /** The absolute time, then how long ago it was. */
  protected _formatDateWithAge(value: string): string {
    const age = formatAge(value, Date.now(), getLocalizeFunction(this.hass ?? undefined));
    return age === null ? value : `${this._formatDate(value)} (${age})`;
  }

  protected _t(key: string, values?: Record<string, string | number>): string {
    return getLocalizeFunction(this.hass ?? undefined)(key, values);
  }

  protected _tValue(key: string, fallback: string): string {
    const t = getLocalizeFunction(this.hass ?? undefined);
    return t.has(key) ? t(key) : fallback;
  }

}

/** The batch: when it runs, whether it is running now, and Train all now. */
export class HelmanTrainingStatus extends TrainingStatusBase {
  @property({ attribute: false }) status: TrainingStatus | null = null;

  render(): TemplateResult {
    const status = this.status;
    if (!status) {
      return html`<div class="container">
        <p class="quiet">${this._t("training.status_unavailable")}</p>
      </div>`;
    }
    return html`
      <div class="container">
        <div class="status-bar">
          <div class="status-list">
            ${this._renderRow(
              this._t("training.next_training"),
              this._formatDate(status.nextScheduledTrainingAt),
            )}
            ${this._renderRow(
              this._t("training.running"),
              status.isRunning
                ? html`<span class="running-job">
                    ${status.currentJob
                      ? this._jobLabel(status.currentJob)
                      : this._t("training.starting")}
                  </span>`
                : this._t("training.not_running"),
            )}
          </div>
          <button
            type="button"
            class="train-all"
            ?disabled=${this.disabled || status.isRunning || this._requesting}
            @click=${() => this._trainNow()}
          >
            ${this._requesting ? this._t("training.training") : this._t("training.train_all_now")}
          </button>
        </div>
        ${this._renderMessage()}
      </div>
    `;
  }
}

/**
 * One `jobs[]` entry, with its own Train now. Its health sits in the panel
 * header and its issues under Diagnostics -- see the two elements below.
 */
export class HelmanTrainingJobStatus extends TrainingStatusBase {
  @property({ attribute: false }) job: TrainingJobStatus | null = null;
  /** The batch's `isRunning`: every run button waits while anything runs. */
  @property({ attribute: false }) running = false;

  render(): TemplateResult {
    const job = this.job;
    if (!job) {
      return html`<div class="container">
        <p class="quiet">${this._t("training.status_unavailable")}</p>
      </div>`;
    }
    const outcome = job.lastOutcome
      ? this._tValue(`training.outcomes.${job.id}.${job.lastOutcome}`, job.lastOutcome)
      : "";
    const lastAttempt = [
      job.lastAttemptAt
        ? this._formatDate(job.lastAttemptAt)
        : this._t("training.not_recorded"),
      ...(outcome ? [outcome] : []),
    ].join(" · ");
    return html`
      <div class="container">
        ${job.usingOlderArtifact
          ? html`<div class="notice warning">${this._t("training.using_older_artifact")}</div>`
          : job.health === "failed" && !job.artifactInUse
            ? html`<div class="notice error">${this._t("training.failed_nothing_served")}</div>`
            : nothing}
        <div class="status-bar">
          <div class="status-list">
            ${job.artifactInUse
              ? this._renderRow(
                  this._t("training.result_in_use"),
                  job.trainedAt ? this._formatDateWithAge(job.trainedAt) : this._t("common.not_available"),
                  "result-in-use",
                )
              : nothing}
            ${this._renderRow(this._t("training.last_attempt"), lastAttempt, "last-attempt")}
            ${job.errorReason
              ? this._renderRow(this._t("training.reason"), job.errorReason, "error-reason")
              : nothing}
          </div>
          <button
            type="button"
            class="train-job"
            ?disabled=${this.disabled || this.running || this._requesting}
            @click=${() => this._trainNow(job.id)}
          >
            ${this._requesting ? this._t("training.training") : this._t("training.train_now")}
          </button>
        </div>
        ${job.isStale === true
          ? html`<div class="stale">${this._t("training.stale")}</div>`
          : job.isStale === null
            ? html`<div class="quiet staleness-unknown">${this._t("training.staleness_unknown")}</div>`
            : nothing}
        ${this._renderMessage()}
      </div>
    `;
  }
}

/** A job's health chip, for the editor to place in its panel header. */
export class HelmanTrainingHealthBadge extends TrainingStatusBase {
  @property({ attribute: false }) job: TrainingJobStatus | null = null;

  render(): TemplateResult | typeof nothing {
    const job = this.job;
    if (!job) return nothing;
    const health = [
      this._tValue(`training.health.${job.health}`, job.health),
      ...(job.enabled ? [] : [this._t("training.disabled")]),
    ].join(" · ");
    return html`<span class="badge health-${job.health}">${health}</span>`;
  }
}

/** A job's issues from its last attempt, or nothing when it had none. */
export class HelmanTrainingIssues extends TrainingStatusBase {
  @property({ attribute: false }) job: TrainingJobStatus | null = null;

  render(): TemplateResult | typeof nothing {
    const issues = this.job?.issues ?? [];
    if (issues.length === 0) return nothing;
    return html`
      <div class="container">
        <div class="section-title">${this._t("training.issues")}</div>
        <ul class="issues">
          ${issues.map(
            (issue) => html`<li><strong>${issue.subject}</strong>: ${issue.reason}</li>`,
          )}
        </ul>
      </div>
    `;
  }
}

/**
 * The figures only the solar bias payload has.
 *
 * Headed neutrally, not "result in use": under `insufficient_history` the raw
 * forecast is what is served and these describe the latest attempt. The
 * attempt's dropped days already arrive as the job's `issues`, so they are not
 * repeated here.
 */
export class HelmanSolarBiasDiagnostics extends TrainingStatusBase {
  /** The solar job's entry; the figures are its `details`. */
  @property({ attribute: false }) job: TrainingJobStatus | null = null;

  render(): TemplateResult | typeof nothing {
    const diagnostics = this.job?.details;
    if (!diagnostics) return nothing;
    const { min, median, max } = diagnostics.factorSummary ?? {};
    const hasFactors = typeof min === "number" && typeof median === "number" && typeof max === "number";
    return html`
      <div class="container">
        <div class="section-title">${this._t("training.diagnostics.title")}</div>
        <div class="status-list">
          ${this._renderRow(
            this._t("bias_correction.status_panel.training_days_used"),
            this._t("bias_correction.status_panel.training_days_required", {
              used: diagnostics.usableDays ?? 0,
              required: diagnostics.minHistoryDays ?? 0,
            }),
          )}
          ${this._renderRow(this._t("training.diagnostics.omitted_slots"), diagnostics.omittedSlotCount ?? 0)}
          ${this._renderRow(
            this._t("bias_correction.status_panel.invalidated_training_slots"),
            diagnostics.invalidatedSlotCount ?? 0,
          )}
          ${hasFactors
            ? this._renderRow(
                this._t("training.diagnostics.factor_summary"),
                this._t("training.diagnostics.factor_summary_value", {
                  min: min.toFixed(2),
                  median: median.toFixed(2),
                  max: max.toFixed(2),
                }),
              )
            : nothing}
          ${this._renderRow(
            this._t("bias_correction.status_panel.effective_variant"),
            this._tValue(
              `bias_correction.effective_variants.${diagnostics.effectiveVariant}`,
              String(diagnostics.effectiveVariant ?? ""),
            ),
          )}
          ${diagnostics.fallbackReason
            ? this._renderRow(
                this._t("training.diagnostics.fallback_reason"),
                this._tValue(
                  `bias_correction.statuses.${diagnostics.fallbackReason}`,
                  diagnostics.fallbackReason,
                ),
              )
            : nothing}
        </div>
      </div>
    `;
  }
}

declare global {
  interface HTMLElementTagNameMap {
    "helman-training-status": HelmanTrainingStatus;
    "helman-training-job-status": HelmanTrainingJobStatus;
    "helman-training-health-badge": HelmanTrainingHealthBadge;
    "helman-training-issues": HelmanTrainingIssues;
    "helman-solar-bias-diagnostics": HelmanSolarBiasDiagnostics;
  }
}

for (const [tag, element] of [
  ["helman-training-status", HelmanTrainingStatus],
  ["helman-training-job-status", HelmanTrainingJobStatus],
  ["helman-training-health-badge", HelmanTrainingHealthBadge],
  ["helman-training-issues", HelmanTrainingIssues],
  ["helman-solar-bias-diagnostics", HelmanSolarBiasDiagnostics],
] as const) {
  if (!customElements.get(tag)) customElements.define(tag, element);
}
