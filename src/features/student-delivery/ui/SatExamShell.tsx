import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { studentPinchScale } from "@components/student/layout/useStudentExamViewport";
import { SAT_TIMER_AUTO_REVEAL_SECONDS, shouldAutoRevealTimer } from "../domain/satTiming";
import type { StructuredContent } from "../../exam-authoring/api/assessmentContracts";
import type { SatQuestionNavigationItem } from "../domain/satSelectors";
import type { SatReadingPreferences } from "../domain/satReadingPreferences";
import type { SatSectionKey } from "../application/satRunnerReducer";
import { emptySatExamToolPolicy } from "../domain/satToolPolicy";
import type { SatInteractionContext } from "../domain/satInteractionState";
import { useSatInteractionController } from "../hooks/useSatInteractionController";
import { SatSaveStatus } from "./feedback/SatSaveStatus";
import { SatExamFooter } from "./shell/SatExamFooter";
import { SatExamTopBar } from "./shell/SatExamTopBar";
import { SatQuestionNavigator } from "./shell/SatQuestionNavigator";
import { SatUnscheduledBreakDialog } from './break/SatUnscheduledBreakDialog';
import { SatUnscheduledBreakVeil } from './break/SatUnscheduledBreakVeil';
import { SatHelpModal } from './help/SatHelpModal';
import { SatShortcutsModal } from './help/SatShortcutsModal';
import { useSatShortcuts } from '../hooks/useSatShortcuts';
import type { SatToolActionBinding } from '../domain/satToolActions';
import { SatMoreMenu } from './shell/SatMoreMenu';
import { useSatExamFitZoom } from '../hooks/useSatExamFitZoom';
import { resolveSatExamZoom } from '../domain/satExamFit';
import { SAT_LINE_READER_TRIGGER, SatLineReader } from './reading/SatLineReader';
import { SatContrastContext } from './reading/SatContrastContext';
import { useSatMediaQuery } from './useSatMediaQuery';
import { useSatAnnotationSurface } from '../hooks/useSatAnnotationSurface';
import type { SatQuestionAnnotations } from '../domain/satResponses';
import { SAT_QUESTION_NOTE_EDITOR, satNotesColumnOpen, satNotesCount } from '../domain/satNotesUi';
import { SAT_COPY } from '../domain/satCopy';
import { SatAnnotationEditControls } from './annotations/SatAnnotationEditControls';
import { SatAnnotationViewContext } from './annotations/SatAnnotationViewContext';
import { SatNotesSurfaceHost } from './annotations/SatNotesSurfaceHost';
import { SatSelectionActionsPanel } from './annotations/SatSelectionActionsPanel';
import { SatExamViewportOverlay, SatExamZoomPlane } from './zoom/SatExamZoomContext';
import { SatReadingLayoutProvider, useSatReadingLayout } from './reading/SatReadingLayoutContext';
import { useStudentExamInteractionScope } from '@shared/ui/touch-selection/StudentExamInteractionScope';

export interface SatExamShellProps {
  moduleIdentity?: string;
  sectionLabel: string;
  /** Truthful section identity; R&W-only aids derive from this, never from notesAvailable. */
  sectionKey: SatSectionKey;
  directions: StructuredContent | null;
  remainingLabel: string;
  remainingSeconds?: number | undefined;
  /** Stable layout viewport height in px; null keeps the 100dvh fallback. */
  examHeight?: number | null | undefined;
  /** True while the visual viewport indicates an open software keyboard. */
  keyboardOpen?: boolean | undefined;
  candidateName: string;
  questionIndex: number;
  questionCount: number;
  navigationItems: readonly SatQuestionNavigationItem[];
  calculatorAvailable: boolean;
  calculatorOpen: boolean;
  referenceAvailable: boolean;
  referenceOpen: boolean;
  /** Annotation surface (highlight/underline/notes). Hidden when false. */
  notesAvailable?: boolean | undefined;
  blocked: boolean;
  saveState: "idle" | "saving" | "offline" | "retrying" | "stalled" | "failed" | "superseded";
  saveFailure?: string | null;
  questionNote: string;
  readingPreferences: SatReadingPreferences;
  children: ReactNode;
  /** Proctor, route, and recovery notices rendered in a dedicated exam row. */
  notices?: ReactNode | undefined;
  /** Route-owned floating tools that share the exam's visual zoom space. */
  floatingToolChildren?: ReactNode | undefined;
  referenceTool?: ((controls: { expanded: boolean; onToggleExpanded: () => void }) => ReactNode) | undefined;
  /**
   * Highlights & Notes: the shell owns annotation mutation so the contextual
   * toolbar and the note card can both write the same response. The content
   * renderer only paints marks and reports gestures.
   */
  annotations?: SatQuestionAnnotations | undefined;
  onAnnotationsChange?: ((annotations: SatQuestionAnnotations) => void) | undefined;

  onFlushAnnotations?: (() => void) | undefined;
  /** True once this question has an answer (retires the passive hint). */
  answered?: boolean | undefined;
  /**
   * Education memory key (attempt-scoped, or preview-scoped for staff
   * previews). Absent = in-memory teaching only.
   */
  educationKey?: string | null | undefined;
  onSelectQuestion: (index: number) => void;
  onToggleCalculator: () => void;
  onToggleReference: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onReviewModule: () => void;
  onSaveNote: (note: string) => void;
  helpOpen?: boolean | undefined;
  onOpenHelp?: (() => void) | undefined;
  onCloseHelp?: (() => void) | undefined;
  breakConfirmOpen?: boolean | undefined;
  onCloseBreakConfirm?: (() => void) | undefined;
  onTakeBreak?: (() => void) | undefined;
  breakVeilOpen?: boolean | undefined;
  onReturnFromBreak?: (() => void) | undefined;
  shortcutsOpen?: boolean | undefined;
  onOpenShortcuts?: (() => void) | undefined;
  onCloseShortcuts?: (() => void) | undefined;
  onCloseModals?: (() => void) | undefined;
  onNextQuestion?: (() => void) | undefined;
  onPreviousQuestion?: (() => void) | undefined;
  onToggleMarkForReview?: (() => void) | undefined;
  onToggleEliminationMode?: (() => void) | undefined;
  onZoomIn?: (() => void) | undefined;
  onZoomOut?: (() => void) | undefined;
  onZoomReset?: (() => void) | undefined;
  /**
   * Auto-fit the screen zoom when explicitly enabled; defaults to 100%.
   * The fit runs once per attempt, only when that attempt has neither decided
   * nor a zoom of its own, and writes a smaller zoom only when a pane would
   * otherwise have to scroll.
   */
  autoFitScreenZoom?: boolean | undefined;
  /**
   * True once this attempt has had its automatic zoom decision.
   *
   * It arrives as a prop because the attempt outlives this shell: a module
   * boundary unmounts and remounts the exam inside one attempt, and a decision
   * already made must not be made again.
   */
  screenZoomDecided?: boolean | undefined;
  /** Reports that decision, so the attempt can remember it across a remount. */
  onScreenZoomDecided?: (() => void) | undefined;
  onOpenBreakConfirm?: (() => void) | undefined;
  breakAvailable?: boolean | undefined;
  /** When true the More utility center (button + menu + its shortcuts) is enabled. Defaults to false (excluded for now). */
  moreAvailable?: boolean | undefined;
  onReadingPreferencesChange: (preferences: SatReadingPreferences) => void;
  /**
   * The Notes column the student left open in THIS module attempt, on return
   * (recovery). One-way seed: the shell opens the column through its normal
   * guarded intent, so a stored flag can never force a pane open where the
   * policy has no notes or the exam is blocked.
   */
  initialNotesColumnOpen?: boolean | undefined;
  /**
   * Reports the column's own state, after the student changed it. Never fired
   * for the mount value: the attempt already holds that, and reporting it back
   * would erase a flag a refused restore could not honor.
   */
  onNotesColumnOpenChange?: ((open: boolean) => void) | undefined;
  onRetrySave?: () => void;
  onTakeOver?: (() => void) | undefined;
  isTakingOver?: boolean | undefined;
}

/**
 * The exam shell, with the one measured layout truth above it.
 *
 * The provider mounts OUTSIDE the shell so the whole exam — the workspace that
 * registers itself, the Notes host that places the column, Display in the top
 * bar, and the auto-fit — reads the same decision. It cannot live inside the
 * shell's own render: a component cannot consume the context it provides, and
 * the auto-fit has to know what the reading layout decided.
 */
export function SatExamShell(props: SatExamShellProps) {
  return (
    <SatReadingLayoutProvider preferences={props.readingPreferences}>
      <SatExamShellContent {...props} />
    </SatReadingLayoutProvider>
  );
}

function SatExamShellContent(props: SatExamShellProps) {
  const [nativePinchZoomed, setNativePinchZoomed] = useState(false);
  useLayoutEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) return;
    const update = () => setNativePinchZoomed(studentPinchScale(viewport) > 1);
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    update();
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);

  const [referenceExpanded, setReferenceExpanded] = useState(false);
  const referenceBodyRef = useRef<HTMLElement | null>(null);
  const [narrowReferenceBody, setNarrowReferenceBody] = useState(false);
  useLayoutEffect(() => {
    const body = referenceBodyRef.current;
    if (!body) return;
    const measure = () => {
      const width = body.getBoundingClientRect().width;
      if (width > 0) setNarrowReferenceBody(width < 720);
    };
    measure();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    observer?.observe(body);
    return () => observer?.disconnect();
  }, []);
  const compactReference = useSatMediaQuery('(max-width: 719px), (max-height: 560px)');
  const referenceVisible = props.referenceOpen && Boolean(props.referenceTool);
  const referenceOverlaysQuestion = referenceVisible && (referenceExpanded || compactReference || narrowReferenceBody);
  useEffect(() => { setReferenceExpanded(false); }, [props.referenceOpen, props.moduleIdentity]);
  // Strangler step 1: the interaction machine owns the exclusive surface +
  // the live annotation selection; the runner stays authoritative for exam
  // truth. Context is derived from props every render — never duplicated in
  // interaction state.
  // The shell only mounts in module phase (session/preview routes render
  // directions/review/break/complete separately), so phase is 'module'.
  // props.blocked folds pause/submission/lease into the gate (inert +
  // BlockingOverlay already cover input; the gate converges guards too).
  // Tool flags mirror the runner/policy props: notesAvailable IS policy.notes
  // (annotations), calculator/reference mirror the module tool policy.
  // Section identity is explicit: R&W-only aids derive from sectionKey, never
  // from annotation availability.
  const readingWriting = props.sectionKey === 'reading-writing';
  const notesAvailable = props.notesAvailable ?? true;
  // One identity for "which question this is": the interaction machine, the
  // annotation surface, and the Notes column keyed by it all read the same
  // string, so a draft can never be committed against the wrong question.
  const questionKey = `${props.moduleIdentity ?? ''}::${props.questionIndex}`;
  const interactionCtx = useMemo<SatInteractionContext>(() => ({
    phase: 'module',
    paused: props.blocked,
    terminated: false,
    isSubmitting: false,
    persistenceBlocked: false,
    toolPolicy: {
      ...emptySatExamToolPolicy(),
      highlight: notesAvailable,
      underline: notesAvailable,
      notes: notesAvailable,
      lineReader: readingWriting,
      passageExpand: readingWriting,
      imageZoom: true,
      contentZoom: true,
      contrast: true,
      displaySettings: true,
      calculator: props.calculatorAvailable,
      referenceSheet: props.referenceAvailable,
      markForReview: true,
      optionEliminator: true,
    },
    sectionKey: props.sectionKey,
    moduleKey: props.moduleIdentity ?? '',
    questionId: questionKey,
  }), [questionKey, props.blocked, props.calculatorAvailable, props.moduleIdentity, props.referenceAvailable, notesAvailable, props.sectionKey, readingWriting]);
  const interaction = useSatInteractionController(interactionCtx);
  const coarsePointer = useSatMediaQuery('(pointer: coarse)');
  const examScope = useStudentExamInteractionScope();
  const selectionEnvironment = useMemo(
    () => ({
      coarsePointer,
      nativeSelectionUi: coarsePointer && !examScope.ownedTouchSelection,
    }),
    [coarsePointer, examScope.ownedTouchSelection],
  );
  /*
   * The reading layout's own answer, read — never re-derived from a viewport.
   *
   * A layout whose panes had to stack already gave the student readable text by
   * reflowing; shrinking the whole exam on top of that would undo the choice
   * they just made. An unmeasured workspace is not an excuse to shrink either —
   * it simply is not time to decide yet.
   */
  const readingLayout = useSatReadingLayout();
  const reflowOwnsLayout = readingLayout.decision.presentation === 'stacked';
  const automaticFitSuppressed = !readingLayout.measured || reflowOwnsLayout;
  const contentRef = useRef<HTMLDivElement>(null);
  /*
   * Auto-fit (once per attempt, before paint).
   *
   * The fit measures the panes this shell renders, so it lives here and reports
   * its decision through the same preference the Display control writes.
   */
  const fit = useSatExamFitZoom({
    enabled: props.autoFitScreenZoom === true,
    // Both halves of "this attempt has already answered the zoom question": the
    // decision it made (which is what covers an attempt whose first module
    // needed no shrink, and therefore stored nothing), and a zoom it holds —
    // the student's own, or an earlier fit's.
    zoomDecided: props.screenZoomDecided === true,
    storedZoom: props.readingPreferences.examZoom ?? null,
    automaticFitSuppressed,
    blocked: props.blocked,
    contentRef,
    onDecide: (zoom) => {
      if (zoom !== null) {
        props.onReadingPreferencesChange({ ...props.readingPreferences, examZoom: zoom });
      }
      props.onScreenZoomDecided?.();
    },
  });
  /**
   * "Skip the fit" is itself a decision.
   *
   * If the layout already owns the widths (stacked panes, nothing to shrink for),
   * the automatic pass answers "no automatic zoom needed" and reports it —
   * without touching `examZoom`. Leaving the attempt undecided would mean a later
   * measurement (a rotation, a width change, a text size the student lowers back
   * down) could start an automatic fit nobody asked for at that moment. The
   * student's own "Fit to screen" is a separate, deliberate action and still
   * runs whenever they press it.
   */
  const onScreenZoomDecided = props.onScreenZoomDecided;
  useEffect(() => {
    if (props.autoFitScreenZoom !== true || props.screenZoomDecided === true) return;
    if (!readingLayout.measured || !reflowOwnsLayout) return;
    onScreenZoomDecided?.();
  }, [props.autoFitScreenZoom, props.screenZoomDecided, onScreenZoomDecided, readingLayout.measured, reflowOwnsLayout]);
  // Which zoom is showing, and why: one rule, in the domain (resolveSatExamZoom).
  const screenZoom = resolveSatExamZoom({
    probing: fit.zoom,
    stored: props.readingPreferences.examZoom ?? null,
  });
  const moreAvailable = props.moreAvailable === true;
  const activeOverlay: "directions" | "navigator" | "notes" | "reading" | "more" | null =
    interaction.state.surface.kind === 'reading-settings' ? 'reading'
    : interaction.state.surface.kind === 'question-notes' ? 'notes'
    : interaction.state.surface.kind === 'navigator' ? 'navigator'
    : interaction.state.surface.kind === 'more-menu' ? (moreAvailable ? 'more' : null)
    : interaction.state.surface.kind === 'directions' ? 'directions'
    // Both note editors live in the inline Notes column, which is part of the
    // layout rather than a top-bar popover, so nothing aliases here for them.
    : null;
  const closeSurface = interaction.closeSurface;
  useLayoutEffect(() => {
    if (nativePinchZoomed && activeOverlay === "navigator") closeSurface();
  }, [nativePinchZoomed, activeOverlay, closeSurface]);
  const routeModalOpen = props.helpOpen === true || props.shortcutsOpen === true;
  const floatingToolOpen = props.calculatorOpen || props.referenceOpen;

  /* ------------------------------------------------------------------ *
   * Highlights & Notes (armed mode)
   *
   * One owner for the whole annotation surface: the armed mode, the marks, the
   * chrome, undo, and the teaching cues all live in useSatAnnotationSurface.
   * The shell renders what it returns and reports gestures; nothing here writes
   * an annotation twice, and nothing here decides whether selection may produce
   * controls — that answer comes from the interaction machine.
   * ------------------------------------------------------------------ */
  // Declared before the annotation surface: the notes column's focus contract
  // needs the id of the control that opens it. It belongs to the Notes
  // DISCLOSURE — the one control that opens the column — never to the mode
  // toggle beside it, which opens nothing.
  const notesButtonId = useId();
  const navigatorButtonId = useId();
  const navigatorPanelId = useId();
  const surface = useSatAnnotationSurface({
    annotations: props.annotations,
    onAnnotationsChange: props.onAnnotationsChange,
    onFlushAnnotations: props.onFlushAnnotations,
    blocked: props.blocked,
    annotationsAvailable: notesAvailable,
    educationKey: props.educationKey,
    answered: props.answered === true,
    // The surface owns what these two imply (retiring the teaching line, and
    // undoing a removal); the runner still owns persistence.
    questionNote: props.questionNote,
    onSaveQuestionNote: props.onSaveNote,
    interaction,
    questionKey,
    notesTriggerId: notesButtonId,
  });
  const {
    annotationModeEnabled,
    toggleAnnotationMode,
    selectionToolsAnchor,
    annotationView,
    selectionActions,
    currentColor,
    currentUnderlineStyle,
    editingMark,
    closeMarkEditor,
    recolourMark,
    underlineMark,
    openNoteOnMark,
    removeMark,
    updateNote,
    undoEntry,
    undoLastRemoval,
    hintVisible,
    announcement,
    questionNotes,
  } = surface;
  const annotationsWritable = surface.writable;
  // Whether the selection tools were on screen at the last commit. A mark's edit
  // controls that mount right after them are the same bar changing state (a
  // highlight just landed), so they take over in place instead of growing in.
  const selectionToolsShownRef = useRef(false);
  useEffect(() => {
    selectionToolsShownRef.current = !editingMark && selectionToolsAnchor !== null;
  });
  const questionHasAnnotations = props.questionNote.trim().length > 0 || surface.hasAnnotations;
  /**
   * The Notes column's open state, read from the one Notes UI value.
   *
   * Deliberately NOT `activeOverlay === 'notes'`: a note's own editor is a
   * surface too, and the column is equally open while one is showing. Reading
   * the notes state keeps the disclosure's expanded state honest in both cases.
   */
  const notesColumnOpen = satNotesColumnOpen(surface.notesState);
  /**
   * Restore the column a recovered sitting left open.
   *
   * A LAYOUT effect, not a passive one: the restored pane has to be on screen in
   * the first painted frame — the same standard the automatic zoom fit holds —
   * or the student watches the exam reflow one frame after it appears. The open
   * request goes through the normal intent, so the guards still decide: a
   * section whose policy has no notes, or a blocked exam, refuses the stored
   * flag exactly as it refuses a press.
   *
   * Once per module attempt. Turning to another question closes the column (the
   * app's chrome rule) and must not reopen it; a new module attempt mounts its
   * own shell and finds its own record.
   */
  const restoredNotesForRef = useRef<string | null>(null);
  /** True while the restore we asked for has not shown up on screen yet. */
  const notesRestorePendingRef = useRef(false);
  const notesRestoreKey = props.moduleIdentity ?? '';
  const restoreNotesColumn = props.initialNotesColumnOpen === true;
  const onNotesColumnOpenChange = props.onNotesColumnOpenChange;
  const openNotes = surface.openNotes;
  useLayoutEffect(() => {
    if (!restoreNotesColumn) return;
    if (restoredNotesForRef.current === notesRestoreKey) return;
    restoredNotesForRef.current = notesRestoreKey;
    notesRestorePendingRef.current = true;
    openNotes();
  }, [notesRestoreKey, openNotes, restoreNotesColumn]);
  /**
   * Report the student's own open/close — never the mount value, and never our
   * own restore landing in the commit after mount.
   *
   * What is deliberately NOT reported: a refused restore. Its observed value is
   * "closed" only because the exam is blocked or has no notes right now; writing
   * that back would erase the pane the student left for a reason that has
   * nothing to do with them, and the next load would not bring it back.
   */
  const notesSeenRef = useRef<boolean | null>(null);
  useEffect(() => {
    const previous = notesSeenRef.current;
    notesSeenRef.current = notesColumnOpen;
    // The restore can land before or after this effect's first run, so it is
    // consumed by VALUE (the value we asked for), not by run order.
    const restoring = notesRestorePendingRef.current && notesColumnOpen;
    if (restoring) notesRestorePendingRef.current = false;
    if (previous === null || restoring || previous === notesColumnOpen) return;
    onNotesColumnOpenChange?.(notesColumnOpen);
  }, [notesColumnOpen, onNotesColumnOpenChange]);
  const notesCount = satNotesCount(questionNotes, props.questionNote);
  /**
   * The disclosure's one job: show or hide the column.
   *
   * A genuine open/close pair rather than a toggle intent, because closing is
   * the only path that has to hand focus back to the text the note was about —
   * `closeNotes` owns that, and every way out of the column shares it.
   */
  const toggleNotesColumn = () => (notesColumnOpen ? surface.closeNotes() : surface.openNotes());

  useEffect(() => {
    const escape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      // Route modals (Help/Shortcuts) and floating tools (Calculator /
      // Reference) own Escape themselves; the shell must not double-handle
      // (e.g. disabling Line Reader under an open Help or a tool).
      if (routeModalOpen || floatingToolOpen) return;
      // Annotation chrome answers before exam surfaces: a mark's edit controls
      // are the innermost thing the student opened.
      if (closeMarkEditor()) return;
      // The Notes column is inline now, so nothing else can hand focus back to
      // the control that opened it; Escape goes through the same close path as
      // the column's own close button.
      if (surface.notesState.kind === 'notes') {
        surface.closeNotes();
        return;
      }
      interaction.handleEscape({
        lineReaderEnabled: props.readingPreferences.lineReaderEnabled ?? false,
        onDisableLineReader: () => {
          props.onReadingPreferencesChange({ ...props.readingPreferences, lineReaderEnabled: false });
          document.querySelector<HTMLElement>(SAT_LINE_READER_TRIGGER)?.focus();
        },
      });
    };
    document.addEventListener('keydown', escape);
    return () => document.removeEventListener('keydown', escape);
  });

  const [timerVisible, setTimerVisible] = useState(true);
  const [timerRevealAnnounced, setTimerRevealAnnounced] = useState(false);
  // Bluebook parity: a hidden timer automatically reveals once when the
  // module crosses the 5-minute threshold. One-shot per module timing
  // context: the student may hide it again afterwards without it reopening
  // every second, and a fresh module (remaining time jumping back above
  // five minutes) re-arms the reveal. The reveal always announces itself
  // through the timer live region (Phase 2) — never a silent override.
  const previousRemainingRef = useRef<number | null>(null);
  const timerRevealFiredRef = useRef(false);
  useEffect(() => {
    const remaining = props.remainingSeconds;
    const previous = previousRemainingRef.current;
    if (shouldAutoRevealTimer({ previousSeconds: previous, remainingSeconds: remaining, alreadyRevealed: timerRevealFiredRef.current })) {
      timerRevealFiredRef.current = true;
      setTimerVisible(true);
      setTimerRevealAnnounced(true);
    } else if (remaining != null && remaining > SAT_TIMER_AUTO_REVEAL_SECONDS) {
      timerRevealFiredRef.current = false;
      setTimerRevealAnnounced(false);
    }
    previousRemainingRef.current = remaining ?? null;
  }, [props.remainingSeconds]);

  // Bluebook keyboard shortcuts (Phase 3): one binding converges clicks and
  // keys on the same actions. Listener lives only while the module surface
  // is mounted; blocked/paused shells ignore keys via `enabled`.
  const shortcutBinding = useMemo<SatToolActionBinding>(() => ({
    calculator: () => props.onToggleCalculator(),
    reference: () => props.onToggleReference(),
    lineReader: () => { if (readingWriting) props.onReadingPreferencesChange({ ...props.readingPreferences, lineReaderEnabled: !(props.readingPreferences.lineReaderEnabled ?? false) }); },
    // The shortcut is the same single meaning as the control: arm or disarm
    // annotation. It does not open notes, it does not create anything, and it
    // is not a "focus the toolbar" gesture — those would give the key a second
    // meaning that the button does not have.
    highlights: () => toggleAnnotationMode(),
    eliminatorMode: () => props.onToggleEliminationMode?.(),
    markForReview: () => props.onToggleMarkForReview?.(),
    questionMenu: () => toggleOverlay("navigator"),
    directions: () => toggleOverlay("directions"),
    // Opening the Notes column is its own action, from its own control.
    notes: () => toggleNotesColumn(),
    timerVisibility: () => setTimerVisible((visible) => !visible),
    help: () => { if (moreAvailable) props.onOpenHelp?.(); },
    shortcuts: () => { if (moreAvailable) props.onOpenShortcuts?.(); },
    breakConfirm: () => { if (moreAvailable) props.onOpenBreakConfirm?.(); },
    nextQuestion: () => props.onNextQuestion?.() ?? props.onNext(),
    previousQuestion: () => props.onPreviousQuestion?.() ?? props.onPrevious(),
    zoomIn: () => props.onZoomIn?.(),
    zoomOut: () => props.onZoomOut?.(),
    zoomReset: () => props.onZoomReset?.(),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- toggleOverlay/closeSurface are stable-by-contract per render; prefs snapshot is intentional.
  }), [props.onToggleCalculator, props.onToggleReference, props.readingPreferences, props.onOpenHelp, props.onOpenShortcuts, props.onOpenBreakConfirm, props.onNext, props.onPrevious, props.onNextQuestion, props.onPreviousQuestion, props.onToggleEliminationMode, props.onToggleMarkForReview, props.onZoomIn, props.onZoomOut, props.onZoomReset, interaction, moreAvailable, readingWriting]);
  useSatShortcuts(!props.blocked, shortcutBinding, { disableLineReaderShortcut: !readingWriting });

  // One tool truth (Phase 9): the runner's activeTools flags (calculatorOpen /
  // referenceOpen props) are the ONLY mount/open state for floating tools.
  // The interaction machine's dead `tools.*` region is intentionally unwired
  // here — shell tool buttons delegate straight to the runner commands so
  // the two truths can never diverge (no suspend/restore, no second copy).
  // Opening a tool must not destroy an exclusive surface either: floating
  // tools are independent layers (z-70, non-modal on desktop) and coexist,
  // so unlike the old window manager there is nothing to suspend or
  // restore — Directions / Display / Notes / Navigator stay open
  // underneath with an announcement.
  const toggleOverlay = (overlay: Exclude<typeof activeOverlay, null>) => {
    if (overlay === 'directions') interaction.toggleSurface('directions');
    else if (overlay === 'navigator') interaction.toggleSurface('navigator');
    else if (overlay === 'reading') interaction.toggleSurface('reading-settings');
    else if (overlay === 'more') { if (moreAvailable) interaction.toggleSurface('more-menu'); }
    else interaction.toggleSurface('question-notes');
  };
  const closeOverlay = () => interaction.closeSurface();
  // Calculator / Reference are independent floating tools, NOT exclusive
  // surfaces: opening one must not destroy an open Directions / Display /
  // Notes / Navigator surface — or the other tool. The runner owns
  // tool-open truth; the shell only delegates.
  const toggleCalculator = () => {
    props.onToggleCalculator();
  };
  const toggleReference = () => {
    props.onToggleReference();
  };
  const shellStyle: CSSProperties | undefined =
    props.examHeight !== null && Number.isFinite(props.examHeight)
      ? ({ ["--student-exam-height" as string]: `${props.examHeight}px` } as CSSProperties)
      : undefined;
  /* ------------------------------------------------------------------ *
   * The Notes column
   *
   * Notes are a structural pane beside the passage, never an overlay: the
   * student does not leave the exam to write something down, and the note stays
   * next to the text it is about. SatNotesSurfaceHost owns the chrome and
   * SatNotesSurfaceContext hands it to the layout that has room for it, so the
   * shell only wires props — it no longer derives whether the column is open.
   * ------------------------------------------------------------------ */

  // Persistence truth stays observable without being drawn: the exam shows
  // nothing while saving is healthy, so `data-sat-save-state` below is the one
  // machine-readable answer (durability diagnostics and the e2e legs wait on it).
  return (
    <SatContrastContext.Provider value={props.readingPreferences.contrastMode ?? 'default'}>
    <SatExamZoomPlane
      portalOverlays
      scale={screenZoom}
      height={props.examHeight}
      contrastMode={props.readingPreferences.contrastMode ?? 'default'}
      viewportClassName="relative h-[var(--student-exam-height,100dvh)] min-h-0 w-full max-h-[var(--student-exam-height,100dvh)] overflow-clip"
      viewportStyle={shellStyle}
      planeClassName="sat-exam-zoom-plane"
    >
    <div
      className="sat-ui sat-exam-shell grid h-full min-h-0 min-w-0 grid-rows-[auto_auto_minmax(0,1fr)_auto_auto] overflow-clip bg-[var(--sat-shell-bg)] text-[var(--sat-text)]"
      data-testid="sat-exam-shell"
      data-sat-contrast={props.readingPreferences.contrastMode ?? 'default'}
      data-sat-keyboard-open={props.keyboardOpen ? "true" : "false"}
      data-sat-save-state={props.saveState}
      style={{ height: '100%', maxHeight: '100%' }}
    >
    {/* Blocking inert covers the whole exam grid (Phase 0.6, corrected Phase 1
        review): while a proctor pause is active NOTHING exam-interactive —
        top bar, More menu, footer, navigator, notes — may be reachable.
        Help/Shortcuts stay available through the route-level BlockingOverlay
        (outside inert), which is the only read-only surface during pause.
        Save retry / Take over live in SatSaveStatus below, also outside inert
        (WCAG 2.1.1 / 4.1.3); it renders nothing while saving is healthy. */}
    <div
      data-testid="sat-exam-blocked-region"
      inert={props.blocked}
      className="contents min-w-0"
    >
      <div className="row-start-1 min-w-0">
      <SatExamTopBar
        sectionLabel={props.sectionLabel}
        directions={props.directions}
        directionsOpen={activeOverlay === "directions"}
        remainingLabel={props.remainingLabel}
        remainingSeconds={props.remainingSeconds}
        timerVisible={timerVisible}
        timerRevealAnnouncement={timerRevealAnnounced ? "Timer shown — under 5 minutes left. You can hide it again." : null}
        onAutoRevealTimer={() => {
          if (timerRevealFiredRef.current) return;
          timerRevealFiredRef.current = true;
          setTimerVisible(true);
          setTimerRevealAnnounced(true);
        }}
        calculatorAvailable={props.calculatorAvailable}
        calculatorOpen={props.calculatorOpen}
        referenceAvailable={props.referenceAvailable}
        referenceOpen={props.referenceOpen}
        notesAvailable={notesAvailable}
        annotationModeEnabled={annotationModeEnabled}
        onToggleAnnotationMode={toggleAnnotationMode}
        notesOpen={notesColumnOpen}
        notesCount={notesCount}
        notesButtonId={notesButtonId}
        hasAnnotations={questionHasAnnotations}
        readingOpen={activeOverlay === "reading"}
        readingPreferences={props.readingPreferences}
        blocked={props.blocked}
        onToggleDirections={() => toggleOverlay("directions")}
        onCloseDirections={closeOverlay}
        onToggleTimer={() => setTimerVisible((visible) => !visible)}
        onToggleCalculator={toggleCalculator}
        onToggleReference={toggleReference}
        onToggleNotes={toggleNotesColumn}
        moreAvailable={moreAvailable}
        moreOpen={moreAvailable && activeOverlay === "more"}
        onToggleMore={moreAvailable ? () => toggleOverlay("more") : undefined}
        lineReaderAvailable={readingWriting}
        lineReaderOn={props.readingPreferences.lineReaderEnabled ?? false}
        onToggleLineReader={() => props.onReadingPreferencesChange({ ...props.readingPreferences, lineReaderEnabled: !(props.readingPreferences.lineReaderEnabled ?? false) })}
        onToggleReading={() => toggleOverlay("reading")}
        onCloseReading={closeOverlay}
        onReadingPreferencesChange={props.onReadingPreferencesChange}
        onFitToScreen={fit.fitNow}
        displayPresentation={readingLayout.decision.displayPresentation}
      />
      </div>
      {/* Bluebook More utility center (Phase 1): fixed-position dropdown
          pinned under the top-right More trigger (fixed right/top offsets
          mirror the trigger cell, so the panel can never drop to the shell
          bottom regardless of grid placement). Selecting Help/Shortcuts/Break
          delegates to route-level modal owners via optional props (no-op when
          unbound, e.g. preview). Toggling Line Reader here is the same action
          as the shortcut. */}
      {moreAvailable ? (
      <SatMoreMenu
        open={activeOverlay === "more"}
        blocked={props.blocked}
        lineReaderOn={props.readingPreferences.lineReaderEnabled ?? false}
        lineReaderAvailable={readingWriting}
        breakAvailable={props.breakAvailable ?? props.onOpenBreakConfirm !== undefined}
        onSelectHelp={() => { closeOverlay(); props.onOpenHelp?.(); }}
        onSelectShortcuts={() => { closeOverlay(); props.onOpenShortcuts?.(); }}
        onToggleLineReader={() => props.onReadingPreferencesChange({ ...props.readingPreferences, lineReaderEnabled: !(props.readingPreferences.lineReaderEnabled ?? false) })}
        onSelectBreak={() => { closeOverlay(); props.onOpenBreakConfirm?.(); }}
        onClose={closeOverlay}
      />
      ) : null}

      {/* Bluebook document: the exam body stays white inside pale-blue chrome.
          Annotation geometry starts in viewport space and converts back into
          this shared plane for rendering. */}
      <main
        ref={referenceBodyRef}
        className="relative isolate row-start-3 grid min-h-0 min-w-0 overflow-hidden bg-[var(--sat-body-bg)]"
        style={{ gridTemplateColumns: referenceVisible && !referenceOverlaysQuestion ? `minmax(0, 1fr) clamp(${320 / screenZoom}px, 36%, ${420 / screenZoom}px)` : 'minmax(0, 1fr)' }}
        id="sat-question-content"
        data-sat-question-presentation="instant"
        data-sat-annotation-bounds="true"
      >
        {/* Overlaid by the reference sheet: isolate so z-indexed children
            (e.g. the split handle's z-10) cannot paint above the overlay. */}
        <div className={`relative h-full min-h-0 min-w-0 overflow-hidden${referenceOverlaysQuestion ? ' isolate' : ''}`} data-sat-question-seat
          inert={referenceOverlaysQuestion} aria-hidden={referenceOverlaysQuestion || undefined}>
        <SatAnnotationViewContext.Provider value={annotationView}>
          {/* The Notes column rides inside the zoom wrapper on purpose: it is
              exam content now, so screen zoom must treat it like the passage
              beside it (a fixed overlay could never do that). */}
          <SatNotesSurfaceHost
            state={surface.notesState}
            // Keyed by question: switching questions commits the draft through
            // that question's own writer before the column starts clean, so a
            // note can never be typed onto the next question.
            questionKey={questionKey}
            annotations={questionNotes}
            questionNote={props.questionNote}
            // The empty state can only say "your highlights are in the passage"
            // when marks exist: the notes list the column sees cannot answer that,
            // and a migrated freeform note is not a mark on the passage.
            hasHighlights={(props.annotations?.annotations.length ?? 0) > 0}
            // Without the surface there is no pane to hide, so there is no
            // handle left behind either: the layout is handed nothing to place.
            notesAvailable={notesAvailable}
            disabled={props.blocked || !annotationsWritable}
            hintVisible={hintVisible}
            onSelectNote={(annotationId) => {
              const target = questionNotes.find((annotation) => annotation.id === annotationId);
              if (target) openNoteOnMark(target);
            }}
            onChangeNote={updateNote}
            onSaveQuestionNote={props.onSaveNote}
            // One removal path for both card kinds: a note's words come out,
            // its ink stays, and the removal stays undoable for a few seconds.
            onRemoveNote={(annotationId) => {
              if (annotationId === SAT_QUESTION_NOTE_EDITOR) {
                surface.removeQuestionNoteText();
                return;
              }
              const target = questionNotes.find((annotation) => annotation.id === annotationId);
              if (target) surface.removeNoteText(target);
            }}
            onAddQuestionNote={surface.openQuestionNote}
            // Pressing outside the pane leaves the note they were writing and
            // keeps the notes themselves: the pane is a place in the exam, not a
            // mode to escape from, and a student who is done writing must be able
            // to highlight the passage again with the notes still in front of them.
            onSettleNoteEditor={surface.settleNoteEditor}
            // The handle the hidden column leaves behind opens it again, in its
            // own place, so hiding a pane never strands a student in the toolbar.
            onOpenNotes={surface.openNotes}
            onFlush={props.onFlushAnnotations}
            onClose={surface.closeNotes}
          >
            {/* The shared zoom plane owns scale and logical viewport dimensions.
                Question content only reports the fit probe root. */}
            <div
              ref={contentRef}
              data-sat-fit-root="true"
              className="h-full min-w-0"
              data-sat-fit-probing={fit.probing ? "true" : "false"}
              style={{ width: '100%', height: '100%' }}>
              {props.children}
            </div>
          </SatNotesSurfaceHost>
        </SatAnnotationViewContext.Provider>
        {/* Contextual annotation tools. Exactly one is mounted at a time:
            a mark's edit controls when a mark is being changed, otherwise the
            selection toolbar while a selection is live.

            Both are the same surface, and there is only one way for it to
            look: a floating toolbar against the selection, with a caret
            pointing at the line it belongs to. There is no docked sheet to fall
            back to — when the room is not there the surface is pinned inside
            what the student can see, drops its caret rather than pointing at a
            line it is no longer beside, and scrolls its own rows. A coarse
            coarse pointer widens touch comfort. Browser-owned selection UI
            reserves a lane only when the interaction scope leaves selection to
            the platform. */}
        {/* offcut: no exit motion; dismissal unmounts at once. A fade-out needs
            AnimatePresence plus an inert, click-through exiting bar so it can
            never catch the next selection. */}
        {editingMark ? (
          <SatAnnotationEditControls
            annotation={editingMark}
            environment={selectionEnvironment}
            disabled={props.blocked || !annotationsWritable}
            onColor={(color) => recolourMark(editingMark, color)}
            onUnderline={(choice) => underlineMark(editingMark, choice)}
            // One editor for one note: pressing Add note hands the mark to the
            // Notes pane and these controls step aside.
            onNote={() => openNoteOnMark(editingMark)}
            onRemove={() => removeMark(editingMark)}
            onClose={surface.closeMarkEditor}
            entrance={!selectionToolsShownRef.current}
          />
        ) : selectionToolsAnchor ? (
          <SatSelectionActionsPanel
            anchor={selectionToolsAnchor}
            currentColor={currentColor}
            currentUnderlineStyle={currentUnderlineStyle}
            actions={selectionActions}
            disabled={props.blocked || !annotationsWritable}
            environment={selectionEnvironment}
            onClose={surface.closeSelectionTools}
          />
        ) : null}
        {/* Removal is forgiving instead of confirmed: one undo, then it is
            final. Sits in the exam body (never over the footer navigation). */}
        {undoEntry ? (
          <div
            data-sat-undo-toast="true"
            data-testid="sat-undo-toast"
            role="status"
            className="sat-ui absolute bottom-3 left-1/2 z-[80] flex -translate-x-1/2 items-center gap-3 rounded-[8px] border border-[var(--sat-divider)] bg-[var(--sat-surface)] px-3 py-2 shadow-[var(--sat-shadow-floating)]"
          >
            <span className="sat-type-control-secondary font-medium text-[var(--sat-text)]">
              {undoEntry.kind === 'mark'
                ? undoEntry.annotation.kind === 'highlight'
                  ? SAT_COPY.annotations.removedHighlight
                  : SAT_COPY.annotations.removedUnderline
                : SAT_COPY.notes.removed}
            </span>
            <button
              type="button"
              onClick={undoLastRemoval}
              className="sat-touch-target sat-pressable rounded-[6px] px-2 sat-type-control-secondary font-semibold text-[var(--sat-accent-strong)] hover:bg-[var(--sat-surface-hover)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--sat-focus)]"
            >
              {SAT_COPY.annotations.undo}
            </button>
          </div>
        ) : null}
        {/* Polite annotation announcements: assistive tech hears the same
            cause and effect the ink shows. Visually hidden, one per action. */}
        <span className="sr-only" role="status" aria-live="polite" data-testid="sat-annotation-announcement">
          {announcement}
        </span>
        {readingWriting && props.readingPreferences.lineReaderEnabled && !props.blocked ? (
          <SatLineReader
            frame={{
              position: props.readingPreferences.lineReaderPosition,
              x: props.readingPreferences.lineReaderX,
              lines: props.readingPreferences.lineReaderLines,
              expanded: props.readingPreferences.lineReaderExpanded,
            }}
            onFrameChange={(frame) => props.onReadingPreferencesChange({
              ...props.readingPreferences,
              lineReaderPosition: frame.position,
              lineReaderX: frame.x,
              lineReaderLines: frame.lines,
              lineReaderExpanded: frame.expanded,
            })}
            onDisable={() => props.onReadingPreferencesChange({ ...props.readingPreferences, lineReaderEnabled: false })} />
        ) : null}
        </div>
        <div data-sat-reference-seat hidden={!referenceVisible}
          className={referenceOverlaysQuestion ? 'absolute inset-0 min-h-0 min-w-0' : 'min-h-0 min-w-0'}>
          {props.referenceTool?.({ expanded: referenceExpanded, onToggleExpanded: () => setReferenceExpanded(value => !value) })}
        </div>
      </main>

      {!nativePinchZoomed ? (
        <>
          <div className="row-start-5 min-w-0">
            <SatExamFooter
              candidateName={props.candidateName}
              questionIndex={props.questionIndex}
              questionCount={props.questionCount}
              navigatorOpen={activeOverlay === "navigator"}
              navigatorButtonId={navigatorButtonId}
              navigatorPanelId={navigatorPanelId}
              blocked={props.blocked}
              onPrevious={props.onPrevious}
              onNext={props.onNext}
              onOpenNavigator={() => toggleOverlay("navigator")}
              onReviewModule={props.onReviewModule}
            />
          </div>
          <SatQuestionNavigator
            id={navigatorPanelId}
            open={activeOverlay === "navigator"}
            sectionLabel={props.sectionLabel}
            items={props.navigationItems}
            returnFocusId={navigatorButtonId}
            onSelectQuestion={props.onSelectQuestion}
            onReviewModule={props.onReviewModule}
            onClose={closeOverlay}
          />
        </>
      ) : null}
      {/* The Notes column is not mounted here: it is rendered by the question
          workspace from SatNotesSurfaceContext, so it occupies layout space
          between the passage and the question instead of floating over them. */}
      {/* Bluebook Help + Shortcuts (Phases 2-3): route-owned open state;
          the shell only presents. Timer continues and answers stay untouched
          by design — these modals never touch exam state. */}
      {props.helpOpen !== undefined && props.onCloseHelp ? (
        <SatHelpModal
          open={props.helpOpen}
          onClose={props.onCloseHelp}
          returnFocusSelector={moreAvailable ? '[data-sat-focus="topbar-more"]' : undefined}
        />
      ) : null}
      {props.shortcutsOpen !== undefined && props.onCloseShortcuts ? (
        <SatShortcutsModal
          open={props.shortcutsOpen}
          onClose={props.onCloseShortcuts}
          returnFocusSelector={moreAvailable ? '[data-sat-focus="topbar-more"]' : undefined}
        />
      ) : null}
      {/* Bluebook Unscheduled Break (Phase 8): confirm first (dangerous
          action), then a running-timer veil. Timer keeps running, answers
          intact, timeout reconciliation continues underneath. No backend pause call. */}
      {props.breakConfirmOpen !== undefined && props.onCloseBreakConfirm && props.onTakeBreak ? (
        <SatUnscheduledBreakDialog
          open={props.breakConfirmOpen}
          onCancel={props.onCloseBreakConfirm}
          onTakeBreak={props.onTakeBreak}
          returnFocusSelector={moreAvailable ? '[data-sat-focus="topbar-more"]' : undefined}
        />
      ) : null}
    </div>
      <div className="row-start-2 min-w-0" data-testid="sat-exam-notices">
        {props.notices}
      </div>
      <div className="row-start-4 min-w-0 px-3 sm:px-5">
        <SatSaveStatus
          state={props.saveState}
          saveFailure={props.saveFailure}
          onRetrySave={props.onRetrySave}
          onTakeOver={props.onTakeOver}
          isTakingOver={props.isTakingOver}
        />
      </div>
    </div>
      {props.floatingToolChildren}
      <SatExamViewportOverlay>
        {props.breakVeilOpen !== undefined && props.onReturnFromBreak ? (
          <SatUnscheduledBreakVeil
            open={props.breakVeilOpen}
            remainingLabel={props.remainingLabel}
            remainingSeconds={props.remainingSeconds}
            onReturn={props.onReturnFromBreak}
          />
        ) : null}
      </SatExamViewportOverlay>
    </SatExamZoomPlane>
    </SatContrastContext.Provider>
  );
}
