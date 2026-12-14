import { SatPauseAndLeaveAction, SatStudentPausedScreen } from "../ui/transitions/SatStudentPause";
import { useSatStudentPause } from "../hooks/useSatStudentPause";
import { useSatLivePolicy } from "../hooks/useSatLivePolicy";
import { SatRoomCompletion } from "../ui/transitions/SatRoomCompletion";
import { SatRoomRetakeActions } from "../ui/transitions/SatRoomRetakeActions";
import { SatSectionEntryScreen } from "../ui/SatSectionEntryScreen";
import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactElement, type ReactNode } from "react";

/**
 * Phase 04 transient-skew hold window: while state.phase is module/review
 * but the module is momentarily unresolvable (one-frame data/state skew),
 * the last valid exam frame keeps rendering instead of swapping to a
 * full-screen spinner. Must exceed one poll-interval jitter window but stay
 * well under the 60s almost-up banner. Validated against the 2s/20s poll
 * cadence: a single missed-or-skewed poll resolves inside the window.
 */
export const SKEW_HOLD_MS = 1500;
import { SatErrorSurface, SatLoadingSurface } from "../ui/feedback/SatStateSurfaces";
import { hasStructuredContent } from "../../exam-authoring/api/renderingPublic";
import type { ExamSessionRuntime } from "../../../types/domain";
import type { StudentAttempt } from "../../../types/studentAttempt";
import type { SatBootstrapSeed } from "../bootstrap/satBootstrapSeed";
import { useSatExamController } from "../hooks/useSatExamController";
import { useSatReadingPreferences } from "../hooks/useSatReadingPreferences";
import { useSatEliminatorMode } from "../hooks/useSatEliminatorMode";
import {
  deriveSatStudentStage,
  type SatExamStage,
  type SatStudentStage,
} from "../application/satStudentSurface";
import { isSatInitialEntry } from "../application/satEntry";
import {
  findAttemptForModule,
  moduleStartsNewSection,
  sectionForModule,
  studentModuleTitle,
} from "../application/satRuntimeSelectors";
import { responseForQuestion, satQuestionResponseStatus } from "../domain/satResponses";
import { SAT_COPY } from "../domain/satCopy";
import { satUnsyncedDismissKey, satUnsyncedSeverity } from "../domain/satUnsyncedNotice";
import { satAnnotationEducationKey } from "../infrastructure/satAnnotationEducationStore";
import {
  loadSatNotesColumnOpen,
  saveSatNotesColumnOpen,
} from "../infrastructure/satNotesColumnStore";
import { answeredSatQuestionCount, buildSatQuestionNavigationItems } from "../domain/satSelectors";
import { formatSatTime } from "../domain/satTiming";
import { resolveSatExamToolPolicy, toSatSectionKey } from "../domain/satToolPolicy";
import { selectCalculatorAvailable } from "../domain/satCalculatorAvailability";
import { ensureDesmosPreconnect } from "../infrastructure/desmos/desmosPreconnect";
import { SatExamShell } from "../ui/SatExamShell";
import { SatQuestionRenderer } from "../ui/question/SatQuestionRenderer";
import { SatReviewPage } from "../ui/review/SatReviewPage";
import { SatCalculatorHost } from "../ui/tools/SatCalculatorHost";
import { SatReferenceSheetPanel } from "../ui/tools/SatReferenceSheetPanel";
import { SatScheduledBreakScreen } from "../ui/break/SatScheduledBreakScreen";
import { SatPresenceSurface } from "../ui/motion/SatPresenceSurface";
import { SatStudentStageHost } from "../ui/stage/SatStudentStageHost";
import { SatAwaitingRouteScreen, SatCompleteScreen, SatTerminatedScreen } from "../ui/transitions/SatCompleteScreen";
import { SatEvaCompletionGate } from "../ui/transitions/SatEvaCompletion";
import { SatPreStartScreen } from "../ui/transitions/SatPreStartScreen";
import { SatRecoveryExceptionScreen } from "../ui/transitions/SatRecoveryExceptionScreen";
import { SatStartCodeScreen } from "../ui/transitions/SatStartCodeScreen";
import { SatWriterTransferControl } from "../ui/entry/SatWriterTransferControl";
import { useStudentExamPageLock } from "@components/student/layout/useStudentExamPageLock";
import { useStudentExamViewport } from "@components/student/layout/useStudentExamViewport";
import { useStudentFocusedControlVisibility } from "@components/student/layout/useStudentFocusedControlVisibility";
import {
  SatBlockingOverlay,
  SatControlBanner,
  SatLeaseConflictNotice,
  SatTimeoutOverlay,
} from "../ui/feedback/SatControlFeedback";
import { SatIntegrityWarning } from "../ui/feedback/SatIntegrityWarning";
import { SatTemporalRuntime } from "../timing/SatTemporalRuntime";
import { assessmentDeliveryApi, loadAssessmentDeliveryMedia, releaseAssessmentDeliveryMedia } from "../api/assessmentDeliveryApi";
import { satMediaWarmUp } from "../domain/satMediaWarmUp";
import { emitStudentObservabilityMetric } from "../../../utils/studentObservability";
import { recordSatDiagnostic, startSatDiagnostics } from "../../../utils/satDiagnostics";

export interface SatStudentSessionRouteProps {
  scheduleId: string;
  attemptId: string;
  candidateId: string;
  attemptSnapshot?: StudentAttempt | null;
  runtimeSnapshot: ExamSessionRuntime | null;
  liveSocketConnected: boolean;
  attemptUpdateToken: number;
  leaseEpoch?: number | null | undefined;
  controlEpoch?: number | null | undefined;
  // Phase 02 bootstrap seed (frontend-only handoff; bytes still come from
  // assessmentDeliveryApi.bootstrap). Optional + backwards-compatible.
  bootstrapSeed?: SatBootstrapSeed | null;
  initialIsLoading?: boolean;
  allowRoomRetakes?: boolean;
  onExit: (reason?: "completed") => void | Promise<void>;
}

function assertNever(surface: never): never {
  throw new Error(`Unhandled SAT student stage: ${surface}`);
}

function sectionLabel(displayOrder: number, title: string): string {
  return `Section ${displayOrder + 1}: ${title}`;
}

/**
 * The unsynced warning is deliberately two-stage. The first stage appears well
 * before the 15 s batch timeout is exhausted, so it must not claim failure; the
 * second stage is the actionable one. Vite env overrides exist for E2E timing
 * only; production uses the defaults.
 */
function envMilliseconds(key: string, fallback: number): number {
  const raw = Number((import.meta.env as Record<string, unknown>)[key]);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const SAT_UNSYNCED_SLOW_MS = envMilliseconds("VITE_SAT_UNSYNCED_NOTICE_MS", 10_000);
const SAT_UNSYNCED_OFFLINE_MS = Math.max(
  SAT_UNSYNCED_SLOW_MS,
  envMilliseconds("VITE_SAT_UNSYNCED_OFFLINE_MS", 30_000),
);
/** UI rollback switch. Correctness fixes (settlement, forced flush) stay on. */
const SAT_UNSYNCED_NOTICE_ENABLED =
  String((import.meta.env as Record<string, unknown>)["VITE_SAT_UNSYNCED_NOTICE"] ?? "on").toLowerCase() !== "off";

/** Save failures that already own a banner and must not double-report. */
const SAT_TERMINAL_SAVE_FAILURES = new Set(["terminal", "superseded", "expired", "module_closed"]);

export function SatStudentSessionRoute({
  scheduleId,
  attemptId,
  candidateId,
  attemptSnapshot,
  runtimeSnapshot,
  liveSocketConnected,
  attemptUpdateToken,
  leaseEpoch,
  controlEpoch,
  bootstrapSeed = null,
  initialIsLoading = false,
  allowRoomRetakes = false,
  onExit,
}: SatStudentSessionRouteProps) {
  const exam = useSatExamController({
    scheduleId,
    attemptId,
    candidateId,
    attemptSnapshot: attemptSnapshot ?? null,
    runtimeSnapshot,
    liveSocketConnected,
    attemptUpdateToken,
    leaseEpoch,
    controlEpoch,
    bootstrapSeed,
    initialIsLoading,
  });
  const livePolicy = useSatLivePolicy(scheduleId, attemptId, Boolean(exam.data));
  const pause = useSatStudentPause(scheduleId, attemptId, Boolean(exam.data), exam.persistence, livePolicy.policy?.revision);
  const reading = useSatReadingPreferences(scheduleId, attemptId);
  /**
   * Whether the eliminator is ON — one switch for the whole attempt: turned on,
   * it stays on for every question until the student turns it off.
   *
   * The choices a student actually crossed out are data and live in the
   * response draft (`eliminatedOptionIds`), persisted like every other answer
   * edit. This is only the presentation state of "the cut control is showing".
   * It is attempt-scoped client state that outlives a page reload (the hook
   * owns that), never server state.
   */
  const eliminator = useSatEliminatorMode(scheduleId, attemptId);
  /**
   * Which module attempt the exam's own chrome belongs to, resolved here rather
   * than in the answering branch because the Notes record below is read through
   * a hook — and hooks run in every render, above every phase early-return.
   * Empty until a module resolves, which reads as "no record", and the value the
   * shell is handed is always computed for the module attempt it mounts in.
   */
  const moduleAttemptKey = exam.stateModuleAttempt?.id ?? exam.stateModule?.id ?? "";
  /**
   * The Notes column this module attempt was left with, read at MOUNT time and
   * keyed to the module attempt — which is what makes it safe to read during
   * render: the value is only ever consumed by a shell mounting for this module
   * attempt, and a module change mounts a different shell, whose own record
   * answers for it (a new module is a new context, so it starts closed even when
   * the previous one was left open).
   */
  const initialNotesColumnOpen = useMemo(
    () => loadSatNotesColumnOpen(scheduleId, attemptId, moduleAttemptKey),
    [attemptId, moduleAttemptKey, scheduleId],
  );
  const reportNotesColumnOpen = useCallback(
    (open: boolean) => saveSatNotesColumnOpen(scheduleId, attemptId, moduleAttemptKey, open),
    [attemptId, moduleAttemptKey, scheduleId],
  );
  // Bluebook Help + Shortcuts (Phases 2-3): transient route-level state.
  // Timer unaffected. Single-modal rule: at most one open at a time.
  const [helpOpen, setHelpOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  // Bluebook Unscheduled Break (Phase 8): confirm + veil, both transient.
  // The module timer keeps running; answer persistence is unaffected.
  // Available in module phase only (review has no module clock to veil).
  const [breakConfirmOpen, setBreakConfirmOpen] = useState(false);
  const [breakVeilOpen, setBreakVeilOpen] = useState(false);

  const { state, data, result, error, commands, persistence } = exam;
  const [staffNotice, setStaffNotice] = useState<string | null>(null);
  const staffControlRevision = data?.staffControl?.revision;
  const staffControlAction = data?.staffControl?.action;
  const staffControlTime = data?.staffControl?.remainingSeconds;
  const staffControlDestination = data?.staffControl?.destination;
  const staffControlSection = data?.staffControl?.sectionKey;
  useEffect(() => {
    if (staffControlRevision == null || !staffControlAction) { setStaffNotice(null); return; }
    const section = staffControlSection === 'math' ? 'Math' : 'Reading and Writing';
    const destination = staffControlDestination === 'break' ? 'Break'
      : staffControlDestination === 'module_2' ? `${section} Module 2` : `${section} Module 1`;
    const time = staffControlTime == null ? null : `${Math.floor(staffControlTime / 60)}:${String(staffControlTime % 60).padStart(2, '0')}`;
    setStaffNotice(staffControlAction === 'move'
      ? `Your proctor moved you to ${destination}.`
      : time ? `Your proctor set your timer to ${time}.` : 'Your proctor updated your remaining time.');
    const timer = window.setTimeout(() => setStaffNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [attemptId, staffControlRevision, staffControlAction, staffControlTime, staffControlDestination, staffControlSection]);
  const staffControlNotice = staffNotice ? <SatControlBanner tone="info" onDismiss={() => setStaffNotice(null)}>{staffNotice}</SatControlBanner> : null;

  useEffect(() => {
    try {
      return startSatDiagnostics({ scheduleId, attemptId, send: assessmentDeliveryApi.recordDiagnostic });
    } catch { return undefined; }
  }, [scheduleId, attemptId]);
  useEffect(() => {
    if (persistence.failureKind === "superseded") {
      recordSatDiagnostic('access_rejected', { reason: 'ownership', pendingMutationCount: persistence.pendingCount });
    }
  }, [persistence.failureKind, persistence.pendingCount]);
  // A banner the student closed stays closed until its message changes: a new
  // proctor note or a new error opens the strip again. Dismissal lives here,
  // above the phase branches, so it survives module ↔ review transitions.
  const [dismissedNotices, setDismissedNotices] = useState<{ warning: string | null; error: string | null; lease: string | null }>({
    warning: null,
    error: null,
    lease: null,
  });
  useEffect(() => {
    setDismissedNotices({ warning: null, error: null, lease: null });
  }, [attemptId, scheduleId]);
  useEffect(() => {
    if (exam.warning) return;
    setDismissedNotices((current) => (current.warning === null ? current : { ...current, warning: null }));
  }, [exam.warning]);
  useEffect(() => {
    if (error) return;
    setDismissedNotices((current) => (current.error === null ? current : { ...current, error: null }));
  }, [error]);
  useEffect(() => {
    if (persistence.failureKind === "superseded") return;
    setDismissedNotices((current) => (current.lease === null ? current : { ...current, lease: null }));
  }, [persistence.failureKind]);
  // Unsynced-answer warning. The age is computed from the engine's one
  // timestamp per window, so typing does not restart it; the interval only
  // exists while there is pending work.
  const unsyncedSince = persistence.unsyncedSince ?? null;
  const [unsyncedAgeMs, setUnsyncedAgeMs] = useState(0);
  useEffect(() => {
    if (unsyncedSince === null) {
      setUnsyncedAgeMs(0);
      return;
    }
    const update = () => setUnsyncedAgeMs(Math.max(0, Date.now() - unsyncedSince));
    update();
    const timer = window.setInterval(update, 1_000);
    return () => window.clearInterval(timer);
  }, [unsyncedSince]);
  const [dismissedUnsynced, setDismissedUnsynced] = useState<string | null>(null);
  useEffect(() => {
    setDismissedUnsynced(null);
  }, [attemptId, scheduleId]);
  const unsyncedSeverity = satUnsyncedSeverity(
    unsyncedAgeMs,
    SAT_UNSYNCED_SLOW_MS,
    SAT_UNSYNCED_OFFLINE_MS,
  );
  const unsyncedReplacedByFailure = persistence.failureKind !== null &&
    SAT_TERMINAL_SAVE_FAILURES.has(persistence.failureKind);
  const unsyncedKey = unsyncedReplacedByFailure || !SAT_UNSYNCED_NOTICE_ENABLED
    ? null
    : satUnsyncedDismissKey(unsyncedSince, unsyncedSeverity);
  const visibleUnsynced = unsyncedKey !== null && dismissedUnsynced !== unsyncedKey
    ? unsyncedSeverity
    : null;
  const visibleWarning = exam.warning && exam.warning !== dismissedNotices.warning ? exam.warning : null;
  const visibleError = error && error !== dismissedNotices.error ? error : null;
  const loadMediaUrl = useCallback(async (assetId: string, options?: { fresh?: boolean }): Promise<string | null> => {
    try {
      return await loadAssessmentDeliveryMedia(scheduleId, attemptId, assetId, options);
    } catch {
      return null;
    }
  }, [attemptId, scheduleId]);
  useEffect(() => () => releaseAssessmentDeliveryMedia(scheduleId, attemptId), [attemptId, scheduleId]);
  const reportMediaFailure = useCallback((assetId: string, questionId: string) => {
    emitStudentObservabilityMetric("sat_media_load_failed", {
      assetId,
      questionId,
      versionId: data?.versionId,
      scheduleId,
      attemptId,
      reason: "media_request_failed",
    });
  }, [attemptId, data?.versionId, scheduleId]);
  // Phase 04 hold-previous-UI vessel: a render-time fallback (ref, not
  // state — holding must not itself trigger renders or reset clocks).
  // Updated only on successful module/review renders; cleared on identity
  // change, terminal phases, and unmount. The held element keeps its
  // already-mounted calculator host (no remount on skew); the bounded
  // fallback below mounts none (bare per Phase 01/03 single-surface rule).
  const lastValidFrameRef = useRef<{ element: ReactElement; renderedAt: number } | null>(null);
  const identityKey = `${scheduleId}:${attemptId}:${candidateId}`;
  const pendingSection = data && exam.pendingModule
    ? sectionForModule(data, exam.pendingModule.id)
    : null;
  const initialEntry = Boolean(
    data && state.phase === "directions" && isSatInitialEntry(data, exam.pendingModule),
  );
  const recoveryBoundaryAttempt = data?.attempt.moduleAttempts.find((item) =>
    item.satBoundary?.phase === "blocked" && !item.satBoundary.resolution,
  ) ?? null;
  const prevIdentityKeyRef = useRef<string | null>(null);
  if (prevIdentityKeyRef.current !== identityKey) {
    prevIdentityKeyRef.current = identityKey;
    lastValidFrameRef.current = null;
  }
  /**
   * A render carrying a different attempt/candidate is not a transition: it is a
   * different page. The stage host replaces the surface at once — no cross-fade
   * of the previous attempt's exam into the new one, and no layer of the old
   * attempt left fading behind it.
   */
  const attemptChangedRef = useRef(identityKey);
  const attemptChanged = attemptChangedRef.current !== identityKey;
  attemptChangedRef.current = identityKey;
  /**
   * The one way a student stage reaches the viewport.
   *
   * Everything the route renders goes through the host, so the student has
   * exactly one surface at a time and a stage change is a cross-fade instead of
   * a cut from one full-screen tree to another. `children` may be a keyed array
   * when a stage renders more than one layer (the module handoff adds its status
   * card beside the frozen exam frame) — position 0 is the stage's own surface in
   * every case, which is what keeps the exam frame mounted across a handoff.
   */
  // Desmos is Math-only and module-policy-gated (INV-001): one selector
  // owns the live + pending decision (domain/satCalculatorAvailability).
  // Same section gate as the live module: an unresolved section reads as
  // Reading and Writing, so it never prewarms one.
  const pendingSectionKey = toSatSectionKey(
    data && exam.pendingModule ? sectionForModule(data, exam.pendingModule.id)?.sectionKey : undefined,
  );
  const calculatorModule = selectCalculatorAvailable({
    phase: state.phase,
    calculatorCapable:
      (state.phase === "module" || state.phase === "review") &&
      state.toolCapabilities.calculator,
    stateModule: exam.stateModule,
    pendingModule: exam.pendingModule,
    pendingSectionKey,
  });

  // Warm the live or upcoming Math module. The section-entry form phase stays
  // bare (no host — preconnect alone warms): a form student must never mount
  // a hidden Desmos document (INV-002 form boundary, C14).
  const prewarmEligibleModule = calculatorModule;

  const prewarmAttempt = data && prewarmEligibleModule
    ? findAttemptForModule(data, prewarmEligibleModule.id)
    : undefined;
  // A pending module may not have its server attempt yet; retain its iframe host.
  // Host identity is preserved (the inner panel key stays
  // schedule:attempt:moduleId) — only the attempt id shown here swaps from
  // the synthetic prewarm: id to the real module attempt id.
  const calculatorModuleAttemptId =
    (state.phase === "module" || state.phase === "review") &&
    prewarmEligibleModule &&
    exam.stateModuleAttempt
      ? exam.stateModuleAttempt.id
      : (prewarmAttempt?.id ??
        ((state.phase === "directions" || state.phase === "break") && prewarmEligibleModule
          ? `prewarm:${prewarmEligibleModule.id}`
          : null));
  const persistenceInteractionBlocked =
    persistence.failureKind === "superseded" || persistence.failureKind === "terminal" || persistence.failureKind === "expired";
  const calculatorDisabled = exam.blocked || exam.isSubmitting || persistenceInteractionBlocked;
  const calculatorHost = calculatorModuleAttemptId ? (
    <SatCalculatorHost
      key={identityKey}
      moduleId={prewarmEligibleModule!.id}
      examZoom={reading.preferences.examZoom}
      contrastMode={reading.preferences.contrastMode}
      open={state.phase === "module" && state.activeTools.calculator}
      scheduleId={scheduleId}
      attemptId={attemptId}
      moduleAttemptId={calculatorModuleAttemptId}
      disabled={calculatorDisabled}
      onClose={() => commands.closeTool("calculator")}
    />
  ) : null;

  const releaseCompletedMedia = useCallback(() => releaseAssessmentDeliveryMedia(scheduleId, attemptId), [scheduleId, attemptId]);
  const stageHost = (target: Pick<SatStudentStage, "kind" | "key"> | { kind: "section-entry-form"; key: string }, children: ReactNode) => (
    <>
      <SatTemporalRuntime model={exam.temporalModel ?? null} onBoundary={exam.onTemporalBoundary}>
        <SatStudentStageHost
          stage={target}
          focusKey={target.kind === "exam" ? `${target.key}:${moduleAttemptKey}` : target.key}
          instant={attemptChanged}
          onExitComplete={target.kind === "complete" ? releaseCompletedMedia : undefined}
        >
          {children}
        </SatStudentStageHost>
      </SatTemporalRuntime>
      {data && (target.kind === "exam" || target.kind === "pre-start" || target.kind === "scheduled-break") ? calculatorHost : null}
    </>
  );
  useEffect(() => {
    lastValidFrameRef.current = null;
  }, [identityKey]);
  useEffect(() => {
    return () => {
      lastValidFrameRef.current = null;
    };
  }, []);
  const heldFrame = lastValidFrameRef.current;
  const heldFrameFresh =
    heldFrame != null && Date.now() - heldFrame.renderedAt < SKEW_HOLD_MS;
  /**
   * The page lock and the measured exam height belong to the ATTEMPT, not to a
   * phase: a module handoff and the scheduled break happen inside the same
   * attempt, and releasing the lock between them re-acquired it on the next
   * module — re-measuring the viewport and restoring a document scroll the exam
   * had already taken. Terminal phases still release it.
   */
  const examViewportActive =
    state.phase === "module" ||
    state.phase === "review" ||
    state.phase === "directions" ||
    state.phase === "break" ||
    state.phase === "submitting";
  const examViewport = useStudentExamViewport(examViewportActive, { adaptToBrowserZoom: true });
  useStudentExamPageLock(examViewportActive);
  useStudentFocusedControlVisibility(examViewportActive && examViewport.keyboardOpen);
  const flushAnnotations = useCallback(() => {
    // The durability engine publishes offline/failure status to the shell; local edits remain recoverable.
    void persistence.flush().catch(() => undefined);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- persistence object identity churns; flush is the stable seam.
  }, [persistence.flush]);
  const activeQuestionIndex =
    state.phase === "module" || state.phase === "review" ? state.questionIndex : -1;
  useEffect(() => {
    // Ephemeral UI resets on navigation: Help/Shortcuts/Break never linger.
    // The eliminator deliberately does NOT reset here — it is one switch for
    // the attempt (see `eliminator`) and stays on until the student turns it off.
    setHelpOpen(false);
    setShortcutsOpen(false);
    setBreakConfirmOpen(false);
    setBreakVeilOpen(false);
  }, [activeQuestionIndex]);

  useEffect(() => {
    ensureDesmosPreconnect();
  }, []);

  /* ------------------------------------------------------------------ *
   * The stage (Stage model)
   *
   * One decision, from facts the route already holds: which single surface the
   * student is on. Everything below renders through the host, so a module
   * handoff is a content change inside the exam stage rather than a walk
   * through intermediate screens.
   * ------------------------------------------------------------------ */
  const liveQuestionId =
    state.phase === "module" && "questionIds" in state
      ? state.questionIds[state.questionIndex]
      : null;
  const liveQuestion =
    liveQuestionId && exam.stateModule
      ? exam.stateModule.questions.find(
          (candidate) => candidate.examQuestionId === liveQuestionId,
        ) ?? null
      : null;
  // Every figure in the module is downloaded ahead of the student, so reaching
  // an image question finds it already there instead of waiting for it. The
  // question on screen requests its own figures; the warm-up waits for those
  // before its lanes start, so they never share a slow link with the module.
  // Joined as strings so a re-delivered (but identical) module does not
  // restart the warm-up.
  const mediaWarmUp = useMemo(
    () => satMediaWarmUp(exam.stateModule?.questions ?? [], liveQuestionId),
    [exam.stateModule, liveQuestionId],
  );
  const onScreenAssetIdsKey = mediaWarmUp.onScreen.join("\n");
  const warmUpAssetIdsKey = mediaWarmUp.rest.join("\n");
  useEffect(() => {
    if (!warmUpAssetIdsKey) return;
    const queue = warmUpAssetIdsKey.split("\n");
    let cancelled = false;
    const warm = async () => {
      for (let assetId = queue.shift(); assetId && !cancelled; assetId = queue.shift()) {
        await loadMediaUrl(assetId);
      }
    };
    const onScreen = onScreenAssetIdsKey ? onScreenAssetIdsKey.split("\n") : [];
    void Promise.all(onScreen.map((assetId) => loadMediaUrl(assetId))).then(() => {
      for (let lane = 0; lane < 3 && !cancelled; lane += 1) void warm();
    });
    return () => {
      cancelled = true;
    };
  }, [loadMediaUrl, onScreenAssetIdsKey, warmUpAssetIdsKey]);
  const terminated =
    data?.proctorStatus === "terminated" ||
    data?.scheduleRuntimeStatus === "completed" ||
    data?.scheduleRuntimeStatus === "cancelled";
  const allModulesFinal =
    Boolean(data) &&
    (data?.attempt.moduleAttempts.length ?? 0) > 0 &&
    (data?.attempt.moduleAttempts.every(
      (moduleAttempt) => moduleAttempt.state === "submitted" || moduleAttempt.state === "locked",
    ) ?? false);
  const stage = deriveSatStudentStage({
    runnerPhase: state.phase,
    hasData: Boolean(data),
    loadFailed: Boolean(error) && !data,
    hasResult: Boolean(data?.result) || Boolean(result),
    terminated,
    terminatedByProctor: data?.proctorStatus === "terminated",
    recoveryModuleAttemptId: recoveryBoundaryAttempt?.id ?? null,
    finalizationFailed: Boolean(error),
    awaitingStaffRoute: Boolean(data?.awaitingStaffRoute),
    allModulesFinal,
    isInitialEntry: initialEntry,
    pendingModule:
      data && exam.pendingModule && pendingSection
        ? {
            id: exam.pendingModule.id,
            title: studentModuleTitle(exam.pendingModule),
            sectionKey: toSatSectionKey(pendingSection.sectionKey),
            startsNewSection: moduleStartsNewSection(data, exam.pendingModule.id),
            started: Boolean(
              data.attempt.moduleAttempts.find(
                (moduleAttempt) => moduleAttempt.moduleId === exam.pendingModule?.id,
              )?.startedAt,
            ),
          }
        : null,
    explicitModuleEntryRequired: exam.entryRequiresConfirmation,
    hasExamFrame: heldFrame !== null,
    frameFresh: heldFrameFresh,
    moduleResolved: Boolean(exam.stateModule && exam.stateModuleAttempt && exam.stateSection),
    moduleQuestionResolved: state.phase !== "module" || (liveQuestion !== null && liveQuestionId !== null),
    pendingBreakSeconds: exam.pendingBreakSeconds,
    breakWindow: exam.breakWindow,
    pendingSectionWaitSeconds: exam.pendingSectionWaitSeconds,
    attemptKey: identityKey,
  });
  const completionRecoveryExceptions = data?.attempt.moduleAttempts.flatMap((moduleAttempt) => {
    const boundary = moduleAttempt.satBoundary;
    const receipt = boundary?.resolutionReceipt;
    if (boundary?.resolution !== "continue_confirmed" || !receipt) return [];
    const module = data.sections.flatMap((section) => section.modules)
      .find((candidate) => candidate.id === moduleAttempt.moduleId);
    return [{ moduleTitle: module ? studentModuleTitle(module) : "SAT module", receipt }];
  }) ?? [];

  if (!data) {
    if (stage.kind === "error") {
      return stageHost(
        stage,
        <SatErrorSurface
          title="SAT delivery unavailable"
          description="Your responses are safe. The exam could not be loaded just now."
          {...(error ? { detail: error } : {})}
          actionLabel="Exit"
          onAction={() => void onExit()}
        />,
      );
    }
    return stageHost(
      stage,
      <SatPreStartScreen
        reason="loading"
        runtimeStatus="loading"
        proctorStatus="connecting"
        stageReady={false}
      />,
    );
  }

  if (stage.kind === "complete") {
    lastValidFrameRef.current = null;
    // The finished screen carries no unsynced-draft banner. Quarantine records
    // are written routinely by finalize/ack-supersede reconciliation, so a
    // quarantined or still-pending draft could decorate a clean sitting with a
    // proctor-contact warning. The durability engine still holds and retries
    // those drafts; that signal is not part of the student's terminal surface.
    // Eva SIM is an independent post-completion surface: its own polling,
    // never a new exam stage, and the same group in both report branches.
    return stageHost(
      stage,
      <SatEvaCompletionGate
        scheduleId={scheduleId}
        attemptId={attemptId}
        recoveryException={completionRecoveryExceptions.length > 0}
        renderComplete={(eva) => {
          const completion: ComponentProps<typeof SatCompleteScreen> = {
            result: data.result ?? result,
            onExit: () => onExit("completed"),
            recoveryExceptions: completionRecoveryExceptions,
            eva,
            answered: {
              key: `student:${scheduleId}:${attemptId}`,
              sections: data.sections,
              preparePdf: (request, signal) =>
                assessmentDeliveryApi.answeredExamPdf(scheduleId, attemptId, request, signal),
            },
          };
          return allowRoomRetakes ? (
            <SatRoomCompletion
              key={attemptId}
              scheduleId={scheduleId}
              attemptId={attemptId}
              livePolicy={livePolicy.policy ?? null}
              {...completion}
              retakeActions={<SatRoomRetakeActions scheduleId={scheduleId} attemptId={attemptId} candidateId={candidateId} />}
            />
          ) : (
            <SatCompleteScreen
              {...completion}
              reportVisible={livePolicy.policy?.reportVisible ?? true}
              answerKeysAllowed={livePolicy.policy?.includeAnswerKeyInPdf ?? true}
            />
          );
        }}
      />,
    );
  }
  if (pause.state?.paused && stage.kind !== "terminated") {
    return stageHost(
      { kind: "error", key: `student-paused:${identityKey}` },
      <SatStudentPausedScreen pending={pause.pending} error={pause.error} onAction={() => void pause.setPaused(false)} />,
    );
  }
  const pauseAction = pause.state?.allowed && livePolicy.policy?.pauseOnLeave !== false && !exam.blocked && !exam.answerInteractionBlocked ? (
    <SatPauseAndLeaveAction pending={pause.pending} error={pause.error} onAction={() => void pause.setPaused(true)} />
  ) : null;
  if (stage.kind === "awaiting-route") {
    lastValidFrameRef.current = null;
    return stageHost(stage, <SatAwaitingRouteScreen onExit={onExit} />);
  }
  if (stage.kind === "recovery-exception") {
    lastValidFrameRef.current = null;
    const module = data.sections.flatMap((section) => section.modules)
      .find((candidate) => candidate.id === recoveryBoundaryAttempt?.moduleId);
    return stageHost(
      stage,
      <SatRecoveryExceptionScreen
        mode={data.satSessionMode === "practice" ? "practice" : "classroom"}
        kind={recoveryBoundaryAttempt?.state === "not_started" && !recoveryBoundaryAttempt.startedAt ? "entry" : "work"}
        moduleTitle={module ? studentModuleTitle(module) : "This module"}
        moduleAttemptId={stage.moduleAttemptId}
        boundaryRevision={recoveryBoundaryAttempt?.satBoundary?.revision ?? 0}
        onRetry={commands.refreshRecoveryState}
        onResolve={commands.resolveRecovery}
      />,
    );
  }
  if (stage.kind === "terminated") {
    lastValidFrameRef.current = null;
    return stageHost(
      stage,
      <SatTerminatedScreen
        note={
          // A code-start candidate who never began: no exam was taken and no
          // score exists, whoever closed the window.
          data.satStartPolicy?.mode === "access_code" && data.satStartPolicy.state === "closed"
            ? "The start window closed before this exam was started. No exam was taken."
            : stage.byProctor
              ? data.proctorNote
              : "The proctor has ended this exam session."
        }
        onExit={onExit}
      />,
    );
  }

  // The question shell and review page each own a normal-flow notice row.
  // Other phases place this notice before their content instead of floating it
  // over the exam viewport.
  const inModulePhase = state.phase === "module";
  const inReviewPhase = state.phase === "review";
  const takeOverDurabilityLease = () => {
    void exam.commands.takeOverDurabilityLease().catch((takeoverError: unknown) => {
      // Single-writer attempts move only through an approved device change.
      // Reloading re-enters as a blocked browser, which offers the request.
      if ((takeoverError as { code?: unknown } | null)?.code === "TRANSFER_APPROVAL_REQUIRED") {
        window.location.reload();
        return;
      }
      exam.setError(
        takeoverError instanceof Error
          ? takeoverError.message
          : "Unable to continue on this device."
      );
    });
  };
  const leaseNoticeKey = persistence.failure ?? "superseded";
  const leaseConflictNotice = persistence.failureKind === "superseded" && dismissedNotices.lease !== leaseNoticeKey ? (
    <SatLeaseConflictNotice
      error={persistence.failure}
      isTakingOver={persistence.isTakingOver}
      onTakeOver={takeOverDurabilityLease}
      onDismiss={() => setDismissedNotices((current) => ({ ...current, lease: leaseNoticeKey }))}
    />
  ) : null;
  const withCalculatorHost = (content: ReactNode) => (
    <>
      {!inModulePhase && !inReviewPhase ? <>{leaseConflictNotice}{pauseAction}
              {staffControlNotice}</> : null}
      {content}
    </>
  );

  if (stage.kind === "finalizing") {
    // Exam-day P1: a failed finalization must be visible and retryable — never
    // a bare spinner. Recovery polling continues underneath, so the panel can
    // also resolve on its own when connectivity returns.
    if (stage.failed) {
      return stageHost(
        stage,
        <div
          className="sat-ui grid min-h-[100dvh] place-items-center bg-[var(--sat-background)] px-6 py-8 text-[var(--sat-text)]"
          role="alert"
        >
          <div className="w-full max-w-md text-center">
            <h1
              data-sat-stage-heading="true"
              tabIndex={-1}
              className="text-[20px] font-semibold tracking-tight"
            >
              {exam.answersRecorded
                ? "Your answers are recorded — finishing the result…"
                : "Submission interrupted — your answers are safe"}
            </h1>
            <p className="mt-2 text-[15px] leading-6 text-[var(--sat-text-secondary)]">
              {exam.answersRecorded
                ? "The result could not be generated just now. Keep this screen open; it will complete automatically, or retry now."
                : "The final step could not be sent just now. Your saved answers remain on this device and the server."}
            </p>
            <p className="mt-3 break-words text-[13px] leading-5 text-[var(--sat-text-secondary)]">
              {error}
            </p>
            <button
              type="button"
              onClick={() => void commands.retryFinalization()}
              disabled={exam.isSubmitting}
              className="sat-touch-target sat-pressable mt-6 inline-flex items-center justify-center rounded-full border border-[var(--sat-divider)] bg-[var(--sat-surface)] px-5 text-[14px] font-semibold text-[var(--sat-text)] hover:bg-[var(--sat-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sat-focus)] focus-visible:ring-offset-2 disabled:opacity-60"
            >
              {exam.isSubmitting ? "Retrying…" : "Retry finalization"}
            </button>
          </div>
        </div>,
      );
    }
    return stageHost(
      stage,
      <SatLoadingSurface
        kind="finalizing"
        label={
          exam.timeoutTransitionStarted
            ? SAT_COPY.timeout.recordingAnswers
            : SAT_COPY.transitions.finalizingResult
        }
      />,
    );
  }

  const sectionFormBoundary = stage.kind === "pre-start" || (
    stage.kind === "scheduled-break" && !exam.breakWindow.blocksEntry &&
    exam.pendingSectionWaitSeconds <= 0 && exam.sectionEntry?.state?.state !== "waiting"
  );
  if (sectionFormBoundary && exam.sectionEntry && !exam.sectionEntry.ready) {
    return stageHost(
      { kind: "section-entry-form", key: `${identityKey}:form:${exam.pendingModule?.id ?? "pending"}` },
      <SatSectionEntryScreen
        key={`${identityKey}:${exam.pendingModule?.id}`}
        scheduleId={scheduleId}
        attemptId={attemptId}
        sectionKey={pendingSection ? toSatSectionKey(pendingSection.sectionKey) : undefined}
        state={exam.sectionEntry.state}
        loading={exam.sectionEntry.loading}
        error={exam.sectionEntry.error}
        onRefresh={exam.sectionEntry.refresh}
        footer={data.attempt.moduleAttempts.every(attempt => !attempt.startedAt) ? (
          <SatWriterTransferControl scheduleId={scheduleId} attemptId={attemptId} />
        ) : null}
      />,
    );
  }

  if (stage.kind === "scheduled-break") {
    // One break surface: the same card stays mounted until the next active
    // module replaces it — never "Opening Math…".
    return stageHost(
      stage,
      <SatScheduledBreakScreen
        phase={stage.phase}
        nextSectionKey={stage.nextSectionKey}
        remainingSeconds={stage.remainingSeconds}
        nextHasForm={exam.sectionEntry?.state?.state === "waiting"}
        requiresEntryConfirmation={Boolean(data.satDeliveryPolicy)}
        onSurfaceMounted={exam.setBreakSurfaceMounted}
        notice={
          exam.breakEntry.blocked ??
          (exam.breakEntry.retrying
            ? "Still preparing your break. Please wait."
            : exam.breakEndStalled
              ? "Still opening the next section. Please wait."
              : null)
        }
      />,
    );
  }

  if (stage.kind === "pre-start") {
    // SAT access-code start: this candidate's own code redemption, not the
    // room's runtime, opens their first module.
    const startPolicy = data.satStartPolicy;
    if (startPolicy?.mode === "access_code" && startPolicy.state !== "started") {
      return stageHost(
        stage,
        <SatStartCodeScreen
          key={identityKey}
          policy={startPolicy}
          submitting={exam.isStarting}
          onSubmit={commands.startWithCode}
          onExit={() => void onExit()}
          footer={<SatWriterTransferControl scheduleId={scheduleId} attemptId={attemptId} />}
        />,
      );
    }
    return stageHost(
      stage,
      withCalculatorHost(
        <SatPreStartScreen
          reason={stage.reason}
          runtimeStatus={data.scheduleRuntimeStatus}
          proctorStatus={data.proctorStatus}
          stageReady={exam.pendingStageReady}
          {...(exam.pendingModule ? { moduleTitle: studentModuleTitle(exam.pendingModule) } : {})}
          startingEntry={exam.isStarting}
          {...(stage.reason === "module-entry"
            ? { onStartModule: () => { void commands.startPendingModule(); } }
            : {})}
          entryWindowExpired={exam.entryWindowExpired}
          onCheckEntryStatus={() => { void commands.refreshRecoveryState(); }}
          startingModuleTwo={Boolean(exam.pendingModule && data.attempt.moduleAttempts.some(
            (attempt) => attempt.moduleId === exam.pendingModule?.id && attempt.state === "not_started" && attempt.autoStartAt,
          ))}
          footer={
            // Self-service device change exists only before any timed module
            // starts; afterwards a proctor approves it (server-enforced).
            stage.reason === "waiting" && data.attempt.moduleAttempts.every((attempt) => !attempt.startedAt) ? (
              <SatWriterTransferControl scheduleId={scheduleId} attemptId={attemptId} />
            ) : null
          }
        />,
      ),
    );
  }

  if (stage.kind === "error") {
    // Phase 03 bare-branch rule: an error surface owns the full screen.
    return stageHost(
      stage,
      <SatErrorSurface
        title={
          stage.reason === "question" ? "SAT question unavailable" : "SAT state unavailable"
        }
        description={
          stage.reason === "question"
            ? "The active question could not be recovered."
            : "The assessment state could not be recovered."
        }
        actionLabel="Exit"
        onAction={() => void onExit()}
      />,
    );
  }

  /* Exhaustive by construction: every non-exam stage kind returned above. A new
   * kind added to the selector fails THIS assignment at compile time instead of
   * silently rendering the exam frame for it. */
  const examStage: SatExamStage = stage;

  /* ------------------------------------------------------------------ *
   * The exam stage
   *
   * One stage for the whole attempt. Its contents are the live frame, the
   * bounded skew hold (previous frame held internally while state catches
   * up — never a student-facing screen), and the bare refresh fallback.
   * M1→M2 is server-activated: the client swaps M1 UI → M2 UI directly.
   * ------------------------------------------------------------------ */
  const retainedFrame = heldFrame;
  const refreshFallback = (
    <SatLoadingSurface kind="module-refresh" label="Refreshing SAT module…" />
  );
  if (examStage.content !== "live") {
    if (!retainedFrame || examStage.content === "refreshing") {
      return stageHost(examStage, refreshFallback);
    }
    if (examStage.content === "skew-hold") {
      // Hold safety (BUG-006/CONC-03): the held frame is a cached render —
      // its props (including the calculator host's disabled flag) are frozen
      // at record time. Re-resolve disabledness at hold-render time instead:
      // the held tree is always inert while held, and when the exam is
      // currently blocked the hold pins data-sat-skew-hold-disabled so no
      // stale calculator interaction survives a pause that landed mid-skew
      // (INV-005 TOCTOU closed).
      return stageHost(examStage, [
        <SatPresenceSurface
          key="sat-exam-frame"
          className="sat-ui min-h-[100dvh] min-w-0"
          data-sat-student-frame
          data-sat-skew-hold="true"
          data-sat-skew-hold-disabled={calculatorDisabled ? "true" : undefined}
          inert
        >
          {retainedFrame.element}
        </SatPresenceSurface>,
      ]);
    }
    return assertNever(examStage.content);
  }

  if (state.phase !== "module" && state.phase !== "review") {
    // Unreachable: the stage reports `live` only while the runner is in a
    // working phase. It stays as the narrowing guard the frame reads below need
    // (and as the honest answer if a future phase ever resolves a module).
    return stageHost(examStage, refreshFallback);
  }

  const stateModule = exam.stateModule;
  const stateSection = exam.stateSection;
  if (!stateModule || !stateSection) {
    // The stage only reports `live` when both resolve; a frame that vanished
    // between the two reads is a resolution failure, not a handoff.
    return stageHost(stage, refreshFallback);
  }

  const navigationItems = buildSatQuestionNavigationItems(
    state.questionIds,
    state.questionIndex,
    state.responses,
    stateModule.questions
  );
  const answeredCount = answeredSatQuestionCount(
    state.questionIds,
    state.responses,
    stateModule.questions
  );
  const activeSectionLabel = sectionLabel(stateSection.displayOrder, stateSection.title);

  if (state.phase === "review") {
    // Phase 04: record the last valid review frame (element cached at render
    // time; clocks keep reading live exam.remainingSeconds, so the hold never
    // resets the countdown; hold is read-only w.r.t. navigation — a live
    // answer dispatch wins and the next resolved render replaces the cache).
    const reviewElement = withCalculatorHost(
      <>
        {exam.blocked ? <SatBlockingOverlay note={data.proctorNote} /> : null}
        {/* Integrity hold: acknowledges only — the review surface, module
            attempt, answers and timer stay exactly as they were. */}
        <SatIntegrityWarning
          open={exam.pendingTabSwitchWarning !== null}
          onContinue={exam.acknowledgeTabSwitchWarning}
        />
        {exam.answerInteractionBlocked ? (
          <SatTimeoutOverlay
            saveFailureKind={persistence.failureKind}
            saveFailure={persistence.failure}
            onRetrySave={() => void persistence.retryFailed()}
            closeStalled={exam.timeoutCloseStalled}
            onRetryClose={commands.retryTimeoutClose}
            recoveryMode={data.satDeliveryPolicy?.version === "sat_recovery_v1"}
          />
        ) : null}
        <SatReviewPage
          sectionLabel={activeSectionLabel}
          moduleTitle={studentModuleTitle(stateModule)}
          remainingLabel={formatSatTime(exam.remainingSeconds)}
          remainingSeconds={exam.remainingSeconds}
          examHeight={examViewport.stableExamHeight}
          keyboardOpen={examViewport.keyboardOpen}
          items={navigationItems}
          answeredCount={answeredCount}
          pendingSaveCount={persistence.pendingCount}
          saveFailure={persistence.failure}
          saveFailureKind={persistence.failureKind}
          currentQuestionIndex={state.questionIndex}
          notices={
            <>
              {visibleUnsynced ? (
                <SatControlBanner
                  tone="warning"
                  testId="sat-unsynced-notice"
                  onDismiss={() => {
                    setDismissedUnsynced(unsyncedKey);
                    emitStudentObservabilityMetric("sat_unsynced_notice_dismissed", {
                      scheduleId, attemptId, severity: visibleUnsynced,
                    });
                  }}
                >
                  {visibleUnsynced === "offline" ? SAT_COPY.notice.unsyncedOffline : SAT_COPY.notice.unsyncedSlow}
                </SatControlBanner>
              ) : null}
              {pauseAction}
              {staffControlNotice}
              {visibleWarning ? <SatControlBanner tone="warning" onDismiss={() => setDismissedNotices((current) => ({ ...current, warning: exam.warning }))}>Proctor message: {visibleWarning}</SatControlBanner> : null}
              {visibleError ? <SatControlBanner tone="error" onDismiss={() => setDismissedNotices((current) => ({ ...current, error }))}>{visibleError}</SatControlBanner> : null}
              {leaseConflictNotice}
            </>
          }
          onSelectQuestion={commands.returnToQuestion}
          onBack={commands.returnToModule}
          onRetrySave={() => {
            void persistence.retryFailed();
          }}
        />
      </>
    );
    lastValidFrameRef.current = { element: reviewElement, renderedAt: Date.now() };
    return stageHost(stage, [
      <SatPresenceSurface
        key="sat-exam-frame"
        className="sat-ui min-h-[100dvh] min-w-0"
        data-sat-student-frame
      >
        {reviewElement}
      </SatPresenceSurface>,
    ]);
  }

  const question = liveQuestion;
  const questionId = liveQuestionId;
  if (!question || !questionId) {
    // The stage selector owns this verdict; reaching here means the payload
    // changed between the two reads in one render.
    return stageHost(examStage, refreshFallback);
  }

  const eliminationMode = eliminator.on;
  const toggleEliminationMode = eliminator.toggle;
  const response = responseForQuestion(state.responses, questionId);
  const interactionBlocked =
    exam.blocked || exam.isSubmitting || exam.answerInteractionBlocked || persistenceInteractionBlocked || pause.pending;
  const directions = hasStructuredContent(stateModule.instructions)
    ? stateModule.instructions
    : hasStructuredContent(stateSection.instructions)
      ? stateSection.instructions
      : null;
  const saveState =
    unsyncedKey !== null
      ? ("stalled" as const)
      : persistence.failureKind === "offline"
      ? ("offline" as const)
      : persistence.failureKind === "retryable"
        ? ("retrying" as const)
        : persistence.failureKind === "superseded"
          ? ("superseded" as const)
          : persistence.failure
            ? ("failed" as const)
            : persistence.pendingCount > 0
              ? ("saving" as const)
              : ("idle" as const);

  // Phase 04: record the last valid module frame (same hold contract as
  // review above; ephemeral overlays reset on activeQuestionIndex change,
  // and hold is not navigation, so help/shortcuts/break veils neither reset
  // nor leak past hold expiry).
  const moduleElement = withCalculatorHost(
    <>
      {exam.blocked ? <SatBlockingOverlay note={data.proctorNote} /> : null}
      {exam.answerInteractionBlocked ? (
        <SatTimeoutOverlay
          saveFailureKind={persistence.failureKind}
          saveFailure={persistence.failure}
          onRetrySave={() => void persistence.retryFailed()}
          closeStalled={exam.timeoutCloseStalled}
          onRetryClose={commands.retryTimeoutClose}
          recoveryMode={data.satDeliveryPolicy?.version === "sat_recovery_v1"}
        />
      ) : null}
      {/* Integrity hold sits above every tool and dialog (blocking layer): a
          student cannot dismiss it and keep working behind it. */}
      <SatIntegrityWarning
        open={exam.pendingTabSwitchWarning !== null}
        onContinue={exam.acknowledgeTabSwitchWarning}
      />
      <SatExamShell
        moduleIdentity={stateModule.id}
        sectionLabel={activeSectionLabel}
        sectionKey={state.sectionKey}
        directions={directions}
        remainingLabel={formatSatTime(exam.remainingSeconds)}
        remainingSeconds={exam.remainingSeconds}
        examHeight={examViewport.stableExamHeight}
        keyboardOpen={examViewport.keyboardOpen}
        candidateName={data.candidateName}
        questionIndex={state.questionIndex}
        questionCount={state.questionIds.length}
        navigationItems={navigationItems}
        calculatorAvailable={calculatorModule !== null}
        calculatorOpen={state.activeTools.calculator}
        referenceAvailable={state.toolCapabilities.referenceSheet}
        referenceOpen={state.activeTools.referenceSheet}
        notesAvailable={resolveSatExamToolPolicy(state.sectionKey, stateModule.toolPolicy).notes}
        blocked={interactionBlocked}
        saveState={saveState}
        saveFailure={persistence.failure}
        notices={
          <>
            {visibleUnsynced ? (
              <SatControlBanner
                tone="warning"
                testId="sat-unsynced-notice"
                onDismiss={() => {
                  setDismissedUnsynced(unsyncedKey);
                  emitStudentObservabilityMetric("sat_unsynced_notice_dismissed", {
                    scheduleId, attemptId, severity: visibleUnsynced,
                  });
                }}
              >
                {visibleUnsynced === "offline" ? SAT_COPY.notice.unsyncedOffline : SAT_COPY.notice.unsyncedSlow}
              </SatControlBanner>
            ) : null}
            {pauseAction}
              {staffControlNotice}
              {visibleWarning ? <SatControlBanner tone="warning" onDismiss={() => setDismissedNotices((current) => ({ ...current, warning: exam.warning }))}>Proctor message: {visibleWarning}</SatControlBanner> : null}
            {visibleError ? <SatControlBanner tone="error" onDismiss={() => setDismissedNotices((current) => ({ ...current, error }))}>{visibleError}</SatControlBanner> : null}
          </>
        }
        questionNote={response.annotations.legacyQuestionNote}
        readingPreferences={reading.preferences}
        onReadingPreferencesChange={reading.setPreferences}
        onSelectQuestion={commands.selectQuestion}
        onToggleCalculator={commands.toggleCalculator}
        onToggleReference={commands.toggleReference}
        onPrevious={commands.previousQuestion}
        onNext={commands.nextQuestion}
        onReviewModule={commands.reviewModule}
        onSaveNote={(note) => commands.setAnnotationNote(questionId, note)}
        annotations={response.annotations}
        onAnnotationsChange={(annotations) => commands.setAnnotations(questionId, annotations)}
        onFlushAnnotations={flushAnnotations}
        answered={satQuestionResponseStatus(response, question.questionType) === "answered"}
        educationKey={satAnnotationEducationKey(scheduleId, attemptId)}
        onToggleMarkForReview={() => commands.toggleReview(questionId)}
        onToggleEliminationMode={toggleEliminationMode}
        initialNotesColumnOpen={initialNotesColumnOpen}
        onNotesColumnOpenChange={reportNotesColumnOpen}
        helpOpen={helpOpen}
        onOpenHelp={() => { setShortcutsOpen(false); setHelpOpen(true); }}
        onCloseHelp={() => setHelpOpen(false)}
        shortcutsOpen={shortcutsOpen}
        onOpenShortcuts={() => { setHelpOpen(false); setShortcutsOpen(true); }}
        onCloseShortcuts={() => setShortcutsOpen(false)}
        onOpenBreakConfirm={() => { setHelpOpen(false); setShortcutsOpen(false); setBreakConfirmOpen(true); }}
        breakAvailable={state.phase === "module"}
        breakConfirmOpen={breakConfirmOpen}
        onCloseBreakConfirm={() => setBreakConfirmOpen(false)}
        onTakeBreak={() => { setBreakConfirmOpen(false); setBreakVeilOpen(true); }}
        breakVeilOpen={breakVeilOpen}
        onReturnFromBreak={() => setBreakVeilOpen(false)}
        onRetrySave={() => {
          void persistence.retryFailed();
        }}
        onTakeOver={takeOverDurabilityLease}
        isTakingOver={persistence.isTakingOver}
        referenceTool={state.toolCapabilities.referenceSheet ? (controls) => (
          <SatReferenceSheetPanel
            {...controls}
            open={state.phase === "module" && state.activeTools.referenceSheet}
            disabled={interactionBlocked}
            scheduleId={scheduleId}
            attemptId={attemptId}
            moduleAttemptId={exam.stateModuleAttempt?.id ?? "unknown-module"}
            onClose={() => commands.closeTool("reference_sheet")}
          />
        ) : undefined}
      >
        <SatQuestionRenderer
          sectionKey={state.sectionKey}
          questionNumber={state.questionIndex + 1}
          selectionScopeKey={`${stateModule.id}::${questionId}`}
          question={question}
          loadMediaUrl={loadMediaUrl}
          onMediaFailure={reportMediaFailure}
          response={response}
          eliminationMode={eliminationMode}
          disabled={interactionBlocked}
          readingPreferences={reading.preferences}
          onReadingSplitRatioChange={(splitRatio) =>
            reading.setPreferences((current) => ({ ...current, splitRatio }))
          }
          onAnswerChange={(answer) => commands.setAnswer(questionId, answer)}
          onAnswerBlur={flushAnnotations}
          onToggleReview={() => commands.toggleReview(questionId)}
          onToggleEliminationMode={toggleEliminationMode}
          onToggleEliminatedOption={(optionId) =>
            commands.toggleEliminatedOption(questionId, optionId)
          }
        />
      </SatExamShell>
    </>
  );
  lastValidFrameRef.current = { element: moduleElement, renderedAt: Date.now() };
  return stageHost(stage, [
    <SatPresenceSurface
      key="sat-exam-frame"
      className="sat-ui min-h-[100dvh] min-w-0"
      data-sat-student-frame
    >
      {moduleElement}
    </SatPresenceSurface>,
  ]);
}
