import { useSatNavigate } from "../../../products/sat/ui/useSatNavigate";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  AssessmentAuthoringShell,
  AssessmentValidationIssue,
  BatchQuestionDraft,
  QuestionRevision,
  SatPublishScope,
} from "../contracts/assessment";
import type { AssessmentAccessLink } from "../contracts/accessLinks";
import { assessmentAuthoringApi } from "../api/assessmentAuthoringApi";
import {
  useAssessmentValidation,
  useBatchCreateAssessmentQuestions,
  useBulkAssessmentQuestions,
  useClassroomPlan,
  useCreateAssessmentQuestion,
  useDuplicateAssessmentQuestion,
  useEnsureDraftShell,
  useExamQuestion,
  useLoadSatSampleExam,
  useReorderAssessmentQuestions,
} from "../api/assessmentQueries";
import { assessmentKeys, authoringEffects } from "../api/authoringQueryEffects";
import { saveScoreReportExample } from "../api/scoreReportExampleApi";
import { wordVaultApi, type WordVaultStatus, type WordVaultVersion } from "../api/wordVaultApi";
import {
  toDraftOpenErrorInfo,
  useAuthoringShellLifecycle,
} from "../application/authoringShellLifecycle";
import { AuthoringLifecycleSurface } from "./AuthoringLifecycleSurface";
import { useDraftOpenOnEntry } from "./useDraftOpenOnEntry";
import { SatAuthoringLoadingSurface } from "./SatAuthoringStateSurfaces";
import { combineSaveStatus } from "./spine/coeditSaveTruth";
import {
  authorForActor,
  occupantsOf,
  useAuthoringRealtime,
  useQuestionDivergence,
  type AuthoringPresence,
  type DivergenceEvent,
} from "../realtime";
import { RemoteUpdateNotice } from "./collaboration/RemoteUpdateNotice";
import { ConflictResolver } from "./collaboration/ConflictResolver";
import { CollaboratorStack } from "./collaboration/CollaboratorStack";
import { CollaborationLiveRegion } from "./collaboration/CollaborationLiveRegion";
import { CoeditRecoverySurface } from "./collaboration/CoeditRecoverySurface";
import { DeviceDraftRecoverySurface } from "./collaboration/DeviceDraftRecoverySurface";
import { QuestionPresenceBadge } from "./collaboration/QuestionPresenceBadge";
import { PRESENCE_COPY } from "./collaboration/collaborationCopy";
import { validateSatQuestion } from "../providers/sat/satProvider";
import { QuestionImportSheet } from "../import/QuestionImportSheet";
import { SatWorkbookImportSheet } from "../import/SatWorkbookImportSheet";
import { WordVaultImportSheet } from "../import/WordVaultImportSheet";
import { SampleExamLoadDialog } from "./SampleExamLoadDialog";
import { AuthoringFeedbackBanner, WorkbookImportUndoBanner } from "./WorkbookImportUndoBanner";
import { useOptionalAuthSession } from "../../auth/api/authSession";
import { buildStaffDraftKey } from "../../../utils/staffDraftKey";
import { wordCountLabel } from "@shared/sat/wordVault";
import { AuthoringConfirmDialog, restoreAuthoringFocus } from "./authoringPrimitives";
import { resolvePublishIssueDestination } from "./release/releaseSelectors";
import { EditorSkeleton, IssuesPane, QuestionLoadError } from "./authoringWorkspaceSurfaces";
import { useAuthoringPersistence } from "./useAuthoringPersistence";
import { useAuthoringWorkbook } from "./useAuthoringWorkbook";
import { useAuthoringQuestionCommands } from "./useAuthoringQuestionCommands";
import { useAuthoringNavigationGuard } from "./useAuthoringNavigationGuard";
import { useAuthoringDraftLifecycle } from "./useAuthoringDraftLifecycle";
import { useAuthoringKeyboard, type WorkspaceMode } from "./useAuthoringKeyboard";
import { useAuthoringSelection } from "./useAuthoringSelection";
import { useCoeditRecoveryAndPresence } from "./useCoeditRecoveryAndPresence";
import { coeditRoomShouldWarnBeforeUnload } from "./collaboration/coeditNavigationGate";
import { useWorkspaceProjectionWrites } from "./useWorkspaceProjectionWrites";
import { serverQuestionDocument, useAuthoringDraft } from "./useAuthoringDraft";
import { useAuthoringEdits } from "./useAuthoringEdits";
import { SpineLayout } from "./spine/SpineLayout";

import { SpinePreviewSheet } from "./spine/SpinePreviewSheet";
import { SpineQueueSheet } from "./spine/SpineQueueSheet";
import { QuestionQueueRail } from "./spine/QuestionQueueRail";
import { ExamOverviewPane } from "./spine/ExamOverviewPane";
import { buildExamOverview } from "./spine/overviewModel";
import { QuestionJumpPalette } from "./spine/QuestionJumpPalette";
import { ShortcutHelpDialog } from "./spine/ShortcutHelpDialog";
import { SpineQuestionView } from "./spine/SpineQuestionView";
import {
  coeditRoomCleanlyEnded,
  useSatAuthoringCollaboration,
  type SatWorkspaceCommandName,
} from "../realtime/coedit";
import { useAuthoringCoeditSession } from "./useAuthoringCoeditSession";
import { useAuthoringCollaborationBridge } from "./useAuthoringCollaborationBridge";
import { useAuthoringCollaborationPresence } from "./useAuthoringCollaborationPresence";
import {
  useAuthoringConflictRecovery,
  useAuthoringDeviceDraftRecovery,
} from "./useAuthoringConflictRecovery";
import { resolveAuthoringField } from "./spine/readinessFamilies";
import { Inspector } from "./spine/Inspector";
import { useRailWidth } from "./spine/RailResizer";
import { useAuthoringOverlays } from "./useAuthoringOverlays";
import { SaveCluster } from "./spine/SaveCluster";
import { flashAuthoringField } from "./spine/TargetFlash";
import { motion, useReducedMotion } from "motion/react";
import { spineMotion } from "@/src/shared/motion";
import { ExamWorkspaceHeader } from "./shell/ExamWorkspaceHeader";
import {
  describeExamLifecycle,
  examWorkspacePath,
  type DeliveryTarget,
  type ExamLifecycleCopy,
  type ExamWorkspaceTab,
} from "./shell/examLifecycle";
import { QuestionCardStack } from "./spine/QuestionCardStack";
import { useOutlinePreference } from "./spine/useOutlinePreference";
import { SatCreateRoomFlow } from "./publish/SatCreateRoomFlow";
import { ExamSettingsSheet } from "./settings/ExamSettingsSheet";
import { satListReturnTarget } from "@/src/products/sat/ui/useSatListReturn";

/** Exam-level facts the shared header needs; supplied by the route so this surface stays query-free. */
export interface AuthoringWorkspaceChrome {
  lifecycle: ExamLifecycleCopy;
  showResponses: boolean;
  /** This staff member may create a room; a room needs no prior publication. */
  canCreateSession?: boolean;
  /** Current release target, supplied by the authoritative release projection. */
  publishedTarget?: DeliveryTarget | null;
}

const DEFAULT_CHROME: AuthoringWorkspaceChrome = {
  lifecycle: describeExamLifecycle(null),
  showResponses: false,
  publishedTarget: null,
};

export interface AuthoringWorkspaceProps {
  examId: string;
  examTitle: string;
  chrome?: AuthoringWorkspaceChrome;
  sectionScope?: SatPublishScope;
}

export function AuthoringWorkspace({
  examId,
  examTitle,
  sectionScope = "full",
  chrome = DEFAULT_CHROME,
}: AuthoringWorkspaceProps) {
  const queryClient = useQueryClient();
  const navigate = useSatNavigate();
  const authSession = useOptionalAuthSession();
  const workspaceCollaboration = useSatAuthoringCollaboration();
  const announceWorkspaceCommand = useCallback(
    (command: SatWorkspaceCommandName, payload: Record<string, unknown>) => {
      workspaceCollaboration?.publishCommand(command, payload);
    },
    [workspaceCollaboration]
  );
  const staffActorId = authSession?.session?.user.id ?? null;
  // Verified role path: useOptionalAuthSession() from ../../auth/api/authSession
  // (re-export of src/features/auth/authSession.tsx) -> session.user.role:
  // AuthUserRole = "admin" | "builder" | "proctor" | "grader" | "student"
  // (src/services/authService.ts:12). Only admin/builder may open a draft;
  // grader/proctor/student (+ signed-out null) are preview/read-only here.
  const sessionRole = authSession?.session?.user.role ?? null;
  const canOpenDraft = sessionRole === "admin" || sessionRole === "builder";
  const shellLifecycle = useAuthoringShellLifecycle(examId);
  const ensureDraft = useEnsureDraftShell(examId);
  const createQuestion = useCreateAssessmentQuestion(examId);
  const batchCreate = useBatchCreateAssessmentQuestions(examId);
  const duplicateQuestion = useDuplicateAssessmentQuestion(examId);
  const reorderQuestions = useReorderAssessmentQuestions(examId);
  const bulkQuestions = useBulkAssessmentQuestions(examId);
  const validation = useAssessmentValidation(examId, sectionScope);
  const loadSampleExam = useLoadSatSampleExam(examId);
  // The open question's draft is one owner with one mutation surface (see
  // `useAuthoringDraft`): nothing else installs a revision or clears the
  // document, and the rule for when the server may replace local work lives
  // there beside the guards it reads.
  const {
    draft,
    setDraft,
    clearDocument,
    adoptServerDocumentIfPermitted,
    acknowledgeRecoveredDraftKey,
    draftRevisionRef,
    draftRef,
    draftProtectedRef,
    recoveredQuestionDraftKeyRef,
  } = useAuthoringDraft();
  const [workspaceMode, setWorkspaceMode] = useState<WorkspaceMode>("build");
  // Persistence state (the freeze guards, the pause flag, the refetch guard, the
  // draft mirror, and the refusal/notice channel) is owned by
  // `useAuthoringPersistence` and destructured below; the seams outside
  // persistence read it from there.
  // The presence roster is the ONLY source of collaborator names (the event
  // envelope carries a bare actor id). Kept in a ref so the realtime seams —
  // registered before presence is mounted — read it at call time without
  // re-subscribing on every roster change.
  const presenceRosterRef = useRef<readonly AuthoringPresence[]>([]);
  // Declared here rather than beside the hook that owns it, because `saveDraft`
  // (defined below) must dispatch SERVER_ACK on its own success, and the
  // realtime seams — also declared earlier than the hook — route through it.
  // The effect that keeps it current lives with the hook.
  const divergenceDispatchRef = useRef<(event: DivergenceEvent) => void>(() => undefined);
  // The Review sheet's opener, for focus restore on close. Declared here because
  // the sheet is rendered here and takes it as a prop; it is WRITTEN by the
  // conflict owner, which owns the rule that opens the sheet at all.
  const conflictOpenerRef = useRef<HTMLElement | null>(null);
  // Every overlay the workspace can open is owned by one hook, which also owns
  // the overlay-stack ordering rule and the inspector's modal/sheet behavior.
  // The workspace keeps the NAMES it already used, so this reads as composition
  // rather than as new wiring.
  const {
    overlayStack,
    previewOpen,
    setPreviewOpen,
    importOpen,
    setImportOpen,
    workbookImportOpen,
    setWorkbookImportOpen,
    wordVaultOpen,
    setWordVaultOpen,
    sampleDialogOpen,
    setSampleDialogOpen,
    jumpPaletteOpen,
    setJumpPaletteOpen,
    shortcutHelpOpen,
    setShortcutHelpOpen,
    questionListOpen,
    setQuestionListOpen,
    inspectorOpen,
    inspectorModal,
    openInspector,
    closeInspector,
    deleteTarget,
    setDeleteTarget,
  } = useAuthoringOverlays();
  const rail = useRailWidth();
  const [outlineOpen, setOutlineOpenPreference] = useOutlinePreference();
  const [createRoomOpen, setCreateRoomOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState<false | "quick">(false);
  const [pendingRoute, setPendingRoute] = useState<string | null>(null);
  const routeIntentRef = useRef(0);
  useEffect(
    () => () => {
      routeIntentRef.current += 1;
    },
    []
  );
  const [compactViewport, setCompactViewport] = useState(false);
  const [keepMetadataForNext, setKeepMetadataForNext] = useState(true);
  const [wordVaultNotice, setWordVaultNotice] = useState<string | null>(null);
  const [wordVaultStatus, setWordVaultStatus] = useState<WordVaultStatus | null>(null);
  const [activityNotice, setActivityNotice] = useState<string | null>(null);
  const [exampleBusy, setExampleBusy] = useState(false);
  const [focusField, setFocusField] = useState<string | null>(null);
  // Which FIELD an inspector shortcut belongs to is a workspace concern (the
  // deep-link path names fields, not overlays), so the rule stays here and asks
  // the overlays hook to open the inspector.
  const requestField = useCallback(
    (path: string | null) => {
      const field = resolveAuthoringField(path);
      if (["tags", "accessibility"].includes(field)) openInspector();
      setFocusField(field);
    },
    [openInspector]
  );
  const questionSheetFocusRef = useRef<HTMLElement | null>(null);
  const inspectorSheetFocusRef = useRef<HTMLElement | null>(null);
  const publishedRoomButtonRef = useRef<HTMLButtonElement | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const reduceMotion = useReducedMotion();
  // The lifecycle hook owns transport mapping (READY / NO_DRAFT /
  // EXAM_NOT_FOUND / FORBIDDEN / error). Everything below this line is either
  // a real shell or the lifecycle surface; no status code is inspected here.
  const shellState = shellLifecycle.state;
  const readyShell = shellState.kind === "ready" ? shellState.shell : undefined;
  const shell = useMemo(() => {
    if (!readyShell || sectionScope === "full") return readyShell;
    return {
      ...readyShell,
      sections: readyShell.sections.filter((section) => section.sectionKey === sectionScope),
    };
  }, [readyShell, sectionScope]);
  const classroomPlanQuery = useClassroomPlan(shell ? examId : "");
  const classroomPlan = classroomPlanQuery.data?.plan ?? null;
  const publishedTarget = chrome.publishedTarget ?? null;
  // An author who ARRIVED here by choosing this exam in the Exam Library asked
  // to edit it, so a NO_DRAFT answer opens the draft for them instead of
  // stopping at the wall. The gesture is in-memory and one-shot
  // (`authoringEntryIntent`), which is what keeps every READ — a reload, a
  // restored session, a new tab — from creating anything: only a click can arm
  // it, and only once. Every other arrival (a preview exit, a pasted URL, a
  // refresh) still gets the explicit CTA.
  const draftOnEntry = useDraftOpenOnEntry({
    examId,
    state: shellState,
    canOpenDraft,
    isOpening: ensureDraft.isPending,
    isFailed: Boolean(ensureDraft.error),
    openDraft: ensureDraft.mutate,
  });
  // Which module and question the author is on (plus the queue's filter and row
  // multi-selection) is one owner. It also owns the two rules that used to be
  // effects here: the deep-link adoption and the "selection must still exist in
  // this shell" fallback. The workspace passes the draft reset back in, because
  // the draft is not selection state.
  const {
    selectedModuleId,
    setSelectedModuleId,
    selectedExamQuestionId,
    setSelectedExamQuestionId,
    selectedSection,
    selectedModule,
    selectedModuleIndex,
    allQuestions,
    entryQuestionFor,
    selectedIds,
    setSelectedIds,
    selectionAnchorRef,
    searchQuery,
    setSearchQuery,
    filter,
    setFilter,
    clearRowSelection,
  } = useAuthoringSelection({
    shell,
    onQuestionAdopted: () => clearDocument(),
    onDeepLinkField: requestField,
  });
  const questionQuery = useExamQuestion(selectedExamQuestionId);
  const questionDraftKey = selectedExamQuestionId
    ? buildStaffDraftKey(staffActorId, "assessment-question", examId, selectedExamQuestionId)
    : null;
  const workspaceQuestionPath = selectedExamQuestionId
    ? `question/${selectedExamQuestionId}`
    : null;
  // The recovered-device-draft holder is created BEFORE persistence, because
  // persistence may not adopt a recovered draft without asking it first: the
  // question "do you want to hold this?" has to be answerable while the
  // persistence owner is being built, and the answer is what gives an explicit
  // import somewhere to live.
  const deviceRecovery = useAuthoringDeviceDraftRecovery({
    roomOwnsEditor: workspaceCollaboration !== null,
    selectedExamQuestionId,
  });

  const shellVersionId = shell?.versionId ?? null;
  const shellVersionRevision = shell?.versionRevision ?? null;

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 900px)");
    const update = () => {
      const isCompact = media.matches;
      setCompactViewport(isCompact);
      if (!isCompact) setQuestionListOpen(false);
    };
    update();
    media.addEventListener?.("change", update);
    return () => media.removeEventListener?.("change", update);
  }, [setQuestionListOpen]);

  const selectedQuestionIssues = draft ? validateSatQuestion(draft.metadata.sectionKey, draft) : [];
  // A draft may only render while the CURRENT shell owns its placement.
  //
  // A shell replacement (a newly opened draft version, a workbook import, the
  // sample exam) changes every placement id, and the selection effect adopts the
  // new shell's question one commit later. Without this fence that commit
  // renders the new sidebar beside the previous shell's question — the visible
  // form of "the editor is showing a question this draft no longer has".
  const renderableDraft =
    draft !== null &&
    allQuestions.some((question) => question.examQuestionId === selectedExamQuestionId)
      ? draft
      : null;
  const totalAuthored = allQuestions.length;
  const totalErrors = allQuestions.reduce(
    (sum, question) => sum + (question.readiness.status === "error" ? 1 : 0),
    0
  );

  useEffect(() => {
    if (!draft || !focusField) return;
    let frame = 0,
      attempts = 0;
    const focus = () => {
      const target = document.querySelector<HTMLElement>(`[data-authoring-field="${focusField}"]`);
      if (!target && attempts++ < 3) {
        frame = window.requestAnimationFrame(focus);
        return;
      }
      if (target) {
        target.scrollIntoView({ behavior: "auto", block: "nearest" });
        flashAuthoringField(focusField);
        const control = target.matches("input,textarea,select,[contenteditable=true]")
          ? target
          : (target.querySelector<HTMLElement>("input,textarea,select,[contenteditable=true]") ??
            target.querySelector<HTMLElement>("button") ??
            target);
        control.focus({ preventScroll: true });
        setFocusField(null);
      }
    };
    frame = window.requestAnimationFrame(focus);
    return () => window.cancelAnimationFrame(frame);
  }, [draft, focusField, inspectorOpen, inspectorModal, reduceMotion]);

  useEffect(() => {
    if (!selectedModule || selectedModuleIndex < 0) return;
    for (const index of [selectedModuleIndex - 1, selectedModuleIndex + 1]) {
      const question = selectedModule.questions[index];
      if (!question) continue;
      void authoringEffects.questionPrefetched(queryClient, question.examQuestionId, () =>
        assessmentAuthoringApi.getQuestion(question.examQuestionId)
      );
    }
  }, [queryClient, selectedModule, selectedModuleIndex]);

  // Prompt co-editing (2026-09-13 design). The workspace is the composition
  // owner: it mounts exactly one provider for the selected question and
  // threads the binding into the spine as a PROP. Nothing below this level
  // imports Yjs or Hocuspocus. WHICH gates pass and which writer owns a field
  // is the collaboration bridge's business (see
  // `useAuthoringCollaborationBridge`), not the render body's.
  const { coedit, coeditEnabled, coeditRoomOpen, coeditUiActive, workspaceUiActive } =
    useAuthoringCoeditSession({
      selectedExamQuestionId,
      writeCapableRole: canOpenDraft,
      workspaceCollaboration,
    });
  const coeditSession = coedit.session;

  // A saved revision installs into both projections (the queue row's summary
  // and the question detail). The projection policy — including how a summary
  // is re-derived from a revision — belongs to the effects owner; the workspace
  // only reports the fact.
  const updateSummaryCache = useCallback(
    (examQuestionId: string, saved: QuestionRevision) => {
      authoringEffects.questionSaved(queryClient, examId, examQuestionId, saved);
    },
    [examId, queryClient]
  );

  // One owner for draft persistence: which writer owns the open question's
  // fields, the write pipeline, the save truth, and durability before a move.
  // Every persistence ref lives there now, so the declaration order of this
  // component no longer decides when a save path can read them.
  const persistence = useAuthoringPersistence({
    examId,
    queryClient,
    draft,
    setDraft,
    selectedExamQuestionId,
    questionDraftKey,
    workspaceRoomActive: workspaceUiActive,
    promptRoomActive: coeditEnabled && coedit.session !== null,
    workspaceCollaboration,
    divergenceDispatchRef,
    applySavedRevision: updateSummaryCache,
    holdRecoveredDraft: deviceRecovery.hold,
    recoveredQuestionDraftKeyRef,
    acknowledgeRecoveredDraftKey,
  });
  const {
    mode: persistenceMode,
    navigationError,
    setNavigationError,
    mutationFrozenRef,
    deletedRemotelyRef,
    networkSavePausedRef,
    promptFreeBaselineRef,
    flushBeforeNavigation,
    flushBeforeRouteChange,
  } = persistence;

  // A shell that replaced the exam's questions WHOLESALE (SAT workbook import,
  // its undo, the sample exam) leaves the open draft and every row-scoped piece
  // of local selection pointing at questions that no longer exist. One named
  // transaction, used by all three, instead of three near-identical blocks.
  const applyReplacedShell = useCallback(
    (nextShell: AssessmentAuthoringShell) => {
      // Land on the first question that needs attention, so a replacement
      // that brought in a problem opens on it; otherwise the first question.
      const modules = nextShell.sections.flatMap((section) => section.modules);
      const firstIssue = modules
        .flatMap((module) => module.questions.map((question) => ({ module, question })))
        .find(({ question }) => question.readiness.status === "error");
      const landingModule = firstIssue?.module ?? modules[0] ?? null;
      setWorkspaceMode("build");
      clearRowSelection();
      clearDocument();
      setSelectedModuleId(landingModule?.id ?? null);
      setSelectedExamQuestionId(
        firstIssue?.question.examQuestionId ?? landingModule?.questions[0]?.examQuestionId ?? null
      );
    },
    [clearDocument, clearRowSelection, setSelectedExamQuestionId, setSelectedModuleId]
  );

  // The workbook import transaction (stage → commit → undo availability) owns
  // its own state; the selection reset it triggers is the workspace's, injected
  // above so no wholesale replacement invents its own version of it.
  const {
    baseline: workbookBaseline,
    undo: workbookUndo,
    undoBusy: workbookUndoBusy,
    summary: workbookSummary,
    dismissSummary: dismissWorkbookSummary,
    openImport: openWorkbookImport,
    closeImport: closeWorkbookImport,
    handleCommitted: handleWorkbookCommitted,
    withdrawUndo: withdrawWorkbookUndo,
    undoImport: handleWorkbookUndo,
  } = useAuthoringWorkbook({
    examId,
    queryClient,
    shellVersionId,
    shellVersionRevision,
    saveStatus: persistence.status,
    flushBeforeNavigation,
    onQuestionsReplaced: applyReplacedShell,
    announce: announceWorkspaceCommand,
    setNavigationError,
    setImportOpen: setWorkbookImportOpen,
  });

  // Flush any open question before a workbook can replace the draft vault.
  const openWordVaultImport = useCallback(async () => {
    setNavigationError(null);
    setWordVaultNotice(null);
    if (shell && !(await flushBeforeNavigation())) return;
    try {
      const status = await queryClient.fetchQuery({
        queryKey: assessmentKeys.wordVault(examId),
        queryFn: () => wordVaultApi.status(examId),
        staleTime: 0,
      });
      if (!status.draftId && !status.publishedVersions?.length) {
        setNavigationError("No exam version is available for a vocabulary import.");
        return;
      }
      setWordVaultStatus(status);
      setWordVaultOpen(true);
    } catch {
      setNavigationError("Couldn’t load exam versions for the Word Vault. Try again.");
    }
  }, [examId, flushBeforeNavigation, queryClient, setNavigationError, setWordVaultOpen, shell]);

  const handleWordVaultSaved = useCallback(
    (count: number, version?: WordVaultVersion, draftUpdated?: boolean) => {
      setWordVaultOpen(false);
      setWordVaultNotice(
        version
          ? `Version ${version.number} updated.${draftUpdated ? " Your draft now carries the same words." : ""} Students will get the changes on their next PDF download.`
          : count === 0
            ? "Draft vocabulary removed."
            : `${wordCountLabel(count)} saved to the draft.`
      );
      void queryClient.invalidateQueries({ queryKey: assessmentKeys.wordVault(examId) });
      // A carried edit moved the draft's revision too, so the shell must
      // refresh either way; a version-only commit leaves the draft untouched.
      if (!version || draftUpdated) void authoringEffects.shellChanged(queryClient, examId);
    },
    [examId, queryClient, setWordVaultOpen]
  );

  // The Questions header carries the example download beside Preview, so a
  // teacher can check the report shape without leaving the draft.
  const downloadScoreReportExample = useCallback(async () => {
    if (exampleBusy) return;
    setExampleBusy(true);
    setNavigationError(null);
    setActivityNotice(null);
    try {
      await saveScoreReportExample(examId);
      setActivityNotice("Score report example PDF downloaded.");
    } catch (cause) {
      setNavigationError(
        cause instanceof Error
          ? cause.message
          : "Couldn’t prepare the score report example. Try again."
      );
    } finally {
      setExampleBusy(false);
    }
  }, [examId, exampleBusy, setNavigationError]);

  // The server's copy of the open question. ONE projection, read by both rules
  // that need it: the seed the editors, the room and the three-way compare are
  // authored against, and the document a refetch may install. The projection
  // itself is the draft owner's (`serverQuestionDocument`), so the two can no
  // longer disagree about what the server holds.
  const serverDocument = useMemo(
    () => serverQuestionDocument(questionQuery.data),
    [questionQuery.data]
  );
  const baseQuestion = serverDocument.revision;
  // Reading and writing the open question against the exam room: seeding,
  // remote projection onto the draft, and the local write path. The hook owns
  // the "who wrote this value" bookkeeping so no call site re-invents it — and
  // it owns the AUTHORITY HANDOFF: `hydration` says whether the room has been
  // given this question yet, which is what the bridge below and every writer
  // wait for. Declared before the bridge because the bridge must not hand a
  // field to an editor from a room that does not hold the question.
  const {
    sharedQuestionScalar,
    // The whole-question `hydration` summary is deliberately NOT read here: an
    // editor's readiness is answered per field below, because gating every
    // editor on the whole question is what left one missing root pulsing the
    // prompt and all four choices forever.
    fieldHydration,
    retryFieldInitialization,
    questionFieldsPending,
    publishScalar: publishWorkspaceScalar,
    handleLocalRichChange,
  } = useWorkspaceProjectionWrites({
    workspaceCollaboration,
    workspaceQuestionPath,
    selectedExamQuestionId,
    baseQuestionExamQuestionId: questionQuery.data?.examQuestionId ?? null,
    baseQuestion,
    draft,
    draftRef,
    setDraft,
  });

  // Which capabilities are live, whether the open question is dirty for the
  // transport, and WHICH writer owns a field are the collaboration bridge's
  // business; the workspace only threads them into the mount and the panels.
  const {
    setServerCapabilities,
    effectiveCapabilities,
    realtimeDeliveryEnabled,
    isQuestionDirtyForRealtime,
    promptCollaboration,
    workspaceFieldCollaboration,
  } = useAuthoringCollaborationBridge({
    workspaceUiActive,
    coeditEnabled,
    coedit,
    workspaceCollaboration,
    selectedExamQuestionId,
    workspaceQuestionPath,
    fieldHydration,
    onRetryInitialization: retryFieldInitialization,
    hasPendingChanges: persistence.hasPendingChanges,
  });

  // The save truth of the prompt comes from the co-edit acknowledgement, not
  // from the legacy autosave counter, which knows nothing about the CRDT. Both
  // are combined below by taking the LEAST advanced of the two, so neither can
  // claim "Saved" for work the other is still holding.

  // Phase 05 divergence: driven by the Phase 04 reconciler seams, so the
  // decision of WHAT happened stays in one place and this only records state.
  // The collaboration FREEZE is not here: it is one state owned by
  // `useCoeditRecoveryAndPresence`, which reads the same signals.

  const {
    handleRealtimeLifecycle,
    coeditSaveStatus,
    coeditRecovery,
    coeditRecoverySurface,
    coeditDisplayStatus,
    collaborationReadOnly,
    publishedFrozen,
  } = useCoeditRecoveryAndPresence({
    examId,
    queryClient,
    workspaceCollaboration,
    coedit,
    workspaceUiActive,
    coeditRoomOpen,
    coeditUiActive,
    selectedExamQuestionId,
    autosaveStatus: persistence.status,
    questionFieldsPending,
  });

  // The question command surface: create, import, duplicate, delete, reorder,
  // bulk-change and save-and-advance. The mutations stay here
  // because this component is the composition root; the commands hook receives
  // them, so a test can drive the surface with fakes and no network.
  const {
    rowMutationBusy,
    rowMutationFlightRef,
    createQuestion: handleCreateQuestion,
    batchImport: handleBatchImport,
    duplicateQuestion: handleDuplicate,
    deleteQuestion: handleDelete,
    saveAndNext: handleSaveAndNext,
    reorder: handleReorder,
    bulkAction: handleBulkAction,
    openIssues,
  } = useAuthoringQuestionCommands({
    identity: { examId, queryClient },
    selection: {
      selectedModuleId,
      selectedModule,
      shellSections: shell?.sections ?? [],
      selectedExamQuestionId,
      setSelectedModuleId,
      setSelectedExamQuestionId,
      setSelectedIds,
      clearSelectionAnchor: () => {
        selectionAnchorRef.current = null;
      },
    },
    draft: { draft, keepMetadataForNext, setDraft },
    collaboration: { workspaceCollaboration, coeditDisplayStatus },
    durability: {
      flushBeforeNavigation,
      commitAndAdvance: persistence.commitAndAdvance,
    },
    reporting: {
      updateSummaryCache,
      announce: announceWorkspaceCommand,
      setNavigationError,
      setWorkspaceMode,
      setImportOpen,
    },
    mutations: {
      createQuestion: (moduleId) => createQuestion.mutateAsync(moduleId),
      batchCreate: (request) => batchCreate.mutateAsync(request),
      duplicateQuestion: (request) => duplicateQuestion.mutateAsync(request),
      reorderQuestions: (request) => reorderQuestions.mutateAsync(request),
      bulkQuestions: (request) => bulkQuestions.mutateAsync(request),
      validateExam: () => validation.mutateAsync(),
    },
  });

  // The realtime client is created before these hooks exist, so the seams it
  // calls are routed through refs that the effects below keep current (the
  // divergence dispatcher is declared with the other Phase 05 refs, above, so
  // `saveDraft` can use it). This is what lets the Phase 04 reconciler drive
  // Phase 05 state without a cycle.
  const presenceFrameRef = useRef<(raw: unknown) => void>(() => undefined);
  const autosavePendingRef = useRef(false);
  useEffect(() => {
    autosavePendingRef.current = persistence.hasPendingChanges;
  }, [persistence.hasPendingChanges]);

  const authoringRealtime = useAuthoringRealtime({
    examId,
    enabled: canOpenDraft && Boolean(shell?.versionId) && realtimeDeliveryEnabled,
    draftVersionId: shell?.versionId ?? null,
    selectedExamQuestionId,
    isQuestionDirty: isQuestionDirtyForRealtime,
    onLifecycle: handleRealtimeLifecycle,
    onCapabilities: setServerCapabilities,
    onPresence: (raw) => presenceFrameRef.current(raw),
    // The reconciler only calls this for a DIRTY question: the clean path is
    // already handled by invalidation + refetch (the Phase 04 refetch-replace).
    onRemoteRevision: (examQuestionId, eventRevision, actorId) => {
      const author = authorForActor(presenceRosterRef.current, actorId);
      divergenceDispatchRef.current({
        type: "REMOTE_REVISION",
        examQuestionId,
        remoteRevision: eventRevision,
        hasPendingChanges: autosavePendingRef.current,
        ...(author ? { author } : {}),
      });
    },
    onRemoteStructuralChange: (examQuestionId, kind, actorId) => {
      const author = authorForActor(presenceRosterRef.current, actorId);
      const event: DivergenceEvent =
        kind === "deleted"
          ? { type: "REMOTE_DELETED", examQuestionId, ...(author ? { author } : {}) }
          : kind === "moved"
            ? { type: "REMOTE_MOVED", examQuestionId }
            : { type: "REMOTE_BULK_CHANGED", examQuestionId };
      divergenceDispatchRef.current(event);
    },
  });

  const {
    divergence,
    isDirty: isQuestionDiverged,
    dispatch: dispatchDivergence,
  } = useQuestionDivergence(selectedExamQuestionId, {
    base: baseQuestion,
    draft,
    hasPendingChanges: persistence.hasPendingChanges,
  });
  const diverged = divergence?.status === "diverged";
  // ONE state for the open draft, derived from the conditions it used to be
  // recombined from. Published, deleted, diverged and dirty were four
  // independent booleans, each mirrored into a ref by its own effect, and every
  // reader re-decided the precedence — so the combinations the plan names as
  // impossible (`deleted remotely + editable + network saving + published`) were
  // representable, and the only reason they never surfaced was that each reader
  // happened to check its own flag first. The owner owns the precedence AND the
  // one projection of it into the refs the imperative seams read; this states
  // the conditions and the refs it projects into.
  const draftLifecycle = useAuthoringDraftLifecycle({
    conditions: {
      draft,
      saveStatus: persistence.status,
      hasPendingChanges: persistence.hasPendingChanges,
      divergedFromBase: isQuestionDiverged,
      publishedReadOnly: publishedFrozen,
      deletedRemotely: Boolean(divergence?.deletedRemotely),
    },
    seams: {
      mutationFrozenRef,
      deletedRemotelyRef,
      draftProtectedRef,
      networkSavePausedRef,
    },
  });

  // The refetch path: the trigger for the draft owner's adoption rule, declared
  // AFTER the dirty flag it consults, so a refetch that lands in the same commit
  // as the first keystroke still sees the work it must not discard. A refetch
  // may adopt the server document only when there is no unsaved local work:
  // otherwise the very fetch that reveals a newer revision would replace the
  // draft the notice beside it promises to keep, and the device copy would be
  // the only survivor — which is what turns "review the newer version" into
  // "recovered unsaved changes from this device" a reload later. The clean case
  // keeps its refetch-replace: that IS the intended freshness path (Phase 04).
  // Every outcome in which the rule declines is a deliberate state — held
  // recovery, protected work, stale data — and each one renders a surface; the
  // one state that renders nothing here is the rule answering "adopted".
  useEffect(() => {
    adoptServerDocumentIfPermitted({
      server: serverDocument,
      selectedExamQuestionId,
      draftKey: questionDraftKey,
    });
  }, [adoptServerDocumentIfPermitted, questionDraftKey, selectedExamQuestionId, serverDocument]);

  // Who else is here (roster merge, labels, the late-bound frame handler) is
  // the collaboration presence owner's business; the workspace keeps only the
  // seam that the realtime mount was built against.
  const {
    presence,
    collaborationParticipants,
    labelForQuestion,
    selectedQuestionLabel,
    editorHere,
  } = useAuthoringCollaborationPresence({
    shell,
    selectedExamQuestionId,
    isQuestionDirty: isQuestionDiverged,
    enabled: effectiveCapabilities.presence,
    connectionState: authoringRealtime.connectionState,
    sendFrame: authoringRealtime.sendFrame,
    selfConnectionId: authoringRealtime.selfConnectionId,
    workspaceCollaboration,
    coeditUiActive,
    coeditSession,
    publishedFrozen,
    self: {
      actorId: staffActorId,
      displayName:
        authSession?.session?.user.displayName?.trim() || authSession?.session?.user.email || "You",
    },
    presenceFrameRef,
    presenceRosterRef,
  });
  useEffect(() => {
    divergenceDispatchRef.current = dispatchDivergence;
  }, [dispatchDivergence]);

  // The conflict and recovery surface — the lazy remote read, the three-way
  // compare and its baseline seam, the three notices, the seven recovery
  // actions, the Review sheet's open/dismissed state, and the rule that turns a
  // fenced write into a Review opening — is one owner. The workspace states the
  // facts it is given and renders the surfaces; it decides none of it.
  const {
    baseDocument,
    remoteDocument,
    classifications,
    remoteAuthorName,
    activeRaceNotice,
    showLegacyDivergenceSurface,
    handleUseLatest,
    copyMyWork,
    handleRetrySave,
    copyCoeditPrompt,
    discardCoeditLocalCopy,
    copyDeviceDraft,
    keepDeviceDraft,
    discardDeviceDraft,
    openCurrentDraft,
    reviewCoeditChanges,
    conflictOpen,
    setConflictOpen,
    noticeDismissed,
    setNoticeDismissed,
    openReview,
  } = useAuthoringConflictRecovery({
    examId,
    queryClient,
    selectedExamQuestionId,
    selectedModuleTitle: selectedModule?.title ?? null,
    divergence,
    diverged,
    baseQuestion,
    dispatchDivergence,
    draft,
    setDraft,
    promptFreeBaselineRef,
    questionQuery,
    acknowledgeServerRevision: persistence.acknowledgeServerRevision,
    retrySave: persistence.retry,
    conflictCompareEnabled: effectiveCapabilities.conflictCompare,
    publishedFrozen,
    coeditRoomOpen,
    coeditUiActive,
    coeditDisplayStatus,
    coedit,
    coeditRecovery,
    workspaceCollaboration,
    deviceRecovery,
    setNotice: setNavigationError,
    fence: {
      saveStatus: persistence.status,
      draftRevisionRef,
      pendingChangesRef: autosavePendingRef,
      openerRef: conflictOpenerRef,
    },
  });

  const coeditHeaderPresenceSlot =
    draft && coeditUiActive ? (
      <CollaboratorStack
        participants={collaborationParticipants}
        labelFor={labelForQuestion}
        onSelectQuestion={(id) => void selectQuestion(id)}
      />
    ) : null;
  const coeditHeaderSaveSlot =
    draft && coeditUiActive && coeditDisplayStatus ? (
      <SaveCluster
        displayMode="coedit"
        announce={false}
        status={coeditDisplayStatus}
        lastSavedAt={workspaceCollaboration ? null : persistence.lastSavedAt}
        diverged={showLegacyDivergenceSurface}
        onRetry={handleRetrySave}
        onReviewConflict={workspaceCollaboration ? undefined : openReview}
      />
    ) : null;

  // Both durability barriers — in-page (`flushBeforeNavigation`) and across a
  // route change (`flushBeforeRouteChange`) — belong to the persistence owner,
  // which is the only module that knows whether a room or the legacy autosave
  // queue holds the unsaved work. This component only decides WHICH moves need
  // a barrier, and the navigation guard owns the two moves that need one.
  const { selectQuestion, selectModule } = useAuthoringNavigationGuard({
    selectedModuleId,
    selectedExamQuestionId,
    shellSections: shell?.sections ?? [],
    entryQuestionFor,
    flushBeforeNavigation,
    rowMutationFlightRef,
    hasPendingChanges: persistence.hasPendingChanges,
    isOffline: persistence.isOffline,
    saveStatus: persistence.status,
    // The room and the legacy queue are independent sources of unsaved work: a
    // room never enqueues a legacy autosave, and the legacy branch never opens
    // one. Warning from only one of them would let a browser close discard the
    // other's content.
    roomNeedsUnloadWarning: workspaceCollaboration
      ? coeditRoomShouldWarnBeforeUnload(workspaceCollaboration.workspaceSnapshot)
      : false,
    setNavigationError,
    setSelectedModuleId,
    setSelectedExamQuestionId,
    setDraft,
    setSelectedIds,
    setSearchQuery,
    setFilter,
    clearSelectionAnchor: () => {
      selectionAnchorRef.current = null;
    },
  });

  // What an edit MEANS (which single writer it reaches) and what a manual save
  // answers when the write is held back are one owner's rules, not the render
  // body's. The writers stay injected: this component is the composition root.
  const { handleChange, handleSaveNow } = useAuthoringEdits({
    writers: {
      mode: persistenceMode,
      publishWorkspaceScalar,
      scheduleAutosave: persistence.scheduleAutosave,
      promptFreeBaselineRef,
    },
    editing: { setDraft, withdrawWorkbookUndo },
    save: {
      workspaceCollaboration,
      coeditDisplayStatus,
      flushNow: persistence.flushNow,
    },
    draft,
    conflicted: draftLifecycle.conflicted,
    openReview,
    setNotice: setNavigationError,
  });

  const handleLoadSampleExam = useCallback(async () => {
    setNavigationError(null);
    setActivityNotice(null);
    if (!(await flushBeforeNavigation())) return;
    try {
      const latest = await assessmentAuthoringApi.getShell(examId);
      if (!latest.shell) {
        throw new Error("This exam has no editable draft to load the sample into yet.");
      }
      const { buildCompleteSatSample } = await import("../providers/sat/sampleExam");
      const nextShell = await loadSampleExam.mutateAsync(buildCompleteSatSample(latest.shell));
      applyReplacedShell(nextShell);
      setSampleDialogOpen(false);
      const loadedCount = nextShell.sections.reduce(
        (total, section) =>
          total + section.modules.reduce((count, module) => count + module.questions.length, 0),
        0
      );
      setActivityNotice(`Loaded ${loadedCount} sample SAT questions into this draft.`);
      announceWorkspaceCommand("sample.loaded", { questionCount: loadedCount });
    } catch (error) {
      setSampleDialogOpen(false);
      setNavigationError(
        error instanceof Error ? error.message : "The sample SAT could not be loaded."
      );
    }
  }, [
    announceWorkspaceCommand,
    applyReplacedShell,
    examId,
    flushBeforeNavigation,
    loadSampleExam,
    setSampleDialogOpen,
    setNavigationError,
  ]);

  const toggleSelection = useCallback(
    (questionId: string, range: boolean) => {
      if (!selectedModule) return;
      setSelectedIds((current) => {
        const next = new Set(current);
        if (range && selectionAnchorRef.current) {
          const ids = selectedModule.questions.map((question) => question.examQuestionId);
          const from = ids.indexOf(selectionAnchorRef.current);
          const to = ids.indexOf(questionId);
          if (from >= 0 && to >= 0)
            for (let index = Math.min(from, to); index <= Math.max(from, to); index += 1)
              next.add(ids[index]!);
        } else if (next.has(questionId)) next.delete(questionId);
        else next.add(questionId);
        selectionAnchorRef.current = questionId;
        return next;
      });
    },
    [selectedModule, selectionAnchorRef, setSelectedIds]
  );

  // ONE recovery path for every publish finding. The destination is resolved
  // centrally (question / module / scoring policy) so a Fix action on a module
  // count or converter blocker lands on the work instead of closing the review
  // and going nowhere.
  const openIssue = useCallback(
    async (issue: AssessmentValidationIssue) => {
      const destination = resolvePublishIssueDestination(issue, shell ?? null);
      if (destination.kind === "unresolved") return;
      setSelectedIds(new Set());
      if (destination.kind === "score-policy") {
        // The converter lives in Settings (Results & scoring), not in the
        // question column: leave the builder for its section.
        void (async () => {
          if (await flushBeforeRouteChange()) {
            navigate(
              `${examWorkspacePath(examId, "settings")}?panel=${issue.path === "wordVault" ? "word-vault" : "scoring"}`
            );
          }
        })();
        return;
      }
      setWorkspaceMode("build");
      if (destination.kind === "question") {
        const target = shell?.sections
          .flatMap((section) =>
            section.modules.map((module) => ({
              moduleId: module.id,
              question: module.questions.find(
                (question) => question.examQuestionId === destination.questionId
              ),
            }))
          )
          .find((candidate) => candidate.question);
        if (!target?.question) return;
        if (await selectQuestion(destination.questionId, target.moduleId)) {
          requestField(destination.field ?? null);
        }
        return;
      }
      const targetModule = shell?.sections
        .flatMap((section) => section.modules)
        .find((module) => module.moduleKey === destination.moduleKey);
      if (!targetModule) return;
      await selectModule(targetModule.id);
    },
    [
      examId,
      flushBeforeRouteChange,
      navigate,
      requestField,
      selectModule,
      selectQuestion,
      setSelectedIds,
      shell,
    ]
  );

  // Keyboard commands are a named surface, not a rule table buried in this
  // component. The hook owns the rules and their guard order; every command it
  // can fire is a callback already declared above.
  useAuthoringKeyboard({
    draft,
    selectedExamQuestionId,
    selectedModule,
    selectedModuleIndex,
    searchInputRef,
    onModeChange: setWorkspaceMode,
    onChange: handleChange,
    onSaveNow: () => void handleSaveNow(),
    onSaveAndNext: () => void handleSaveAndNext(),
    onDuplicate: () => void handleDuplicate(),
    onSelectQuestion: (questionId) => void selectQuestion(questionId),
    onOpenInspector: () => openInspector(),
    onTogglePreview: () => setPreviewOpen((value) => !value),
    onOpenJumpPalette: () => setJumpPaletteOpen(true),
    onOpenShortcutHelp: () => setShortcutHelpOpen(true),
  });

  const goAfterFlush = (path: string) => {
    const intent = ++routeIntentRef.current;
    setPendingRoute(path);
    void (async () => {
      try {
        if ((await flushBeforeRouteChange()) && intent === routeIntentRef.current)
          await navigate(path);
      } finally {
        if (intent === routeIntentRef.current) setPendingRoute(null);
      }
    })();
  };
  const pendingTab =
    (["questions", "delivery", "responses", "settings"] as ExamWorkspaceTab[]).find(
      (tab) => examWorkspacePath(examId, tab) === pendingRoute
    ) ?? null;
  const openCreateRoom = () => {
    // Unacknowledged edits are flushed first; the create-room hook re-checks the
    // same barrier at submit, so this only avoids opening over a failed save.
    void (async () => {
      if (await flushBeforeRouteChange()) setCreateRoomOpen(true);
    })();
  };
  const createRoomFlow = createRoomOpen ? (
    <SatCreateRoomFlow
      key="sat-create-room-flow"
      examId={examId}
      examTitle={examTitle}
      sectionScope={sectionScope}
      onClose={() => setCreateRoomOpen(false)}
      onFixIssue={(issue) => {
        setCreateRoomOpen(false);
        void openIssue(issue);
      }}
      onRoomCreated={(link: AssessmentAccessLink) => {
        setCreateRoomOpen(false);
        const returnToDelivery = `${examWorkspacePath(examId, "delivery")}?${new URLSearchParams({ link: link.id })}`;
        if (chrome.showResponses) {
          navigate(`/sat/sessions/${encodeURIComponent(link.scheduleId)}`, {
            state: { from: returnToDelivery, satCreatedRoom: link.scheduleId },
          });
        } else {
          navigate(returnToDelivery);
        }
      }}
    />
  ) : null;
  const settingsSheet = settingsOpen ? (
    <ExamSettingsSheet examId={examId} open onClose={() => setSettingsOpen(false)} />
  ) : null;
  const recoverySurfaces = (
    <>
      {deviceRecovery.recovery ? (
        <DeviceDraftRecoverySurface
          onKeepChanges={keepDeviceDraft}
          onDiscardChanges={discardDeviceDraft}
          onCopyChanges={() => void copyDeviceDraft()}
        />
      ) : null}
      {coeditRecoverySurface ? (
        <CoeditRecoverySurface
          body={coeditRecoverySurface.body}
          {...(coeditRecoverySurface.roomEnded && shell
            ? { onOpenCurrentDraft: openCurrentDraft, onReviewMyChanges: reviewCoeditChanges }
            : {})}
          onCopyMyChanges={() => void copyCoeditPrompt()}
          {...(coeditRecovery?.canExportStaleCache
            ? { onDiscardLocalCopy: discardCoeditLocalCopy }
            : {})}
        />
      ) : !shell && draft && persistence.hasPendingChanges ? (
        <CoeditRecoverySurface
          body="The editable draft is unavailable. Your unsaved changes are still available on this device."
          onCopyMyChanges={() => void copyMyWork()}
        />
      ) : null}
    </>
  );

  const wordVaultSheet =
    canOpenDraft && wordVaultOpen && wordVaultStatus ? (
      <WordVaultImportSheet
        key={examId}
        open
        examId={examId}
        hasDraft={Boolean(wordVaultStatus.draftId)}
        publishedVersions={wordVaultStatus.publishedVersions ?? []}
        preferPublished
        onClose={() => setWordVaultOpen(false)}
        onSaved={handleWordVaultSaved}
      />
    ) : null;
  const moduleDestinationLabel =
    [selectedSection?.title, selectedModule?.title].filter(Boolean).join(" · ") || undefined;
  const handleModuleBatchImport = useCallback(
    async (drafts: BatchQuestionDraft[]) => {
      await handleBatchImport(drafts);
      const count = drafts.length;
      const destination = moduleDestinationLabel ?? "this module";
      setActivityNotice(
        `Imported ${count} ${count === 1 ? "question" : "questions"} into ${destination}.`
      );
    },
    [handleBatchImport, moduleDestinationLabel]
  );

  const wordVaultFeedback = wordVaultNotice ? (
    <AuthoringFeedbackBanner
      message={wordVaultNotice}
      tone="success"
      role="status"
      testId="word-vault-import-banner"
      onDismiss={() => setWordVaultNotice(null)}
    />
  ) : null;
  const activityFeedback = activityNotice ? (
    <AuthoringFeedbackBanner
      message={activityNotice}
      tone="success"
      role="status"
      testId="authoring-activity-banner"
      onDismiss={() => setActivityNotice(null)}
    />
  ) : null;

  // The shell read is GET-only and never creates a draft. When there is no
  // shell we render the lifecycle surface, which is the ONLY place that decides
  // what NO_DRAFT vs EXAM_NOT_FOUND vs a real failure looks like. The explicit,
  // role-gated "Open draft" CTA (POST) lives there and runs once per click;
  // observers never see it and never trigger it. The one other way that command
  // runs is `draftOnEntry` above, from an explicit navigation gesture: while it
  // is opening we show progress, because telling an author who just asked to
  // edit that they have no draft is an answer they did not ask for. The ensure
  // mutation installs the shell in cache so this component re-renders with
  // data, and never auto-loops on failure.
  if (!shell) {
    const showPublishedReceipt = Boolean(publishedTarget && shellState.kind === "no-draft");
    let lifecycleContent: ReactNode;
    if (draftOnEntry.opening) {
      lifecycleContent = <SatAuthoringLoadingSurface label="Opening SAT workspace…" />;
    } else if (showPublishedReceipt && publishedTarget) {
      lifecycleContent = (
        <PublishedExamWorkspaceSurface
          examId={examId}
          examTitle={examTitle}
          target={publishedTarget}
          showResponses={chrome.showResponses}
          canOpenDraft={canOpenDraft}
          onImportWordVault={() => void openWordVaultImport()}
          draftOpen={{
            isPending: ensureDraft.isPending,
            error: ensureDraft.error,
            open: () => {
              if (!ensureDraft.isPending) ensureDraft.mutate();
            },
          }}
          roomButtonRef={publishedRoomButtonRef}
          {...(chrome.canCreateSession ? { onCreateSession: () => openCreateRoom() } : {})}
          onNavigate={(path) => navigate(path)}
        />
      );
    } else {
      lifecycleContent = (
        <AuthoringLifecycleSurface
          state={shellState}
          canOpenDraft={canOpenDraft}
          draftOpen={{
            isPending: ensureDraft.isPending,
            error: ensureDraft.error,
            open: () => ensureDraft.mutate(),
          }}
          onRetry={() => void shellLifecycle.refetch()}
        />
      );
    }
    return (
      <>
        <div className="sat-product" data-authoring-workspace="lifecycle">
          {recoverySurfaces}
          {navigationError ? (
            <AuthoringFeedbackBanner
              message={navigationError}
              tone={classifyWorkspaceNotice(navigationError)}
              role="status"
              testId="workspace-notice-banner"
              onDismiss={() => setNavigationError(null)}
            />
          ) : null}
          {wordVaultFeedback}
          {activityFeedback}
          {lifecycleContent}
          {wordVaultSheet}
          {settingsSheet}
        </div>
        {createRoomFlow}
      </>
    );
  }

  const moveTargets =
    selectedSection?.modules.filter((module) => module.id !== selectedModuleId) ?? [];
  const importRemaining = selectedModule
    ? Math.max(0, selectedModule.targetQuestionCount - selectedModule.questions.length)
    : 0;

  // The outline (search, filters, bulk actions) is an optional panel beside the
  // card canvas. Overview and Issues still live in that panel, so it is shown
  // for them regardless of the preference.
  const railVisible = !compactViewport && (workspaceMode !== "build" || outlineOpen);
  const toggleOutline = () => {
    if (compactViewport) {
      setQuestionListOpen(true);
      return;
    }
    if (workspaceMode !== "build") {
      setWorkspaceMode("build");
      setOutlineOpenPreference(true);
      return;
    }
    setOutlineOpenPreference(!outlineOpen);
  };
  const addDisabledReason = !selectedModule
    ? "Choose a module first"
    : selectedModule.questions.length >= selectedModule.targetQuestionCount
      ? `${selectedModule.title} already has all ${selectedModule.targetQuestionCount} questions`
      : rowMutationBusy
        ? "Another change is still in progress"
        : null;
  // Add inserts after the question being edited. Copying Domain, Skill and
  // Difficulty is an explicit preference (the footer checkbox) and only ever
  // seeds the NEW question.
  const handleAddQuestion = () =>
    handleCreateQuestion(
      keepMetadataForNext && draft ? draft : undefined,
      selectedExamQuestionId ?? undefined
    );

  {
    const examOverview = buildExamOverview(shell.sections);
    const spineQueue = (() => {
      if (!selectedModule || !selectedSection) return null;
      if (workspaceMode === "overview") {
        return (
          <ExamOverviewPane
            overview={examOverview}
            isMutating={
              rowMutationBusy ||
              createQuestion.isPending ||
              duplicateQuestion.isPending ||
              reorderQuestions.isPending ||
              bulkQuestions.isPending ||
              batchCreate.isPending ||
              loadSampleExam.isPending
            }
            onSelectModule={(moduleId) => {
              setWorkspaceMode("build");
              void selectModule(moduleId);
            }}
            onOpenIssueModule={(moduleId) => {
              setWorkspaceMode("build");
              void selectModule(moduleId);
              void openIssues();
            }}
          />
        );
      }
      if (workspaceMode === "build") {
        return (
          <QuestionQueueRail
            module={selectedModule}
            sections={shell.sections}
            classroomPlan={classroomPlan}
            sectionKey={selectedSection.sectionKey}
            sectionTitle={selectedSection.title}
            moveTargets={moveTargets}
            selectedQuestionId={selectedExamQuestionId}
            selectedQuestionIds={selectedIds}
            searchQuery={searchQuery}
            filter={filter}
            searchInputRef={searchInputRef}
            isMutating={
              createQuestion.isPending ||
              duplicateQuestion.isPending ||
              reorderQuestions.isPending ||
              bulkQuestions.isPending ||
              batchCreate.isPending ||
              loadSampleExam.isPending
            }
            onSearchQueryChange={setSearchQuery}
            onSelectModule={(moduleId) => void selectModule(moduleId)}
            onOpenImport={() => setImportOpen(true)}
            onFilterChange={setFilter}
            onSelectQuestion={(questionId) => void selectQuestion(questionId)}
            onDuplicateQuestion={(id) => void handleDuplicate(id)}
            onRequestDelete={setDeleteTarget}
            onCreateQuestion={() => void handleCreateQuestion()}
            onToggleSelection={toggleSelection}
            onClearSelection={() => {
              setSelectedIds(new Set());
              selectionAnchorRef.current = null;
            }}
            onReorder={handleReorder}
            onBulkAction={handleBulkAction}
            {...(effectiveCapabilities.presence
              ? {
                  presenceSlot: (examQuestionId: string) => (
                    <QuestionPresenceBadge
                      occupants={occupantsOf(presence.occupants, examQuestionId)}
                    />
                  ),
                }
              : {})}
          />
        );
      }
      return (
        <IssuesPane
          report={validation.data ?? null}
          loading={validation.isPending}
          onRefresh={() => void openIssues()}
          onOpenIssue={(issue) => void openIssue(issue)}
        />
      );
    })();
    return (
      <>
        <div
          className="sat-product"
          data-au-section={selectedSection?.sectionKey ?? "rw"}
          data-authoring-realtime={authoringRealtime.connectionState}
        >
          <SpineLayout
            header={
              <ExamWorkspaceHeader
                examTitle={examTitle}
                lifecycle={chrome.lifecycle}
                activeTab="questions"
                pendingTab={pendingTab}
                showResponses={chrome.showResponses}
                onSelectTab={(tab) => {
                  // Tabs are pages (Back, refresh and links behave); Quick settings
                  // is the in-place sheet that keeps the author's question and text.
                  if (tab !== "questions" || pendingRoute)
                    goAfterFlush(examWorkspacePath(examId, tab));
                }}
                onQuickSettings={() => setSettingsOpen("quick")}
                onBack={() => goAfterFlush(satListReturnTarget("/sat/exams").to)}
                contextLine={
                  [selectedSection?.title, selectedModule?.title].filter(Boolean).join(" · ") ||
                  null
                }
                saveSlot={
                  !coeditUiActive && draft ? (
                    <SaveCluster
                      transientSaved
                      announce={false}
                      status={combineSaveStatus(persistence.status, coeditSaveStatus)}
                      lastSavedAt={persistence.lastSavedAt}
                      diverged={Boolean(diverged) || Boolean(publishedFrozen)}
                      onRetry={handleRetrySave}
                      onReviewConflict={openReview}
                    />
                  ) : null
                }
                onPreview={() => goAfterFlush(`/sat/exams/${examId}/preview`)}
                previewDisabled={!shell}
                {...(shell.providerKey === "sat" && canOpenDraft
                  ? {
                      onDownloadExample: () => void downloadScoreReportExample(),
                      downloadExampleBusy: exampleBusy,
                    }
                  : {})}
                {...(chrome.canCreateSession ? { onCreateSession: () => openCreateRoom() } : {})}
                issueCount={totalErrors}
                onOpenIssues={() => {
                  setQuestionListOpen(false);
                  void openIssues();
                }}
                {...(canOpenDraft
                  ? {
                      importItems: [
                        {
                          id: "module-import",
                          label: "Add questions to this module…",
                          disabled: importRemaining === 0,
                          onSelect: () => setImportOpen(true),
                        },
                        {
                          id: "workbook-import",
                          // Names the import, not a wholesale replacement: the
                          // preview states exactly which modules and how many
                          // questions change before anything is committed.
                          label: "Import Excel workbook…",
                          onSelect: () => void openWorkbookImport(),
                        },
                        // The SAT Word Vault is a separate workbook contract (its
                        // own template, sheet and replacement rule), so it sits
                        // past a divider rather than reading as a third exam format.
                        ...(shell.providerKey === "sat"
                          ? [
                              {
                                id: "word-vault-import",
                                label: "Import vocabulary workbook…",
                                separatorBefore: true,
                                onSelect: () => void openWordVaultImport(),
                              },
                            ]
                          : []),
                      ],
                    }
                  : {})}
                menuItems={[
                  {
                    id: "outline",
                    label: "Question outline",
                    current: railVisible && workspaceMode === "build",
                    onSelect: toggleOutline,
                  },
                  {
                    id: "overview",
                    label: "Exam overview",
                    current: workspaceMode === "overview",
                    onSelect: () => {
                      setQuestionListOpen(false);
                      setWorkspaceMode("overview");
                    },
                  },
                  {
                    id: "issues",
                    label: "Review issues" + (totalErrors > 0 ? " (" + totalErrors + ")" : ""),
                    current: workspaceMode === "issues",
                    onSelect: () => {
                      setQuestionListOpen(false);
                      void openIssues();
                    },
                  },
                  {
                    id: "sample",
                    label: "Load sample exam…",
                    separatorBefore: true,
                    disabled: loadSampleExam.isPending,
                    onSelect: () => setSampleDialogOpen(true),
                  },
                  {
                    id: "shortcuts",
                    label: "Keyboard shortcuts",
                    separatorBefore: true,
                    onSelect: () => setShortcutHelpOpen(true),
                  },
                ]}
                collaborationSlot={
                  !coeditUiActive && effectiveCapabilities.presence ? (
                    <span className="flex items-center gap-2">
                      {editorHere ? (
                        <span
                          className="text-xs text-muted-foreground"
                          data-testid="editing-elsewhere-label"
                          title={PRESENCE_COPY.editingThisQuestion(
                            editorHere.displayName.trim() || "Another author"
                          )}
                        >
                          {PRESENCE_COPY.editingThisQuestion(
                            editorHere.displayName.trim() || "Another author"
                          )}
                        </span>
                      ) : null}
                      <CollaboratorStack
                        occupants={presence.occupants}
                        labelFor={labelForQuestion}
                        onSelectQuestion={(id) => void selectQuestion(id)}
                      />
                    </span>
                  ) : null
                }
              />
            }
            queue={railVisible ? spineQueue : null}
            railWidth={rail.width}
            onRailWidthChange={rail.setWidth}
            inspector={
              draft ? (
                <Inspector
                  open={
                    inspectorOpen && (!inspectorModal || overlayStack.openSheet === "inspector")
                  }
                  modal={inspectorModal}
                  question={draft}
                  issues={selectedQuestionIssues}
                  onChange={handleChange}
                  onClose={closeInspector}
                  readOnly={collaborationReadOnly}
                />
              ) : undefined
            }
            banner={
              <>
                {recoverySurfaces}
                {navigationError ? (
                  <AuthoringFeedbackBanner
                    message={navigationError}
                    tone={classifyWorkspaceNotice(navigationError)}
                    role="alert"
                    testId="workspace-notice-banner"
                    onDismiss={() => setNavigationError(null)}
                  />
                ) : null}
                {wordVaultFeedback}
                {activityFeedback}
                {activeRaceNotice ? (
                  <div
                    className={`${coeditUiActive && publishedFrozen ? "hidden" : ""} border-b px-5 py-2 text-center text-xs font-semibold text-destructive`}
                  >
                    {activeRaceNotice}
                  </div>
                ) : null}
                {showLegacyDivergenceSurface && !noticeDismissed ? (
                  <RemoteUpdateNotice
                    remoteAuthorName={remoteAuthorName}
                    questionLabel={selectedQuestionLabel}
                    onReview={() => setConflictOpen(true)}
                    onDismiss={() => setNoticeDismissed(true)}
                    announce={false}
                  />
                ) : null}
                {workbookSummary || workbookUndo?.available ? (
                  <WorkbookImportUndoBanner
                    summary={workbookSummary}
                    issueCount={totalErrors}
                    canUndo={Boolean(workbookUndo?.available)}
                    busy={workbookUndoBusy}
                    onUndo={() => void handleWorkbookUndo()}
                    onReviewIssues={() => void openIssues()}
                    onDismiss={() => {
                      dismissWorkbookSummary();
                      withdrawWorkbookUndo();
                    }}
                  />
                ) : null}
                <CollaborationLiveRegion
                  // The route-level provider owns the single live region for the
                  // exam workspace. Keep this fallback for isolated legacy
                  // builder mounts and the existing prompt-only migration path.
                  enabled={coeditUiActive && !workspaceCollaboration}
                  participants={collaborationParticipants}
                  connectionPhase={coeditSession?.connectionPhase}
                  hasEstablishedConnection={coeditSession?.hasEstablishedConnection}
                  lifecyclePhase={
                    coeditSession?.lifecyclePhase ?? (publishedFrozen ? "frozen" : undefined)
                  }
                  saveStatus={coeditDisplayStatus}
                  recoveryIssue={
                    !coeditRecovery ||
                    coeditRecovery.published ||
                    coeditRoomCleanlyEnded(coeditRecovery)
                      ? null
                      : coeditRecovery.issue
                  }
                />
              </>
            }
          >
            {selectedModule && selectedSection ? (
              <QuestionCardStack
                module={selectedModule}
                sections={shell.sections}
                classroomPlan={classroomPlan}
                sectionTitle={selectedSection.title}
                selectedQuestionId={selectedExamQuestionId}
                isMutating={rowMutationBusy}
                showModuleSwitcher={!(railVisible && workspaceMode === "build")}
                onSelectModule={(moduleId) => void selectModule(moduleId)}
                onSelectQuestion={(questionId, field) => {
                  void selectQuestion(questionId).then((opened) => {
                    if (opened && field) requestField(field);
                  });
                }}
                onAddQuestion={() => void handleAddQuestion()}
                {...(compactViewport
                  ? { onOpenOutlineSheet: () => setQuestionListOpen(true) }
                  : {
                      outlineOpen: railVisible && workspaceMode === "build",
                      onToggleOutline: toggleOutline,
                    })}
                {...(effectiveCapabilities.presence
                  ? {
                      presenceSlot: (examQuestionId: string) => (
                        <QuestionPresenceBadge
                          occupants={occupantsOf(presence.occupants, examQuestionId)}
                        />
                      ),
                    }
                  : {})}
                activeCard={
                  renderableDraft ? (
                    <motion.div
                      key={selectedExamQuestionId}
                      initial={reduceMotion ? false : { opacity: 0.96 }}
                      animate={{ opacity: 1 }}
                      transition={spineMotion.question}
                    >
                      <SpineQuestionView
                        question={renderableDraft}
                        focusField={focusField}
                        onOpenSettings={openInspector}
                        isMutating={rowMutationBusy}
                        onRequestDelete={() => setDeleteTarget(selectedExamQuestionId)}
                        canMoveUp={selectedModuleIndex > 0}
                        canMoveDown={Boolean(
                          selectedModule &&
                          selectedModuleIndex < selectedModule.questions.length - 1
                        )}
                        onMove={(direction) => {
                          if (!selectedModule) return;
                          const expected = selectedModule.questions.map((q) => q.examQuestionId);
                          const next = [...expected];
                          const i = selectedModuleIndex,
                            j = i + direction;
                          const from = next[i],
                            to = next[j];
                          if (!from || !to) return;
                          next[i] = to;
                          next[j] = from;
                          void handleReorder(next, expected).catch(() => undefined);
                        }}
                        {...(selectedModuleIndex >= 0
                          ? { questionNumber: selectedModuleIndex + 1 }
                          : {})}
                        readOnly={collaborationReadOnly}
                        onOpenShortcutHelp={() => setShortcutHelpOpen(true)}
                        headerPresenceSlot={coeditHeaderPresenceSlot}
                        headerSaveSlot={coeditHeaderSaveSlot}
                        hideFooterSaveStatus={coeditUiActive}
                        saveStatus={combineSaveStatus(persistence.status, coeditSaveStatus)}
                        lastSavedAt={persistence.lastSavedAt}
                        issues={selectedQuestionIssues}
                        keepMetadataForNext={keepMetadataForNext}
                        onKeepMetadataForNextChange={setKeepMetadataForNext}
                        promptCollaboration={promptCollaboration}
                        {...(workspaceCollaboration
                          ? { fieldCollaboration: workspaceFieldCollaboration }
                          : {})}
                        {...(workspaceCollaboration
                          ? { onLocalRichChange: handleLocalRichChange }
                          : {})}
                        onChange={handleChange}
                        onSaveNow={() => void handleSaveNow()}
                        onSaveAndNext={() => void handleSaveAndNext()}
                        onRetrySave={handleRetrySave}
                        // One Review behavior for both save-cluster sites. The footer
                        // used to answer this click with a page message that told the
                        // author to reload and retype work the app was already
                        // holding, while the header opened the real surface.
                        onReviewConflict={openReview}
                        diverged={
                          showLegacyDivergenceSurface || Boolean(publishedFrozen && !coeditUiActive)
                        }
                        onDuplicate={() => void handleDuplicate()}
                        onDelete={() => handleDelete()}
                        onPreview={() => setPreviewOpen(true)}
                        onAddBelow={() => void handleAddQuestion()}
                        addBelowDisabledReason={addDisabledReason}
                        onIssueSelect={requestField}
                      />
                    </motion.div>
                  ) : selectedExamQuestionId && questionQuery.error ? (
                    <QuestionLoadError
                      error={questionQuery.error}
                      onRetry={() => void questionQuery.refetch()}
                    />
                  ) : selectedExamQuestionId && questionQuery.isPending ? (
                    // The skeleton means ONLY "the request has not answered": a 200 that
                    // the adoption rule declined is a named state above (held recovery,
                    // protected work, stale data) and must never be re-rendered as
                    // loading — that was the state machine hole that stranded a
                    // successful question behind an indefinite skeleton.
                    <EditorSkeleton />
                  ) : selectedExamQuestionId ? (
                    // Fail-safe for the impossible remainder — the query answered, but
                    // no rule above rendered it. A successful request can never be an
                    // indefinite skeleton, so this surfaces as an explicit retryable
                    // error instead.
                    <QuestionLoadError
                      error={
                        new Error(
                          "The question loaded successfully but could not be opened. Try again, or reopen it from the question list."
                        )
                      }
                      onRetry={() => void questionQuery.refetch()}
                    />
                  ) : null
                }
              />
            ) : null}
          </SpineLayout>
          {conflictOpen && (baseDocument || remoteDocument) ? (
            <ConflictResolver
              open={conflictOpen}
              base={baseDocument ?? remoteDocument!}
              local={draft ?? baseDocument ?? remoteDocument!}
              remote={remoteDocument ?? baseDocument!}
              classifications={classifications}
              remoteAuthorName={remoteAuthorName}
              deletedRemotely={Boolean(divergence?.deletedRemotely)}
              onUseLatest={(remote) => void handleUseLatest(remote)}
              onKeepEditing={() => {
                // Dismissing resolves nothing: stay diverged, keep the draft.
                setConflictOpen(false);
                setNoticeDismissed(true);
              }}
              onCopyLocal={() => void copyMyWork()}
              onClose={() => setConflictOpen(false)}
              openerRef={conflictOpenerRef}
            />
          ) : null}
          {selectedModule ? (
            <QuestionJumpPalette
              open={jumpPaletteOpen}
              questions={selectedModule.questions}
              selectedQuestionId={selectedExamQuestionId}
              commands={[
                {
                  id: "settings",
                  label: "Open question settings",
                  group: "Question",
                  onSelect: openInspector,
                  disabledReason: !draft ? "Select a question first" : undefined,
                },
                {
                  id: "duplicate",
                  label: "Duplicate question",
                  group: "Question",
                  onSelect: () => void handleDuplicate(),
                  disabledReason: rowMutationBusy
                    ? "Another operation is running"
                    : !draft
                      ? "Select a question first"
                      : selectedModule.questions.length >= selectedModule.targetQuestionCount
                        ? "Module is full"
                        : undefined,
                },
                {
                  id: "delete",
                  label: "Delete question",
                  group: "Question",
                  onSelect: () => setDeleteTarget(selectedExamQuestionId),
                  disabledReason: !draft
                    ? "Select a question first"
                    : rowMutationBusy
                      ? "Another operation is running"
                      : undefined,
                },
                ...([-1, 1] as const).map((direction) => ({
                  id: direction === -1 ? "up" : "down",
                  label: direction === -1 ? "Move question up" : "Move question down",
                  group: "Question" as const,
                  disabledReason: !draft
                    ? "Select a question first"
                    : rowMutationBusy
                      ? "Another operation is running"
                      : !selectedModule.questions[selectedModuleIndex + direction]
                        ? "Already at module boundary"
                        : undefined,
                  onSelect: () => {
                    const expected = selectedModule.questions.map((q) => q.examQuestionId),
                      next = [...expected],
                      i = selectedModuleIndex,
                      j = i + direction;
                    const from = next[i],
                      to = next[j];
                    if (!from || !to) return;
                    next[i] = to;
                    next[j] = from;
                    void handleReorder(next, expected).catch(() => undefined);
                  },
                })),
                {
                  id: "question-preview",
                  label: "Preview question",
                  group: "Question",
                  onSelect: () => setPreviewOpen(true),
                  disabledReason: !draft ? "Select a question first" : undefined,
                },
                {
                  id: "preview",
                  label: "Preview exam",
                  group: "Exam",
                  onSelect: () => goAfterFlush(`/sat/exams/${examId}/preview`),
                },
                {
                  id: "settings",
                  label: "Exam settings",
                  group: "Exam",
                  onSelect: () => goAfterFlush(examWorkspacePath(examId, "settings")),
                },
                {
                  id: "overview",
                  label: "Exam overview",
                  group: "Exam",
                  onSelect: () => setWorkspaceMode("overview"),
                },
                {
                  id: "issues",
                  label: "Review issues",
                  group: "Exam",
                  onSelect: () => void openIssues(),
                },
                {
                  id: "navigator",
                  label: "Open question navigator",
                  group: "View",
                  onSelect: () => {
                    setWorkspaceMode("build");
                    if (compactViewport) setQuestionListOpen(true);
                    else searchInputRef.current?.focus();
                  },
                },
                {
                  id: "help",
                  label: "Keyboard shortcuts",
                  group: "View",
                  onSelect: () => setShortcutHelpOpen(true),
                },
              ]}
              onSelect={(questionId) => {
                setJumpPaletteOpen(false);
                void selectQuestion(questionId);
              }}
              onClose={() => setJumpPaletteOpen(false)}
            />
          ) : null}
          <AuthoringConfirmDialog
            open={deleteTarget !== null}
            title="Delete this question?"
            description="This removes the selected question from its SAT module. Other questions are unchanged."
            confirmLabel="Delete question"
            destructive
            busy={rowMutationBusy}
            onCancel={() => setDeleteTarget(null)}
            onConfirm={() => {
              const target = deleteTarget;
              if (target)
                void handleDelete(target).then((ok) => {
                  if (ok) setDeleteTarget(null);
                });
            }}
          />
          <ShortcutHelpDialog open={shortcutHelpOpen} onClose={() => setShortcutHelpOpen(false)} />
          {compactViewport ? (
            <SpineQueueSheet
              open={questionListOpen}
              issuesMode={workspaceMode === "issues"}
              onOpenChange={setQuestionListOpen}
              onCaptureOpener={() => {
                if (document.activeElement instanceof HTMLElement) {
                  questionSheetFocusRef.current = document.activeElement;
                }
              }}
              onRestoreOpener={() => {
                const opener = questionSheetFocusRef.current;
                questionSheetFocusRef.current = null;
                restoreAuthoringFocus(opener);
              }}
            >
              {spineQueue}
            </SpineQueueSheet>
          ) : null}
          <SpinePreviewSheet
            open={previewOpen}
            question={draft}
            saveStatus={persistence.status}
            onOpenChange={(next) => {
              if (!next) setPreviewOpen(false);
            }}
            onCaptureOpener={() => {
              if (document.activeElement instanceof HTMLElement) {
                inspectorSheetFocusRef.current = document.activeElement;
              }
            }}
            onRestoreOpener={() => {
              const opener = inspectorSheetFocusRef.current;
              inspectorSheetFocusRef.current = null;
              restoreAuthoringFocus(opener);
            }}
          />
          <QuestionImportSheet
            open={importOpen}
            sectionKey={selectedSection?.sectionKey ?? "reading-writing"}
            remainingCapacity={importRemaining}
            {...(moduleDestinationLabel ? { destinationLabel: moduleDestinationLabel } : {})}
            isImporting={batchCreate.isPending}
            onClose={() => {
              if (!batchCreate.isPending) setImportOpen(false);
            }}
            onImport={handleModuleBatchImport}
          />
          {workbookBaseline ? (
            <SatWorkbookImportSheet
              open={workbookImportOpen}
              examId={examId}
              shell={workbookBaseline}
              existingQuestionCount={totalAuthored}
              onClose={closeWorkbookImport}
              onCommitted={handleWorkbookCommitted}
            />
          ) : null}
          {wordVaultSheet}
          <SampleExamLoadDialog
            open={sampleDialogOpen}
            busy={loadSampleExam.isPending}
            existingQuestionCount={totalAuthored}
            onCancel={() => {
              if (!loadSampleExam.isPending) setSampleDialogOpen(false);
            }}
            onConfirm={() => void handleLoadSampleExam()}
          />
          {settingsSheet}
        </div>
        {createRoomFlow}
      </>
    );
  }
}

function classifyWorkspaceNotice(message: string): "success" | "warning" | "danger" {
  if (
    /copied to the clipboard|added to the shared draft|device draft was discarded/i.test(message)
  ) {
    return "success";
  }
  if (/recovered unsaved changes/i.test(message)) {
    return "warning";
  }
  return "danger";
}

export function getShellProvider(shell: AssessmentAuthoringShell): string {
  return shell.providerKey;
}

function PublishedExamWorkspaceSurface({
  examId,
  examTitle,
  target,
  showResponses,
  canOpenDraft,
  onImportWordVault,
  draftOpen,
  roomButtonRef,
  onCreateSession,
  onNavigate,
}: {
  examId: string;
  examTitle: string;
  target: DeliveryTarget;
  showResponses: boolean;
  canOpenDraft: boolean;
  onImportWordVault: () => void;
  draftOpen: { isPending: boolean; error: unknown; open: () => void };
  roomButtonRef: { current: HTMLButtonElement | null };
  onCreateSession?: () => void;
  onNavigate: (path: string) => void;
}) {
  const versionLabel = `Version ${target.versionNumber}`;
  return (
    <div
      className="sat-product min-h-screen bg-au-canvas text-slate-950"
      data-sat-authoring-state="published-receipt"
    >
      <ExamWorkspaceHeader
        examTitle={examTitle}
        lifecycle={{
          label: "Ready to create rooms",
          detail: `Latest room exam: ${versionLabel}`,
          tone: "info",
          state: "published_current",
        }}
        activeTab={null}
        showResponses={showResponses}
        onSelectTab={(tab: ExamWorkspaceTab) => onNavigate(examWorkspacePath(examId, tab))}
        onBack={() => onNavigate(satListReturnTarget("/sat/exams").to)}
        onCreateSession={onCreateSession}
        onCreateSessionRef={roomButtonRef}
        importItems={
          canOpenDraft
            ? [
                {
                  id: "word-vault-import",
                  label: "Import vocabulary workbook…",
                  onSelect: onImportWordVault,
                },
              ]
            : []
        }
      />
      <main className="mx-auto flex w-full max-w-[1240px] flex-col gap-5 px-4 py-8 sm:px-6">
        <section
          className="authoring-surface max-w-2xl p-6 sm:p-8"
          aria-labelledby="published-receipt-title"
        >
          <p role="status" aria-live="polite" className="text-sm font-semibold text-green-800">
            Your exam is saved and ready for rooms.
          </p>
          <h2
            id="published-receipt-title"
            className="mt-2 text-xl font-semibold tracking-tight text-slate-950"
          >
            Create a room or continue editing
          </h2>
          <p className="mt-2 text-sm leading-6 text-slate-600">
            A new room uses your latest saved exam. Existing rooms keep the version they were
            created with (currently {versionLabel}).
          </p>
          {canOpenDraft ? (
            <button
              type="button"
              disabled={draftOpen.isPending}
              onClick={draftOpen.open}
              className="sat-btn sat-btn--secondary sat-press mt-5"
            >
              {draftOpen.isPending ? "Opening draft…" : "Edit exam"}
            </button>
          ) : null}
          {draftOpen.error ? (
            <p role="alert" className="mt-4 text-sm text-destructive">
              {toDraftOpenErrorInfo(draftOpen.error).message}
            </p>
          ) : null}
        </section>
      </main>
    </div>
  );
}
