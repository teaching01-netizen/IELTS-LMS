import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AssessmentAuthoringShell,
  AssessmentQuestionDetail,
  AssessmentQuestionSummary,
  QuestionRevision,
} from "../../contracts/assessment";

const harness = vi.hoisted(() => ({
  createRoomFlow: { nextInstance: 0, props: null as unknown },
  shellResult: {
    data: null as unknown,
    isLoading: false,
    error: null as unknown,
    refetch: vi.fn(),
  },
  details: {} as Record<string, AssessmentQuestionDetail>,
  useAuthoringShell: vi.fn(),
  useExamQuestion: vi.fn(),
  useQuestionAutosave: vi.fn(),
  useOptionalAuthSession: vi.fn(),
  useCreate: vi.fn(),
  useBatchCreate: vi.fn(),
  useDuplicate: vi.fn(),
  useReorder: vi.fn(),
  useBulk: vi.fn(),
  useValidation: vi.fn(),
  useLoadSample: vi.fn(),
  useReleaseReadiness: vi.fn(),
  useEnsureDraft: vi.fn(),
  ensureDraft: { mutate: vi.fn(), isPending: false, error: null as unknown },
  autosave: {
    status: "saved",
    lastSavedAt: null as Date | null,
    isOffline: false,
    hasPendingChanges: false,
    scheduleAutosave: vi.fn(),
    flushNow: vi.fn(),
    commitAndAdvance: vi.fn(),
    retry: vi.fn(),
  },
  mutations: {
    create: vi.fn(),
    batchCreate: vi.fn(),
    duplicate: vi.fn(),
    reorder: vi.fn(),
    bulk: vi.fn(),
    validate: vi.fn(),
    loadSample: vi.fn(),
  },
  api: {
    getSatWorkbookUndoState: vi.fn(),
    getShell: vi.fn(),
    getQuestion: vi.fn(),
    saveQuestionRevision: vi.fn(),
    deleteQuestion: vi.fn(),
  },
  example: { save: vi.fn() },
  wordVault: { status: vi.fn(), preview: vi.fn(), commit: vi.fn() },
}));

vi.mock("../../api/assessmentQueries", () => ({
  assessmentKeys: {
    shell: (examId: string) => ["assessment", examId, "shell"],
    release: (examId: string) => ["assessment", examId, "release"],
    readinessRoot: (examId: string) => ["assessment", examId, "readiness"],
    readiness: (examId: string, v: string, r: number) => ["assessment", examId, "readiness", v, r],
    question: (id: string) => ["assessment-question", id],
  },
  setReadyShell: vi.fn(),
  useAuthoringShell: (...args: unknown[]) =>
    (harness.useAuthoringShell as (...a: unknown[]) => unknown)(...args),
  useExamQuestion: (...args: unknown[]) =>
    (harness.useExamQuestion as (...a: unknown[]) => unknown)(...args),
  useCreateAssessmentQuestion: (...args: unknown[]) =>
    (harness.useCreate as (...a: unknown[]) => unknown)(...args),
  useBatchCreateAssessmentQuestions: (...args: unknown[]) =>
    (harness.useBatchCreate as (...a: unknown[]) => unknown)(...args),
  useDuplicateAssessmentQuestion: (...args: unknown[]) =>
    (harness.useDuplicate as (...a: unknown[]) => unknown)(...args),
  useReorderAssessmentQuestions: (...args: unknown[]) =>
    (harness.useReorder as (...a: unknown[]) => unknown)(...args),
  useBulkAssessmentQuestions: (...args: unknown[]) =>
    (harness.useBulk as (...a: unknown[]) => unknown)(...args),
  useAssessmentValidation: (...args: unknown[]) =>
    (harness.useValidation as (...a: unknown[]) => unknown)(...args),
  useAssessmentReleaseReadiness: (...args: unknown[]) =>
    (harness.useReleaseReadiness as (...a: unknown[]) => unknown)(...args),
  useClassroomPlan: () => ({ data: { plan: null }, isSuccess: true }),
  useLoadSatSampleExam: (...args: unknown[]) =>
    (harness.useLoadSample as (...a: unknown[]) => unknown)(...args),
  useEnsureDraftShell: (...args: unknown[]) =>
    (harness.useEnsureDraft as (...a: unknown[]) => unknown)(...args),
}));
vi.mock("../../api/assessmentAuthoringApi", () => ({ assessmentAuthoringApi: harness.api }));
vi.mock("../../api/scoreReportExampleApi", () => ({
  saveScoreReportExample: (...args: unknown[]) =>
    (harness.example.save as (...a: unknown[]) => unknown)(...args),
}));
vi.mock("../../api/wordVaultApi", () => ({ wordVaultApi: harness.wordVault }));
vi.mock("../../hooks/useQuestionAutosave", () => ({
  useQuestionAutosave: (...args: unknown[]) =>
    (harness.useQuestionAutosave as (...a: unknown[]) => unknown)(...args),
}));
vi.mock("../../../auth/api/authSession", () => ({
  useOptionalAuthSession: (...args: unknown[]) =>
    (harness.useOptionalAuthSession as (...a: unknown[]) => unknown)(...args),
}));
vi.mock("../../editor/richContent", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../editor/richContent")>();
  return {
    ...actual,
    hasStructuredContent: (c: { nodes?: unknown[] }) => Boolean(c?.nodes?.length),
    plainTextFromContent: (c: { nodes?: { text?: string }[] }) =>
      (c?.nodes ?? []).map((n) => n.text ?? "").join(" "),
    supportsFastPlainEditing: () => true,
  };
});
vi.mock("../../providers/sat/satProvider", () => ({ validateSatQuestion: () => [] }));
vi.mock("../../editor/FastQuestionComposer", () => ({
  FastQuestionComposer: ({ label }: { label: string }) => <input aria-label={label} />,
}));
vi.mock("../../editor/RichQuestionComposer", () => ({ SAT_CHOICE_COMPOSER_CAPABILITIES: {} }));
vi.mock("../../providers/sat/contentTemplates", () => ({
  createSatSupportingMaterial: (kind: string) => ({
    version: 2 as const,
    nodes: [],
    document: { type: "doc" as const, content: [{ type: "paragraph", text: kind }] },
  }),
}));
vi.mock("../settings/ExamSettingsSheet", () => ({
  ExamSettingsSheet: ({ onClose }: { onClose: () => void }) => (
    <div role="dialog" aria-label="Exam settings">
      <button type="button" onClick={onClose}>
        Close settings
      </button>
    </div>
  ),
}));
vi.mock("../publish/SatCreateRoomFlow", async () => {
  const React = await import("react");
  return {
    SatCreateRoomFlow: (props: { examId: string; onClose: () => void }) => {
      const [instance] = React.useState(() => ++harness.createRoomFlow.nextInstance);
      harness.createRoomFlow.props = props;
      return React.createElement(
        "div",
        { "data-testid": "sat-create-room-flow", "data-instance": instance },
        React.createElement("button", { type: "button", onClick: props.onClose }, "Close room flow")
      );
    },
  };
});
import { SAVE_CONFLICT_COPY } from "../../realtime/connectionCopy";
import { AuthoringWorkspace } from "../AuthoringWorkspace";

function structuredText(id: string, text: string) {
  return { version: 1 as const, nodes: [{ type: "paragraph" as const, id, text }] };
}
function emptyContent() {
  return { version: 1 as const, nodes: [] as { type: "paragraph"; id: string; text: string }[] };
}
function makeDraft(id: string, promptText: string): QuestionRevision {
  return {
    id,
    questionId: `q-${id}`,
    semanticRevision: 1,
    revision: 1,
    state: "draft",
    questionType: "single_choice",
    stimulus: emptyContent(),
    prompt: structuredText(`p-${id}`, promptText),
    answer: {
      kind: "single_choice" as const,
      options: ["A", "B", "C", "D"].map((o) => ({
        id: o,
        content: structuredText(`${o}-${id}`, o),
      })),
      correctOptionId: "A",
    },
    rationale: emptyContent(),
    metadata: {
      sectionKey: "reading-writing",
      domain: null,
      skill: null,
      difficulty: "medium",
      tags: [],
    },
    accessibility: { longDescription: null },
  };
}
function makeSummary(examQuestionId: string, promptPreview: string): AssessmentQuestionSummary {
  return {
    examQuestionId,
    questionId: `q-${examQuestionId}`,
    questionRevisionId: `rev-${examQuestionId}`,
    displayOrder: 0,
    questionType: "single_choice",
    semanticRevision: 1,
    revision: 1,
    promptPreview,
    answerKeyPreview: "A",
    domain: null,
    skill: null,
    difficulty: "medium",
    tags: [],
    hasStimulus: false,
    contentComplexity: "plain",
    readiness: { status: "ready", blockingIssueCount: 0, warningCount: 0 },
  };
}
function makeShell(): AssessmentAuthoringShell {
  return {
    examId: "exam-1",
    providerKey: "sat",
    versionId: "v-1",
    versionRevision: 3,
    sections: [
      {
        id: "sec-rw",
        sectionKey: "reading-writing",
        title: "Reading & Writing",
        displayOrder: 0,
        durationSeconds: 3840,
        breakAfterSeconds: 0,
        revision: 1,
        routingPolicy: null,
        modules: [
          {
            id: "mod-1",
            moduleKey: "rw-m1",
            title: "Module 1",
            displayOrder: 0,
            durationSeconds: 1920,
            targetQuestionCount: 3,
            adaptiveRole: "base",
            toolPolicy: {},
            revision: 1,
            questions: [makeSummary("eq-1", "First prompt"), makeSummary("eq-2", "Second prompt")],
          },
        ],
      },
    ],
  };
}

function setupDefaults() {
  window.localStorage.clear();
  const shell = makeShell();
  const first = makeDraft("rev-1", "First prompt");
  const second = makeDraft("rev-2", "Second prompt");
  const details: Record<string, AssessmentQuestionDetail> = {
    "eq-1": {
      examQuestionId: "eq-1",
      moduleId: "mod-1",
      moduleKey: "rw-m1",
      sectionKey: "reading-writing",
      displayOrder: 0,
      question: first,
    },
    "eq-2": {
      examQuestionId: "eq-2",
      moduleId: "mod-1",
      moduleKey: "rw-m1",
      sectionKey: "reading-writing",
      displayOrder: 1,
      question: second,
    },
  };
  harness.details = details;
  // The shell cache holds a lifecycle envelope: READY carries the shell.
  harness.shellResult = {
    data: { state: "READY", shell },
    isLoading: false,
    error: null,
    refetch: vi.fn(),
  };
  for (const fn of [
    harness.useAuthoringShell,
    harness.useExamQuestion,
    harness.useQuestionAutosave,
    harness.useOptionalAuthSession,
    harness.useCreate,
    harness.useBatchCreate,
    harness.useDuplicate,
    harness.useReorder,
    harness.useBulk,
    harness.useValidation,
    harness.useLoadSample,
    harness.useReleaseReadiness,
    harness.useEnsureDraft,
  ])
    (fn as { mockReset: () => void }).mockReset();
  for (const fn of Object.values(harness.mutations)) (fn as { mockReset: () => void }).mockReset();
  for (const fn of Object.values(harness.api)) (fn as { mockReset: () => void }).mockReset();
  (harness.example.save as { mockReset: () => void }).mockReset();
  harness.wordVault.status.mockReset().mockResolvedValue({
    draftId: "draft-1",
    draftCount: 0,
    publishedCount: 0,
    staleCount: 0,
    publishedVersions: [],
  });
  harness.wordVault.preview.mockReset();
  harness.wordVault.commit.mockReset();
  const autosave = harness.autosave;
  for (const fn of [
    autosave.scheduleAutosave,
    autosave.flushNow,
    autosave.commitAndAdvance,
    autosave.retry,
  ])
    (fn as { mockReset: () => void }).mockReset();
  autosave.status = "saved";
  autosave.lastSavedAt = null;
  autosave.isOffline = false;
  autosave.hasPendingChanges = false;
  (autosave.flushNow as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
    ok: true,
    isLatest: true,
  });
  (
    autosave.commitAndAdvance as unknown as { mockResolvedValue: (v: unknown) => void }
  ).mockResolvedValue({ ok: true, isLatest: true });
  (
    harness.useAuthoringShell as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => harness.shellResult);
  (
    harness.useExamQuestion as unknown as {
      mockImplementation: (f: (id: string | null) => unknown) => void;
    }
  ).mockImplementation((id: string | null) => {
    if (!id) return { data: undefined, error: null, refetch: vi.fn() };
    return { data: details[id], error: null, refetch: vi.fn() };
  });
  (
    harness.useQuestionAutosave as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => harness.autosave);
  (
    harness.useOptionalAuthSession as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ session: { user: { id: "staff-1" } } }));
  (
    harness.useCreate as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.create, isPending: false }));
  (
    harness.useBatchCreate as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.batchCreate, isPending: false }));
  (
    harness.useDuplicate as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.duplicate, isPending: false }));
  (
    harness.useReorder as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.reorder, isPending: false }));
  (
    harness.useBulk as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.bulk, isPending: false }));
  (
    harness.useValidation as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({
    mutateAsync: harness.mutations.validate,
    isPending: false,
    data: null,
  }));
  (
    harness.useLoadSample as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ mutateAsync: harness.mutations.loadSample, isPending: false }));
  (
    harness.useReleaseReadiness as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({ data: null, isPending: false }));
  harness.ensureDraft.mutate.mockReset();
  harness.ensureDraft.isPending = false;
  harness.ensureDraft.error = null;
  (
    harness.useEnsureDraft as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => ({
    ...harness.ensureDraft,
    mutateAsync: (...args: unknown[]) => Promise.resolve(args),
  }));
  (
    harness.mutations.validate as unknown as { mockResolvedValue: (v: unknown) => void }
  ).mockResolvedValue({ valid: true, errors: [], warnings: [] });
  (
    harness.api.getSatWorkbookUndoState as unknown as { mockResolvedValue: (v: unknown) => void }
  ).mockResolvedValue(null);
  (
    harness.api.getShell as unknown as { mockImplementation: (f: () => unknown) => void }
  ).mockImplementation(() => Promise.resolve(shell));
}

function workspaceTree(
  queryClient: QueryClient,
  canCreateSession = false,
  publishedTarget: {
    versionId: string;
    versionNumber: number;
    publishScope: "full" | "reading-writing" | "math";
  } | null = null
) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
        <LocationProbe />
        <AuthoringWorkspace
          examId="exam-1"
          examTitle="SAT Practice 1"
          chrome={{
            lifecycle: { label: "Editing", detail: null, tone: "draft" },
            showResponses: false,
            canCreateSession,
            publishedTarget,
          }}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function LocationProbe() {
  const location = useLocation();
  return (
    <output data-testid="location">
      {location.pathname}
      {location.search}
    </output>
  );
}

function renderWorkspaceClient() {
  return new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
}

function renderWorkspace() {
  const queryClient = renderWorkspaceClient();
  return render(workspaceTree(queryClient));
}

function renderRoutedWorkspace() {
  return render(
    <QueryClientProvider client={renderWorkspaceClient()}>
      <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
        <LocationProbe />
        <Routes>
          <Route
            path="/sat/exams/:examId"
            element={<AuthoringWorkspace examId="exam-1" examTitle="SAT Practice 1" />}
          />
          <Route path="/sat/exams/:examId/settings" element={<p>Settings destination</p>} />
          <Route path="/sat/exams/:examId/access" element={<p>Rooms destination</p>} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>
  );
}

function openOutline() {
  window.localStorage.setItem("sat-authoring-outline", "open");
}

describe("AuthoringWorkspace (spine-only)", () => {
  beforeEach(() => {
    setupDefaults();
    harness.createRoomFlow.nextInstance = 0;
  });

  it("hides excluded sections from the builder and validates only the exam scope", () => {
    const shell = makeShell();
    shell.sections.push({
      ...shell.sections[0]!,
      id: "sec-math",
      sectionKey: "math",
      title: "Math",
      modules: [],
    });
    harness.shellResult.data = { state: "READY", shell };
    openOutline();
    const client = renderWorkspaceClient();
    render(
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <AuthoringWorkspace
            examId="exam-1"
            examTitle="Reading only"
            sectionScope="reading-writing"
          />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(harness.useValidation).toHaveBeenLastCalledWith("exam-1", "reading-writing");
    expect(screen.queryByText("Math")).not.toBeInTheDocument();
    expect(screen.getAllByText("Reading & Writing").length).toBeGreaterThan(0);
  });

  it("keeps the open create-room flow mounted while the draft shell is sealed away", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    const queryClient = renderWorkspaceClient();
    const view = render(workspaceTree(queryClient, true));
    fireEvent.click(await screen.findByRole("button", { name: "Create room" }));
    const flow = await screen.findByTestId("sat-create-room-flow");
    const instance = flow.getAttribute("data-instance");
    expect(screen.queryByRole("button", { name: /publish/i })).not.toBeInTheDocument();

    // The server seals the working draft while creating the room.
    harness.shellResult = {
      ...harness.shellResult,
      data: { state: "NO_DRAFT", shell: null },
    };
    view.rerender(workspaceTree(queryClient, true));

    expect(await screen.findByRole("heading", { name: "No editable draft" })).toBeInTheDocument();
    expect(screen.getByTestId("sat-create-room-flow")).toHaveAttribute("data-instance", instance);
    expect(harness.createRoomFlow.nextInstance).toBe(1);
  });

  it("offers Create room, with no pinned version, for a saved exam that has no draft", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.shellResult = { ...harness.shellResult, data: { state: "NO_DRAFT", shell: null } };
    const queryClient = renderWorkspaceClient();
    render(
      workspaceTree(queryClient, true, {
        versionId: "published-9",
        versionNumber: 9,
        publishScope: "math",
      })
    );

    expect(
      await screen.findByRole("heading", { name: "Create a room or continue editing" })
    ).toBeInTheDocument();
    expect(screen.getByText("Your exam is saved and ready for rooms.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Create room" }));
    expect(await screen.findByTestId("sat-create-room-flow")).toBeInTheDocument();
    expect(harness.createRoomFlow.props).not.toHaveProperty("pinnedTarget");
    expect(harness.createRoomFlow.props).toMatchObject({ examId: "exam-1" });
    fireEvent.click(screen.getByRole("button", { name: "Close room flow" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit exam" }));
    expect(harness.ensureDraft.mutate).toHaveBeenCalledOnce();
  });

  it("keeps unsaved work exportable when publication removes the draft shell", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    const originalClipboard = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    try {
      const queryClient = renderWorkspaceClient();
      const view = render(workspaceTree(queryClient));
      await screen.findByLabelText("Question prompt");
      harness.autosave.hasPendingChanges = true;
      harness.autosave.status = "unsaved";
      harness.shellResult = { ...harness.shellResult, data: { state: "NO_DRAFT", shell: null } };
      view.rerender(workspaceTree(queryClient));

      fireEvent.click(await screen.findByRole("button", { name: "Copy my work" }));
      await waitFor(() => expect(writeText).toHaveBeenCalledOnce());
      const exported = JSON.parse(writeText.mock.calls[0]![0] as string);
      expect(exported.id).toBe("rev-1");
      expect(JSON.stringify(exported)).toContain("First prompt");
      expect(
        await screen.findByText("Your current question draft was copied to the clipboard.")
      ).toBeInTheDocument();
      expect(harness.autosave.flushNow).not.toHaveBeenCalled();
      expect(harness.api.saveQuestionRevision).not.toHaveBeenCalled();
    } finally {
      if (originalClipboard) Object.defineProperty(navigator, "clipboard", originalClipboard);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  it("renders the shared exam header, tabs, and the module's question cards", async () => {
    renderWorkspace();
    expect(await screen.findByRole("heading", { name: "SAT Practice 1" })).toBeInTheDocument();
    const tabs = screen.getByRole("navigation", { name: "Exam sections" });
    expect(within(tabs).getByRole("button", { name: "Questions" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(within(tabs).getByRole("button", { name: "Settings" })).toBeInTheDocument();
    // Responses is an admin-only tab: this session has no admin role.
    expect(within(tabs).queryByRole("button", { name: "Responses" })).not.toBeInTheDocument();
    expect(screen.getByTestId("exam-lifecycle")).toHaveTextContent("Editing");
    expect(screen.getByText(/2 of 3 questions/)).toBeInTheDocument();
    // One editor is mounted, in the active card; the other question is a summary.
    expect(screen.getByRole("region", { name: "Question 1, editing" })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /^Question 2\. .*Open to edit$/ })
    ).toBeInTheDocument();
    expect(screen.getAllByLabelText("Question prompt")).toHaveLength(1);
  });

  it("keeps the outline closed until asked, then shows the queue beside the cards", async () => {
    renderWorkspace();
    await screen.findByRole("heading", { name: "SAT Practice 1" });
    expect(
      screen.queryByRole("navigation", { name: "Question navigator" })
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Question outline" }));
    expect(screen.getByRole("navigation", { name: "Question navigator" })).toBeInTheDocument();
    expect(window.localStorage.getItem("sat-authoring-outline")).toBe("open");
  });

  it("opens another question by choosing its card", async () => {
    renderWorkspace();
    await screen.findByRole("region", { name: "Question 1, editing" });
    fireEvent.click(screen.getByRole("button", { name: /^Question 2\. /i }));
    expect(await screen.findByRole("region", { name: "Question 2, editing" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Question 1\. /i })).toBeInTheDocument();
  });

  it("offers one Import menu with every import path for authors", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    expect(
      screen.getByRole("menuitem", { name: /Add questions to this module/ })
    ).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Import Excel workbook/ })).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: /Import vocabulary workbook/ })
    ).toBeInTheDocument();
  });

  it("opens the Word Vault importer from the Import menu, beside the exam workbook", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    expect(
      await screen.findByRole("dialog", { name: "Import Vocabulary Excel" })
    ).toBeInTheDocument();
    expect(screen.getByText(/\.xlsx up to 2 MB/)).toBeInTheDocument();
    // A draft-only exam has no version to choose, so the target control is absent
    // rather than a one-option select that implies a choice.
    expect(screen.queryByRole("combobox", { name: "Exam version" })).not.toBeInTheDocument();
  });

  it("defaults to the current published version while still offering the draft", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.wordVault.status.mockResolvedValue({
      draftId: "draft-1",
      draftCount: 0,
      publishedCount: 1,
      staleCount: 0,
      publishedVersions: [
        { id: "published-2", number: 2 },
        { id: "published-1", number: 1 },
      ],
    });
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    const dialog = await screen.findByRole("dialog", { name: "Import Vocabulary Excel" });
    expect(within(dialog).getByRole("combobox", { name: "Exam version" })).toHaveValue(
      "published-2"
    );
    expect(within(dialog).getByRole("option", { name: "Editable draft" })).toBeInTheDocument();
  });

  it("replaces the published vault through the authoring menu without opening a draft", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.shellResult.data = { state: "NO_DRAFT", shell: null };
    harness.wordVault.status.mockResolvedValue({
      draftId: "",
      draftCount: 0,
      publishedCount: 1,
      staleCount: 0,
      publishedVersions: [{ id: "published-1", number: 1 }],
    });
    const preview = {
      draftId: "",
      versionId: "published-1",
      revision: 4,
      digest: "workbook-hash",
      before: 1,
      entries: [],
      impact: [],
      issues: [],
    };
    harness.wordVault.preview.mockResolvedValue(preview);
    harness.wordVault.commit.mockResolvedValue({
      draftId: "",
      versionId: "published-1",
      revision: 4,
      count: 0,
    });
    render(
      workspaceTree(renderWorkspaceClient(), true, {
        versionId: "published-1",
        versionNumber: 1,
        publishScope: "full",
      })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    const dialog = await screen.findByRole("dialog", { name: "Import Vocabulary Excel" });
    expect(within(dialog).getByRole("combobox", { name: "Exam version" })).toBeInTheDocument();
    // No draft exists, so "Editable draft" must not be offered as a target.
    expect(
      within(dialog).queryByRole("option", { name: "Editable draft" })
    ).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Choose vocabulary workbook"), {
      target: { files: [new File(["xlsx"], "vocabulary.xlsx")] },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Remove all words" }));
    expect(await screen.findByText(/Version 1 updated/)).toBeInTheDocument();
    expect(harness.wordVault.preview).toHaveBeenCalledWith(
      "exam-1",
      expect.any(File),
      "published-1"
    );
    expect(harness.wordVault.commit).toHaveBeenCalledWith(
      "exam-1",
      expect.any(File),
      preview,
      expect.any(String)
    );
    expect(harness.ensureDraft.mutate).not.toHaveBeenCalled();
  });

  it("drops the checked workbook when the target version changes", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.wordVault.status.mockResolvedValue({
      draftId: "draft-1",
      draftCount: 0,
      publishedCount: 2,
      staleCount: 0,
      publishedVersions: [
        { id: "published-2", number: 2 },
        { id: "published-1", number: 1 },
      ],
    });
    harness.wordVault.preview.mockResolvedValue({
      draftId: "",
      versionId: "published-2",
      revision: 4,
      digest: "printed-digest",
      before: 0,
      impact: [],
      issues: [],
      entries: [
        {
          moduleKey: "rw-m1",
          module: "Reading & Writing · Module 1",
          question: 1,
          word: "adapt",
          thai: "ปรับตัว",
          definition: "To adjust.",
          example: "They adapt.",
        },
      ],
    });
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    const dialog = await screen.findByRole("dialog", { name: "Import Vocabulary Excel" });
    fireEvent.change(within(dialog).getByLabelText("Choose vocabulary workbook"), {
      target: { files: [new File(["xlsx"], "vocabulary.xlsx")] },
    });
    expect(
      await within(dialog).findByRole("heading", { name: "Review vocabulary" })
    ).toBeInTheDocument();

    fireEvent.change(within(dialog).getByRole("combobox", { name: "Exam version" }), {
      target: { value: "" },
    });

    expect(
      within(dialog).queryByRole("heading", { name: "Review vocabulary" })
    ).not.toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /Import 1 word|Replace Word Vault/ })
    ).not.toBeInTheDocument();
    expect(within(dialog).getByText("Upload workbook")).toBeInTheDocument();
    expect(within(dialog).getByText(/appears after the exam is published/)).toBeInTheDocument();
  });

  it("blocks the commit when the target version rejects a question reference", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.wordVault.status.mockResolvedValue({
      draftId: "",
      draftCount: 0,
      publishedCount: 1,
      staleCount: 0,
      publishedVersions: [{ id: "published-1", number: 1 }],
    });
    harness.wordVault.preview.mockResolvedValue({
      draftId: "",
      versionId: "published-1",
      revision: 4,
      digest: "printed-digest",
      before: 0,
      impact: [],
      entries: [
        {
          moduleKey: "rw-m1",
          module: "Reading & Writing · Module 1",
          question: 25,
          word: "adapt",
          thai: "ปรับตัว",
          definition: "To adjust.",
          example: "They adapt.",
        },
      ],
      issues: [
        {
          row: 2,
          column: "B",
          message:
            "Question 25 is missing from the selected version. Valid numbers for this module are 1–20.",
        },
      ],
    });
    render(
      workspaceTree(renderWorkspaceClient(), true, {
        versionId: "published-1",
        versionNumber: 1,
        publishScope: "full",
      })
    );
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    const dialog = await screen.findByRole("dialog", { name: "Import Vocabulary Excel" });
    fireEvent.change(within(dialog).getByLabelText("Choose vocabulary workbook"), {
      target: { files: [new File(["xlsx"], "vocabulary.xlsx")] },
    });

    expect(
      await within(dialog).findByRole("heading", { name: "Workbook needs attention" })
    ).toBeInTheDocument();
    expect(within(dialog).getByText("Vocabulary · B2")).toBeInTheDocument();
    expect(within(dialog).getByText(/Valid numbers for this module are 1–20/)).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("button", { name: /Import 1 word|Replace Word Vault/ })
    ).not.toBeInTheDocument();
    expect(harness.wordVault.preview).toHaveBeenCalledWith(
      "exam-1",
      expect.any(File),
      "published-1"
    );
    expect(harness.wordVault.commit).not.toHaveBeenCalled();
  });

  it("keeps the importer shut while an unsaved question cannot be flushed", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.autosave.status = "unsaved";
    harness.autosave.hasPendingChanges = true;
    (
      harness.autosave.flushNow as unknown as { mockResolvedValue: (value: unknown) => void }
    ).mockResolvedValue({ ok: false, isLatest: true });
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));

    await waitFor(() => expect(harness.autosave.flushNow).toHaveBeenCalled());
    expect(
      screen.queryByRole("dialog", { name: "Import Vocabulary Excel" })
    ).not.toBeInTheDocument();
    expect(harness.wordVault.status).not.toHaveBeenCalled();
  });

  it("tells the author when a published fix also reaches the open draft", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    harness.wordVault.status.mockResolvedValue({
      draftId: "draft-1",
      draftCount: 1,
      publishedCount: 1,
      staleCount: 0,
      publishedVersions: [{ id: "published-1", number: 1 }],
    });
    harness.wordVault.preview.mockResolvedValue({
      draftId: "",
      versionId: "published-1",
      revision: 4,
      digest: "workbook-hash",
      before: 1,
      entries: [],
      impact: [],
      issues: [],
    });
    // The server carried the replacement into the untouched draft and moved
    // its revision, so the notice has to say so.
    harness.wordVault.commit.mockResolvedValue({
      draftId: "",
      versionId: "published-1",
      revision: 4,
      count: 0,
      draftUpdated: true,
    });
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Import vocabulary workbook/ }));
    const dialog = await screen.findByRole("dialog", { name: "Import Vocabulary Excel" });
    fireEvent.change(within(dialog).getByLabelText("Choose vocabulary workbook"), {
      target: { files: [new File(["xlsx"], "vocabulary.xlsx")] },
    });
    fireEvent.click(await within(dialog).findByRole("button", { name: "Remove all words" }));

    expect(
      await screen.findByText(/Version 1 updated\. Your draft now carries the same words\./)
    ).toBeInTheDocument();
  });

  it("keeps the vocabulary import out of non-SAT exams", async () => {
    const shell = makeShell();
    shell.providerKey = "ielts";
    harness.shellResult.data = { state: "READY", shell };
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Import" }));
    expect(screen.getByRole("menuitem", { name: /Import Excel workbook/ })).toBeInTheDocument();
    expect(
      screen.queryByRole("menuitem", { name: /Import vocabulary workbook/ })
    ).not.toBeInTheDocument();
  });

  it("hides Import from roles that cannot edit", async () => {
    renderWorkspace();
    await screen.findByRole("heading", { name: "SAT Practice 1" });
    expect(screen.queryByRole("button", { name: "Import" })).not.toBeInTheDocument();
  });

  it("downloads the score report example from the Questions header and confirms completion", async () => {
    harness.useOptionalAuthSession.mockImplementation(() => ({
      session: { user: { id: "staff-1", role: "builder" } },
    }));
    (
      harness.example.save as unknown as { mockResolvedValue: (value: unknown) => void }
    ).mockResolvedValue(undefined);
    renderWorkspace();
    fireEvent.click(await screen.findByRole("button", { name: "Download score report example" }));
    await waitFor(() => expect(harness.example.save).toHaveBeenCalledWith("exam-1"));
    expect(await screen.findByText("Score report example PDF downloaded.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByText("Score report example PDF downloaded.")).not.toBeInTheDocument();
  });

  it("adds a question after the active one with an order-protected placement", async () => {
    harness.mutations.create.mockResolvedValue({
      examQuestionId: "eq-3",
      question: makeDraft("rev-3", ""),
    });
    harness.mutations.reorder.mockResolvedValue(undefined);
    renderWorkspace();
    await screen.findByRole("region", { name: "Question 1, editing" });
    fireEvent.click(screen.getByRole("button", { name: "Add question below" }));
    await waitFor(() => expect(harness.mutations.create).toHaveBeenCalledWith("mod-1"));
    // eq-1 is first of two: the new row lands at index 1, so the order write is
    // protected by the exact order the server held plus the appended row.
    await waitFor(() =>
      expect(harness.mutations.reorder).toHaveBeenCalledWith({
        moduleId: "mod-1",
        request: {
          questionIds: ["eq-1", "eq-3", "eq-2"],
          expectedQuestionIds: ["eq-1", "eq-2", "eq-3"],
        },
      })
    );
  });

  it("keeps the exam-level actions reachable in the header", async () => {
    renderWorkspace();
    await screen.findByRole("heading", { name: "SAT Practice 1" });
    expect(screen.getByRole("button", { name: "More exam actions" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Preview exam" })).toBeInTheDocument();
    // The breadcrumb leads back to the library the author came from.
    expect(
      within(screen.getByRole("navigation", { name: "Breadcrumb" })).getByRole("link", {
        name: "Exams",
      })
    ).toBeInTheDocument();
    // Sessions (student access, check-in and running) live under their own tab, not a header button.
    expect(screen.queryByRole("button", { name: /^student access$/i })).not.toBeInTheDocument();
    expect(
      within(screen.getByRole("navigation", { name: "Exam sections" })).getByRole("button", {
        name: "Rooms",
      })
    ).toBeInTheDocument();
    // Creating a room needs no prior publication; only staff who may create rooms see the action.
    expect(screen.queryByRole("button", { name: "Create room" })).not.toBeInTheDocument();
    // There is no publish action anywhere in the SAT header.
    expect(screen.queryByRole("button", { name: /publish/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Authoring view" })).not.toBeInTheDocument();
  });

  it("acknowledges Settings on the click frame while a required save is still pending", async () => {
    harness.autosave.status = "unsaved";
    let finishSave!: (value: { ok: boolean; isLatest: boolean }) => void;
    harness.autosave.flushNow.mockImplementation(
      () =>
        new Promise((resolve) => {
          finishSave = resolve;
        })
    );
    renderRoutedWorkspace();
    await screen.findByRole("region", { name: "Question 1, editing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getByRole("button", { name: "Settings" })).toHaveAttribute("aria-busy", "true");
    expect(
      within(screen.getByTestId("exam-workspace-header")).getByRole("status")
    ).toHaveTextContent("Opening Settings…");
    expect(screen.getByTestId("location")).toHaveTextContent("/sat/exams/exam-1");
    expect(screen.queryByText("Settings destination")).not.toBeInTheDocument();
    await act(async () => {
      finishSave({ ok: true, isLatest: true });
    });
    expect(await screen.findByText("Settings destination")).toBeInTheDocument();
  });

  it("restores the current tab when saving refuses the requested move", async () => {
    harness.autosave.status = "error";
    harness.autosave.flushNow.mockResolvedValue({ ok: false, isLatest: true });
    renderRoutedWorkspace();
    await screen.findByRole("region", { name: "Question 1, editing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Settings" })).not.toHaveAttribute("aria-busy")
    );
    expect(screen.getByRole("button", { name: "Questions" })).toHaveAttribute(
      "aria-current",
      "page"
    );
    expect(screen.queryByText("Settings destination")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("does not commit an older tab request while the latest request is still confirming", async () => {
    harness.autosave.status = "unsaved";
    let first!: (value: { ok: boolean; isLatest: boolean }) => void;
    let second!: (value: { ok: boolean; isLatest: boolean }) => void;
    harness.autosave.flushNow
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            first = resolve;
          })
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            second = resolve;
          })
      );
    renderRoutedWorkspace();
    await screen.findByRole("region", { name: "Question 1, editing" });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("button", { name: "Rooms" }));
    expect(screen.getByRole("button", { name: "Rooms" })).toHaveAttribute("aria-busy", "true");
    await act(async () => {
      first({ ok: true, isLatest: true });
    });
    expect(screen.queryByText("Settings destination")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Rooms" })).toHaveAttribute("aria-busy", "true");
    expect(screen.getByTestId("location").textContent).toBe("/sat/exams/exam-1");
    await act(async () => {
      second({ ok: true, isLatest: true });
    });
    expect(await screen.findByText("Rooms destination")).toBeInTheDocument();
  });

  it("edits settings in place from Quick settings, while the Settings tab is a real page", async () => {
    render(
      <QueryClientProvider client={renderWorkspaceClient()}>
        <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
          <Routes>
            <Route
              path="/sat/exams/:examId"
              element={<AuthoringWorkspace examId="exam-1" examTitle="SAT Practice 1" />}
            />
            <Route path="/sat/exams/:examId/settings" element={<p>Settings page</p>} />
          </Routes>
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByRole("region", { name: "Question 1, editing" });
    expect(screen.queryByRole("button", { name: "Quick settings" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "More exam actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Quick settings" }));
    expect(await screen.findByRole("dialog", { name: "Exam settings" })).toBeInTheDocument();
    // The sheet sits over the cards: the author stays on Questions with their question open.
    const tabs = within(screen.getByRole("navigation", { name: "Exam sections" }));
    expect(tabs.getByRole("button", { name: "Questions" })).toHaveAttribute("aria-current", "page");
    expect(screen.getByRole("region", { name: "Question 1, editing" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    expect(screen.queryByRole("dialog", { name: "Exam settings" })).not.toBeInTheDocument();
    fireEvent.click(tabs.getByRole("button", { name: "Settings" }));
    expect(await screen.findByText("Settings page")).toBeInTheDocument();
  });

  it("duplicates the explicit noncurrent row after exactly one dirty-draft flush", async () => {
    harness.autosave.status = "unsaved";
    harness.mutations.duplicate.mockResolvedValue({
      examQuestionId: "eq-3",
      question: makeDraft("rev-3", "Copy"),
    });
    openOutline();
    renderWorkspace();
    await screen.findByRole("heading", { name: "Question 1" });
    fireEvent.click(screen.getByRole("button", { name: "Question 2 actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(harness.mutations.duplicate).toHaveBeenCalledOnce());
    expect(harness.autosave.flushNow).toHaveBeenCalledOnce();
    expect(harness.mutations.duplicate).toHaveBeenCalledWith(
      expect.objectContaining({
        examQuestionId: "eq-2",
        request: expect.objectContaining({
          insertAfterExamQuestionId: "eq-2",
          operationKey: expect.any(String),
        }),
      })
    );
  });
  it("confirms deletion of another row without changing the active draft", async () => {
    harness.api.deleteQuestion.mockResolvedValue(undefined);
    openOutline();
    renderWorkspace();
    await screen.findByRole("heading", { name: "Question 1" });
    fireEvent.click(screen.getByRole("button", { name: "Question 2 actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(harness.api.deleteQuestion).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete question" })
    );
    await waitFor(() => expect(harness.api.deleteQuestion).toHaveBeenCalledWith("eq-2"));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(screen.getByRole("heading", { name: "Question 1" })).toBeInTheDocument();
  });
  it("stops row mutations when the dirty draft cannot flush", async () => {
    harness.autosave.status = "error";
    harness.autosave.flushNow.mockResolvedValue({ ok: false, isLatest: true });
    openOutline();
    renderWorkspace();
    await screen.findByRole("heading", { name: "Question 1" });
    fireEvent.click(screen.getByRole("button", { name: "Question 2 actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Duplicate" }));
    await waitFor(() => expect(harness.autosave.flushNow).toHaveBeenCalledOnce());
    expect(harness.mutations.duplicate).not.toHaveBeenCalled();
  });
  it("keeps save inside editors and gives Shift+S precedence outside editors", async () => {
    renderWorkspace();
    const prompt = await screen.findByLabelText("Question prompt");
    fireEvent.keyDown(prompt, { key: "s", ctrlKey: true });
    await waitFor(() => expect(harness.autosave.flushNow).toHaveBeenCalledOnce());
    fireEvent.keyDown(document.body, { key: "S", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("region", { name: "Question inspector" })).toBeInTheDocument();
    expect(harness.autosave.flushNow).toHaveBeenCalledOnce();
  });
  it("guards settings shortcut in text and exposes command actions with Ctrl+K", async () => {
    renderWorkspace();
    const prompt = await screen.findByLabelText("Question prompt");
    fireEvent.keyDown(prompt, { key: "S", ctrlKey: true, shiftKey: true });
    expect(screen.queryByRole("region", { name: "Question inspector" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "k", ctrlKey: true });
    expect(screen.getByRole("option", { name: /Open question settings/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /Open question settings/ }));
    expect(screen.getByRole("region", { name: "Question inspector" })).toBeInTheDocument();
  });
  it("opens the student preview sheet from the spine question view", async () => {
    renderWorkspace();
    await screen.findByRole("heading", { name: "SAT Practice 1" });
    fireEvent.click(await screen.findByRole("button", { name: "Question actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Preview question" }));
    expect(await screen.findByText(/includes unsaved edits|saved draft/i)).toBeInTheDocument();
  });
});

/**
 * Phase 05 parity: the fence (HTTP 409) and the socket event are the same
 * product condition, so they must reach the same surface with the same words.
 * These run with EVERY capability OFF (the harness leaves the VITE kill
 * switches unset), which is exactly the degraded case that used to strand the
 * author on "reload the latest version, then reapply your changes".
 */
describe("AuthoringWorkspace conflict routing without a socket", () => {
  beforeEach(() => {
    setupDefaults();
  });

  function tree() {
    return (
      <QueryClientProvider
        client={
          new QueryClient({
            defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
          })
        }
      >
        <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
          <AuthoringWorkspace examId="exam-1" examTitle="SAT Practice 1" />
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  it("turns a fenced write into divergence and opens Review", async () => {
    const attempted = harness.details["eq-1"]!.question;
    harness.autosave.status = "conflict";
    harness.autosave.hasPendingChanges = true;
    // The fence is the only signal: HTTP is authoritative, so the newer
    // revision is learned by fetching, never by arithmetic on the error.
    harness.api.getQuestion.mockResolvedValue({
      ...harness.details["eq-1"],
      question: { ...attempted, revision: attempted.revision + 1 },
    });

    renderWorkspace();
    await screen.findByRole("heading", { name: "SAT Practice 1" });
    await waitFor(() => expect(harness.api.getQuestion).toHaveBeenCalledWith("eq-1"));
    expect(await screen.findByTestId("conflict-resolver")).toBeInTheDocument();
    // Diverged, not failed: the notice carries the calm wording and the
    // mandatory promise that the local work is safe.
    expect(await screen.findByTestId("remote-update-notice")).toBeInTheDocument();
    expect(screen.getByTestId("remote-update-notice")).toHaveTextContent(/new changes available/i);
  });

  it("speaks one conflict vocabulary in the header and the footer", async () => {
    harness.autosave.status = "conflict";
    harness.autosave.hasPendingChanges = true;
    // The server is NOT ahead, so nothing is routed: this is purely about the
    // two save-cluster sites agreeing with each other.
    harness.api.getQuestion.mockResolvedValue({ ...harness.details["eq-1"] });

    renderWorkspace();
    // The save area only exists once a draft is open (the header slot and the
    // spine footer both render from it).
    await screen.findByLabelText("Question prompt");
    const reviews = await screen.findAllByRole("button", { name: /review changes/i });
    expect(reviews).toHaveLength(2);
    // Both sites derive from the same copy module: they say exactly the same
    // thing. The footer used to speak its own dialect and tell the author to
    // reload and retype work the app was already holding.
    const titles = reviews.map((button) => button.getAttribute("title"));
    expect(new Set(titles).size).toBe(1);
    expect(titles[0]).toBe(`${SAVE_CONFLICT_COPY.fenced} ${SAVE_CONFLICT_COPY.keptOnDevice}`);
    expect(document.body.textContent ?? "").not.toMatch(/reload the latest version/i);

    // Both sites open the SAME surface, including the footer directly under the
    // editor — the one the author actually reads while typing.
    fireEvent.click(reviews[reviews.length - 1]!);
    expect(await screen.findByTestId("conflict-resolver")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByTestId("conflict-resolver")).not.toBeInTheDocument();
    fireEvent.click(reviews[0]!);
    expect(await screen.findByTestId("conflict-resolver")).toBeInTheDocument();
  });

  /**
   * What the editor would actually send: the draft, never the query cache. Each
   * case gets its own render so no divergence history leaks between them.
   */
  async function flushDraftPromptAfterRefetch(args: {
    dirty: boolean;
    text: string;
  }): Promise<string> {
    const view = render(tree());
    await screen.findByLabelText("Question prompt");
    harness.autosave.hasPendingChanges = args.dirty;
    harness.details["eq-1"] = {
      ...harness.details["eq-1"]!,
      question: { ...makeDraft("rev-1", args.text), revision: 2 },
    };
    view.rerender(tree());
    const prompt = await screen.findByLabelText("Question prompt");
    fireEvent.keyDown(prompt, { key: "s", ctrlKey: true });
    await waitFor(() => expect(harness.autosave.flushNow).toHaveBeenCalledOnce());
    const payload = (harness.autosave.flushNow as { mock: { calls: unknown[][] } }).mock
      .calls[0]![0] as { prompt: { nodes: { text?: string }[] } };
    return payload.prompt.nodes.map((node) => node.text ?? "").join(" ");
  }

  it("never replaces a DIRTY editor from a refetch", async () => {
    // Otherwise the very fetch that reveals a newer revision discards the draft
    // the notice beside it promises to keep, and the device copy becomes the
    // only survivor — which resurfaces as "recovered unsaved changes" on the
    // next reload, exactly what this surface exists to prevent.
    expect(
      await flushDraftPromptAfterRefetch({ dirty: true, text: "Rewritten on the server" })
    ).toBe("First prompt");
  });

  it("still replaces a CLEAN editor from a refetch", async () => {
    // The guard protects local work; it must not freeze the freshness path.
    expect(
      await flushDraftPromptAfterRefetch({ dirty: false, text: "Rewritten on the server" })
    ).toBe("Rewritten on the server");
  });

  it("reports a recovered device draft as a device fact, never as a conflict", async () => {
    renderWorkspace();
    await screen.findByLabelText("Question prompt");
    // The LAST call, not the first: each render passes a fresh options object,
    // and only the current one closes over a selected question.
    const calls = (harness.useQuestionAutosave as { mock: { calls: unknown[][] } }).mock.calls;
    const options = calls[calls.length - 1]![0] as {
      onRecover: (revision: QuestionRevision) => void;
    };
    act(() => {
      options.onRecover(makeDraft("rev-1", "Typed while offline"));
    });
    const banner = await screen.findByRole("alert");
    expect(banner).toHaveTextContent(/recovered unsaved changes from this device/i);
    expect(banner).toHaveTextContent(/not saved on the server yet/i);
    expect(banner.textContent ?? "").not.toMatch(/another author|reload/i);
  });
});

/**
 * The question-load state machine.
 *
 * WHY THIS FILE EXISTS (this describe, specifically)
 * --------------------------------------------------
 * The editor rendered from the open draft, and the draft was installed by an
 * adoption rule that answered with a bare boolean — so a 200 that was declined
 * (recovery held, local work protected, stale payload) was indistinguishable
 * from a request still in flight, and the loading skeleton meant two things.
 * The second meaning — "the question arrived and was dropped" — is the state
 * machine hole that stranded a successful question behind an indefinite
 * skeleton. The invariant these tests pin: the skeleton renders ONLY while the
 * question query has not answered; a 200 always lands on a surface.
 */
describe("AuthoringWorkspace question load state machine", () => {
  beforeEach(() => {
    setupDefaults();
  });

  async function renderAndAnswer(): Promise<ReturnType<typeof renderWorkspace>> {
    const view = renderWorkspace();
    await screen.findByLabelText("Question prompt");
    return view;
  }

  it("renders the editor from a successful question response", async () => {
    await renderAndAnswer();
    expect(screen.queryByTestId("editor-skeleton")).not.toBeInTheDocument();
    expect(screen.queryByRole("alert", { name: "Question could not be loaded" })).toBeNull();
  });

  it("renders the skeleton only while the question query has not answered", async () => {
    // The real query is pending until it answers; the mock must say so.
    (
      harness.useExamQuestion as unknown as {
        mockImplementation: (f: (id: string | null) => unknown) => void;
      }
    ).mockImplementation((id: string | null) => {
      if (!id) return { data: undefined, error: null, isPending: false, refetch: vi.fn() };
      const detail = harness.details[id];
      return detail
        ? { data: detail, error: null, isPending: false, refetch: vi.fn() }
        : { data: undefined, error: null, isPending: true, refetch: vi.fn() };
    });
    // The query is genuinely pending: no detail exists yet.
    harness.details = {};
    const client = renderWorkspaceClient();
    const view = render(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
          <AuthoringWorkspace examId="exam-1" examTitle="SAT Practice 1" />
        </MemoryRouter>
      </QueryClientProvider>
    );
    expect(await screen.findByTestId("editor-skeleton")).toBeInTheDocument();

    // The request answers, and the skeleton gives way to the editor.
    harness.details = {
      "eq-1": {
        examQuestionId: "eq-1",
        moduleId: "mod-1",
        moduleKey: "rw-m1",
        sectionKey: "reading-writing",
        displayOrder: 0,
        question: makeDraft("rev-1", "First prompt"),
      },
    };
    view.rerender(
      <QueryClientProvider client={client}>
        <MemoryRouter initialEntries={["/sat/exams/exam-1"]}>
          <AuthoringWorkspace examId="exam-1" examTitle="SAT Practice 1" />
        </MemoryRouter>
      </QueryClientProvider>
    );
    await screen.findByLabelText("Question prompt");
    expect(screen.queryByTestId("editor-skeleton")).not.toBeInTheDocument();
  });

  it("surfaces a failed request as a retryable load error", async () => {
    (
      harness.useExamQuestion as unknown as {
        mockImplementation: (f: (id: string | null) => unknown) => void;
      }
    ).mockImplementation((id: string | null) =>
      id
        ? {
            data: undefined,
            error: new Error("The service refused the request"),
            isPending: false,
            refetch: vi.fn(),
          }
        : { data: undefined, error: null, isPending: false, refetch: vi.fn() }
    );
    renderWorkspace();
    await screen.findByRole("heading", { name: "Question could not be loaded" });
    const alert = screen
      .getAllByRole("alert")
      .find((node) => node.textContent?.includes("The service refused the request"));
    expect(alert).toBeDefined();
    expect(screen.getByRole("button", { name: "Retry question" })).toBeInTheDocument();
    expect(screen.queryByTestId("editor-skeleton")).not.toBeInTheDocument();
  });

  it("never leaves a successful response in the skeleton, even when it cannot be adopted", async () => {
    // The stale-payload shape: the queue named eq-1, but the answer describes
    // eq-2. The adoption rule must decline it ("stale-selection") — and the
    // workspace must then surface that fact, not sit on an unexplained
    // skeleton forever as it used to.
    harness.details["eq-1"] = harness.details["eq-2"];
    renderWorkspace();

    await screen.findByRole("heading", { name: "Question could not be loaded" });
    const alert = screen
      .getAllByRole("alert")
      .find((node) =>
        node.textContent?.includes(
          "The question loaded successfully but could not be opened. Try again, or reopen it from the question list."
        )
      );
    expect(alert).toBeDefined();
    expect(screen.queryByTestId("editor-skeleton")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Question prompt")).toBeNull();
    expect(screen.getByRole("button", { name: "Retry question" })).toBeInTheDocument();
  });
});
