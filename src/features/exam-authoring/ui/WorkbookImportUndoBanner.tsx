import { AlertCircle, CheckCircle2, LoaderCircle, RotateCcw, X } from "lucide-react";

/** What the import produced, read from the shell the commit returned. */
export interface WorkbookImportSummary {
  total: number;
  sections: { title: string; count: number }[];
  restored?: boolean;
}

interface WorkbookImportUndoBannerProps {
  /** Absent after a reload: the server still offers undo, but the counts are gone. */
  summary: WorkbookImportSummary | null;
  /** Questions currently failing readiness. */
  issueCount: number;
  canUndo: boolean;
  busy: boolean;
  onUndo: () => void;
  onReviewIssues: () => void;
  onDismiss: () => void;
}

function questionsLabel(count: number): string {
  return `${count} ${count === 1 ? "question" : "questions"}`;
}

/** The one confirmation an author sees after an Excel import or its undo. */
export function WorkbookImportUndoBanner({
  summary,
  issueCount,
  canUndo,
  busy,
  onUndo,
  onReviewIssues,
  onDismiss,
}: WorkbookImportUndoBannerProps) {
  const isRestored = summary?.restored === true;
  const headline = isRestored
    ? summary.total > 0
      ? `Restored previous draft (${questionsLabel(summary.total)}) — Excel import undone`
      : "Restored previous draft — Excel import undone"
    : summary
      ? `Imported ${questionsLabel(summary.total)} from Excel`
      : "Imported from Excel";

  return (
    <div
      role="status"
      className="shrink-0 border-b border-au-separator bg-au-success-tint/45 px-4 py-2 authoring-glass"
      data-testid="workbook-import-banner"
      data-banner-state={isRestored ? "restored" : "imported"}
    >
      <div className="mx-auto flex max-w-[1920px] flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
        <span
          aria-hidden="true"
          className="flex size-6 shrink-0 items-center justify-center rounded-full bg-au-success-tint text-au-success-text"
        >
          <CheckCircle2 className="size-3.5" />
        </span>
        <p className="min-w-0 flex-1 text-slate-700">
          <span className="font-semibold text-slate-900">{headline}</span>
          {summary && summary.sections.length > 0 ? (
            <span className="text-slate-600">
              {" — "}
              {summary.sections.map((section) => `${section.title} ${section.count}`).join(" · ")}
            </span>
          ) : null}
        </p>
        {!isRestored && summary && issueCount === 0 ? (
          <span className="inline-flex min-h-7 items-center gap-1 rounded-full bg-au-success-tint px-2.5 text-[12px] font-semibold text-au-success-text">
            <CheckCircle2 aria-hidden="true" className="size-3.5" />
            All ready
          </span>
        ) : null}
        {issueCount > 0 ? (
          <button
            type="button"
            onClick={onReviewIssues}
            className="authoring-interactive inline-flex min-h-8 items-center gap-1.5 rounded-[9px] bg-au-warning-tint px-2.5 text-[12px] font-semibold text-au-warning-text hover:bg-amber-100/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent"
          >
            <AlertCircle aria-hidden="true" className="size-3.5 shrink-0" />
            {issueCount === 1 ? "1 needs attention" : `${issueCount} need attention`} · Review
          </button>
        ) : null}
        {canUndo ? (
          <button
            type="button"
            disabled={busy}
            onClick={onUndo}
            className="authoring-interactive inline-flex min-h-8 items-center gap-1.5 rounded-[9px] px-2.5 text-[12px] font-semibold text-au-accent hover:bg-au-accent-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent disabled:opacity-40"
          >
            {busy ? (
              <LoaderCircle
                aria-hidden="true"
                className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
              />
            ) : (
              <RotateCcw aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            {busy ? "Undoing…" : "Undo import"}
          </button>
        ) : null}
        <button
          type="button"
          onClick={onDismiss}
          aria-label="Dismiss import summary"
          className="authoring-interactive grid size-8 place-items-center rounded-[9px] text-slate-500 hover:bg-slate-200/60 hover:text-slate-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent"
        >
          <X aria-hidden="true" className="size-4" />
        </button>
      </div>
    </div>
  );
}

export interface AuthoringFeedbackBannerProps {
  message: string;
  tone?: "success" | "warning" | "danger";
  role?: "status" | "alert";
  testId?: string;
  dismissLabel?: string;
  actionLabel?: string;
  onAction?: () => void;
  onDismiss?: () => void;
}

/**
 * Shared workspace feedback banner for vocabulary imports, module batch imports,
 * sample SAT loads, score report example downloads, and workspace notices.
 */
export function AuthoringFeedbackBanner({
  message,
  tone = "success",
  role = "status",
  testId,
  dismissLabel = "Dismiss",
  actionLabel,
  onAction,
  onDismiss,
}: AuthoringFeedbackBannerProps) {
  const isSuccess = tone === "success";
  const isWarning = tone === "warning";
  const surfaceTone = isSuccess
    ? "bg-au-success-tint/45"
    : isWarning
      ? "bg-au-warning-tint/70"
      : "bg-au-danger-tint/75";
  const badgeTone = isSuccess
    ? "bg-au-success-tint text-au-success-text"
    : isWarning
      ? "bg-au-warning-tint text-au-warning-text"
      : "bg-au-danger-tint text-au-danger-text";
  const textTone = isSuccess
    ? "text-slate-800"
    : isWarning
      ? "text-au-warning-text"
      : "text-au-danger-text";

  return (
    <div
      role={role}
      data-testid={testId}
      data-feedback-tone={tone}
      className={`shrink-0 border-b border-au-separator ${surfaceTone} px-4 py-2 authoring-glass`}
    >
      <div className="mx-auto flex max-w-[1920px] flex-wrap items-center gap-x-3 gap-y-1.5 text-[13px]">
        <span
          aria-hidden="true"
          className={`flex size-6 shrink-0 items-center justify-center rounded-full ${badgeTone}`}
        >
          {isSuccess ? <CheckCircle2 className="size-3.5" /> : <AlertCircle className="size-3.5" />}
        </span>
        <span className={`min-w-0 flex-1 font-medium ${textTone}`}>{message}</span>
        {actionLabel && onAction ? (
          <button
            type="button"
            onClick={onAction}
            className="authoring-interactive inline-flex min-h-8 items-center rounded-[9px] px-2.5 text-[12px] font-semibold text-au-accent hover:bg-au-accent-tint focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent"
          >
            {actionLabel}
          </button>
        ) : null}
        {onDismiss ? (
          <button
            type="button"
            onClick={onDismiss}
            className="authoring-interactive inline-flex min-h-8 items-center rounded-[9px] px-2.5 text-[12px] font-semibold text-slate-600 hover:bg-slate-200/60 hover:text-slate-900 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-au-accent"
          >
            {dismissLabel}
          </button>
        ) : null}
      </div>
    </div>
  );
}
