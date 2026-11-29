import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { assessmentAuthoringApi } from "../../api/assessmentAuthoringApi";
import * as assessmentMedia from "../../api/assessmentMediaApi";
import type {
  AssessmentAuthoringShell,
  BatchQuestionDraft,
  SatWorkbookPreview,
} from "../../contracts/assessment";
import { plainContentFromText } from "../../editor/richContent";
import { SatWorkbookImportSheet } from "../SatWorkbookImportSheet";

const draft: BatchQuestionDraft = {
  questionType: "single_choice",
  stimulus: plainContentFromText(""),
  prompt: plainContentFromText("Which value is correct?"),
  answer: {
    kind: "single_choice",
    options: ["A", "B", "C", "D"].map((id) => ({
      id,
      content: plainContentFromText(`Choice ${id}`),
    })),
    correctOptionId: "A",
  },
  rationale: plainContentFromText(""),
  metadata: {
    sectionKey: "reading-writing",
    domain: "information-and-ideas",
    skill: "Central Ideas and Details",
    difficulty: "medium",
    tags: [],
  },
  accessibility: { longDescription: null },
};

const shell: AssessmentAuthoringShell = {
  examId: "exam-1",
  providerKey: "sat",
  versionId: "draft-v1",
  versionRevision: 7,
  sections: [],
};

const MODULES = [
  {
    moduleKey: "rw-m1",
    sectionKey: "reading-writing",
    label: "Reading & Writing · Module 1",
    expectedCount: 27,
  },
  {
    moduleKey: "rw-m2-lower",
    sectionKey: "reading-writing",
    label: "Reading & Writing · Module 2 — Lower",
    expectedCount: 27,
  },
  {
    moduleKey: "rw-m2-higher",
    sectionKey: "reading-writing",
    label: "Reading & Writing · Module 2 — Higher",
    expectedCount: 27,
  },
  { moduleKey: "math-m1", sectionKey: "math", label: "Math · Module 1", expectedCount: 22 },
  {
    moduleKey: "math-m2-lower",
    sectionKey: "math",
    label: "Math · Module 2 — Lower",
    expectedCount: 22,
  },
  {
    moduleKey: "math-m2-higher",
    sectionKey: "math",
    label: "Math · Module 2 — Higher",
    expectedCount: 22,
  },
];

function detectedModules(
  keys: string[],
  overrides: Record<string, { questionCount?: number; ready?: boolean }> = {}
) {
  return MODULES.filter((module) => keys.includes(module.moduleKey)).map((module) => ({
    ...module,
    questionCount: overrides[module.moduleKey]?.questionCount ?? module.expectedCount,
    ready: overrides[module.moduleKey]?.ready ?? true,
  }));
}

const ALL_KEYS = MODULES.map((module) => module.moduleKey);

const validPreview: SatWorkbookPreview = {
  importId: "import-1",
  templateVersion: "1",
  rowCount: 147,
  questionCount: 147,
  valid: true,
  assets: [],
  modules: [
    {
      moduleKey: "rw-m1",
      sectionKey: "reading-writing",
      questions: [draft],
    },
  ],
  issues: [],
  targetModuleKeys: ALL_KEYS,
  detected: detectedModules(ALL_KEYS),
};

describe("SAT workbook import sheet", () => {
  beforeEach(() => vi.restoreAllMocks());

  it("teaches field placement with five examples without preparing an import", () => {
    const preview = vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook");
    const commit = vi.spyOn(assessmentAuthoringApi, "commitSatWorkbook");
    const upload = vi.spyOn(assessmentMedia, "uploadAssessmentImportAsset");
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    expect(screen.getByRole("tab", { name: "Examples" })).toHaveAttribute("aria-selected", "true");
    const select = screen.getByLabelText("Question example");
    expect(within(select).getAllByRole("option")).toHaveLength(5);
    let student = within(screen.getByRole("region", { name: "Student preview" }));
    expect(student.queryByLabelText("Supporting material")).not.toBeInTheDocument();
    expect(student.getAllByRole("radio")).toHaveLength(4);
    for (const radio of student.getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(screen.getByText(/Leave Stimulus blank/)).toBeInTheDocument();

    fireEvent.change(select, { target: { value: "passage" } });
    student = within(screen.getByRole("region", { name: "Student preview" }));
    expect(student.getByLabelText("Passage")).toHaveTextContent("Native plants");
    fireEvent.change(select, { target: { value: "table" } });
    student = within(screen.getByRole("region", { name: "Student preview" }));
    expect(student.getByRole("table")).toHaveTextContent("Area (square feet)");
    expect(student.getByLabelText("Supporting material")).toContainElement(
      student.getByRole("table")
    );
    fireEvent.change(select, { target: { value: "image" } });
    student = within(screen.getByRole("region", { name: "Student preview" }));
    expect(student.getByRole("img", { name: /bike.*250/i })).toBeInTheDocument();
    fireEvent.change(select, { target: { value: "numeric" } });
    student = within(screen.getByRole("region", { name: "Student preview" }));
    expect(student.getByRole("textbox", { name: "Enter your answer" })).toBeDisabled();
    expect(student.queryByRole("radio")).not.toBeInTheDocument();
    expect(
      student.queryByText(/Correct|Accepted Responses|Explanation|paused by the proctor/)
    ).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
    expect(preview).not.toHaveBeenCalled();
    expect(commit).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
  });

  it("preserves the uploaded workbook and diagnostics when switching to examples and back", async () => {
    const preview = vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      valid: false,
      issues: [{ row: 2, field: "Correct", message: "Check the verified answer key." }],
      modules: [
        {
          ...validPreview.modules[0]!,
          questions: [{ ...draft, stimulus: plainContentFromText("Uploaded passage") }],
        },
      ],
    });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: "Your workbook" })).toHaveAttribute(
        "aria-selected",
        "true"
      )
    );
    expect(await screen.findByText("Uploaded passage")).toBeInTheDocument();
    expect(screen.getByText("Check the verified answer key.")).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Examples" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(screen.getByLabelText("Question example")).toBeInTheDocument();
    expect(screen.getByText("Check the verified answer key.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Your workbook" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(screen.getByText("Uploaded passage")).toBeInTheDocument();
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it("waits for image staging before resolving the uploaded image in the student preview", async () => {
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      assets: [
        {
          key: "graph_01",
          fileName: "graph.png",
          contentType: "image/png",
          sizeBytes: 3,
          checksumSha256: "checksum",
          altText: "Uploaded graph",
          caption: null,
          dataBase64: btoa("png"),
        },
      ],
      modules: [
        {
          moduleKey: "rw-m1",
          sectionKey: "reading-writing",
          questions: [
            {
              ...draft,
              stimulus: {
                version: 2,
                nodes: [],
                document: {
                  type: "doc",
                  content: [
                    {
                      type: "image",
                      attrs: { assetId: "workbook:graph_01", alt: "Uploaded graph" },
                    },
                  ],
                },
              },
            },
          ],
        },
      ],
    });
    let finishUpload!: (value: assessmentMedia.AssessmentMediaAsset) => void;
    const upload = vi.spyOn(assessmentMedia, "uploadAssessmentImportAsset").mockImplementation(
      () =>
        new Promise((resolve) => {
          finishUpload = resolve;
        })
    );
    const asset = {
      id: "secured-graph",
      fileName: "graph.png",
      contentType: "image/png",
      uploadStatus: "complete",
      downloadUrl: "/qa-graph.png",
    };
    const load = vi.spyOn(assessmentMedia, "getAssessmentMediaAsset").mockResolvedValue(asset);
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
    expect(load).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Import 147 questions" })).toBeDisabled();
    await act(async () => finishUpload(asset));
    await waitFor(() => expect(load).toHaveBeenCalledWith("secured-graph"));
    expect(await screen.findByRole("img", { name: "Uploaded graph" })).toHaveAttribute(
      "src",
      "/qa-graph.png"
    );
  });

  it("describes the authoring guidance included in the template and confirms template download", async () => {
    vi.spyOn(assessmentAuthoringApi, "getSatWorkbookTemplate").mockResolvedValue(
      new Blob(["xlsx"], {
        type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      })
    );
    const createObjectURL = vi.fn(() => "blob:sat-template");
    const revokeObjectURL = vi.fn();
    Object.defineProperty(URL, "createObjectURL", {
      configurable: true,
      writable: true,
      value: createObjectURL,
    });
    Object.defineProperty(URL, "revokeObjectURL", {
      configurable: true,
      writable: true,
      value: revokeObjectURL,
    });
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    const download = screen.getByRole("button", { name: "Download SAT Excel template" });
    expect(download).toHaveAttribute("aria-describedby", "sat-workbook-template-hint");
    expect(
      screen.getByText(/Includes a copyable AI prompt, authoring guide, and import checklist\./)
    ).toBeInTheDocument();

    fireEvent.click(download);
    expect(
      await screen.findByText(
        /Template downloaded — fill in any modules you have, then upload above\./
      )
    ).toBeInTheDocument();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:sat-template");
  });

  it("rejects a non-xlsx file before previewing it", async () => {
    const preview = vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook");
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["not xlsx"], "SAT.csv", { type: "text/csv" })] },
    });

    expect(await screen.findByText("Choose an .xlsx SAT workbook.")).toBeInTheDocument();
    expect(preview).not.toHaveBeenCalled();
  });

  it("rejects a workbook over 12 MB before previewing it", async () => {
    const preview = vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook");
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    const oversized = new File([new Uint8Array(12 * 1024 * 1024 + 1)], "SAT.xlsx");
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [oversized] },
    });

    expect(await screen.findByText("SAT workbooks must be 12 MB or smaller.")).toBeInTheDocument();
    expect(preview).not.toHaveBeenCalled();
  });

  it("keeps the sheet retryable when commit fails", async () => {
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue(validPreview);
    const result = { shell, undo: { importId: "import-1", available: true } };
    const commit = vi
      .spyOn(assessmentAuthoringApi, "commitSatWorkbook")
      .mockRejectedValueOnce(new Error("Version changed; reload and try again."))
      .mockResolvedValueOnce(result);
    const onCommitted = vi.fn();

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={onCommitted}
      />
    );

    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });
    await waitFor(() =>
      expect(screen.getByText("All 6 modules checked and ready to import")).toBeInTheDocument()
    );

    const importButton = screen.getByRole("button", { name: "Import 147 questions" });
    fireEvent.click(importButton);
    expect(await screen.findByText("Version changed; reload and try again.")).toBeInTheDocument();
    expect(importButton).toBeEnabled();

    fireEvent.click(importButton);
    await waitFor(() => expect(onCommitted).toHaveBeenCalledWith(result));
    expect(commit).toHaveBeenCalledTimes(2);
  });

  it("checks an xlsx before enabling the atomic import", async () => {
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue(validPreview);
    const result = { shell, undo: { importId: "import-1", available: true } };
    const commit = vi.spyOn(assessmentAuthoringApi, "commitSatWorkbook").mockResolvedValue(result);
    const onCommitted = vi.fn();

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={12}
        onClose={vi.fn()}
        onCommitted={onCommitted}
      />
    );

    const file = new File(["xlsx"], "SAT.xlsx", {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    });
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [file] },
    });

    await waitFor(() =>
      expect(screen.getByText("All 6 modules checked and ready to import")).toBeInTheDocument()
    );
    const replace = screen.getByRole("button", { name: "Replace draft with 147 questions" });
    // The replace button names the effect; no acknowledgement checkbox gates it.
    expect(
      screen.queryByRole("checkbox", { name: /replaces|understand/i })
    ).not.toBeInTheDocument();
    expect(replace).toBeEnabled();
    expect(screen.getByText(/Replaces all 12 questions in this draft/)).toBeInTheDocument();
    fireEvent.mouseDown(screen.getByRole("tab", { name: "Examples" }), {
      button: 0,
      ctrlKey: false,
    });
    expect(screen.getByLabelText("Question example")).toBeInTheDocument();
    fireEvent.click(replace);

    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    expect(commit).toHaveBeenCalledWith(
      "exam-1",
      expect.objectContaining({
        importId: "import-1",
        expectedVersionId: "draft-v1",
        expectedVersionRevision: 7,
        modules: validPreview.modules,
        assets: [],
      })
    );
    expect(onCommitted).toHaveBeenCalledWith(result);
  });

  it("stages embedded workbook visuals before enabling import", async () => {
    const assetPreview: SatWorkbookPreview = {
      ...validPreview,
      assets: [
        {
          key: "graph_01",
          fileName: "graph_01.png",
          contentType: "image/png",
          sizeBytes: 1,
          checksumSha256: "checksum",
          altText: "A graph",
          caption: "Workbook graph",
          dataBase64: "AA==",
        },
      ],
    };
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue(assetPreview);
    const media = await import("../../api/assessmentMediaApi");
    vi.spyOn(media, "uploadAssessmentImportAsset").mockResolvedValue({
      id: "asset-1",
      contentType: "image/png",
      fileName: "graph_01.png",
      uploadStatus: "finalized",
      downloadUrl: "https://media.example/asset-1",
    });
    const result = { shell, undo: { importId: "import-1", available: true } };
    const commit = vi.spyOn(assessmentAuthoringApi, "commitSatWorkbook").mockResolvedValue(result);

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });

    await waitFor(() =>
      expect(media.uploadAssessmentImportAsset).toHaveBeenCalledWith(expect.any(File), "import-1")
    );
    const importButton = screen.getByRole("button", { name: "Import 147 questions" });
    await waitFor(() => expect(importButton).toBeEnabled());
    fireEvent.click(importButton);
    await waitFor(() =>
      expect(commit).toHaveBeenCalledWith(
        "exam-1",
        expect.objectContaining({ assets: [{ key: "graph_01", assetId: "asset-1" }] })
      )
    );
  });

  it("does not commit when an embedded visual cannot be staged", async () => {
    const assetPreview: SatWorkbookPreview = {
      ...validPreview,
      assets: [
        {
          key: "graph_01",
          fileName: "graph_01.png",
          contentType: "image/png",
          sizeBytes: 1,
          checksumSha256: "checksum",
          altText: "A graph",
          caption: null,
          dataBase64: "AA==",
        },
      ],
    };
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue(assetPreview);
    vi.spyOn(
      await import("../../api/assessmentMediaApi"),
      "uploadAssessmentImportAsset"
    ).mockRejectedValue(new Error("Asset storage unavailable."));
    const commit = vi.spyOn(assessmentAuthoringApi, "commitSatWorkbook");

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });

    expect(await screen.findByText("Asset storage unavailable.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import 147 questions" })).toBeDisabled();
    expect(commit).not.toHaveBeenCalled();
  });

  it("keeps import disabled and shows workbook row diagnostics when validation fails", async () => {
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      valid: false,
      questionCount: 146,
      issues: [
        {
          row: 42,
          field: "Correct",
          message: "Correct answer must be A, B, C, or D.",
          blocking: true,
        },
      ],
    });

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );

    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });

    await waitFor(() => expect(screen.getByText(/Questions · Row 42 ·/)).toBeInTheDocument());
    // Nothing is importable yet, so the action stays generic and disabled.
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
  });

  it("retries only the failed visual-staging step without re-checking the workbook", async () => {
    const assetPreview: SatWorkbookPreview = {
      ...validPreview,
      assets: [
        {
          key: "graph_01",
          fileName: "graph_01.png",
          contentType: "image/png",
          sizeBytes: 1,
          checksumSha256: "checksum",
          altText: "A graph",
          caption: null,
          dataBase64: "AA==",
        },
      ],
    };
    const previewSpy = vi
      .spyOn(assessmentAuthoringApi, "previewSatWorkbook")
      .mockResolvedValue(assetPreview);
    const media = await import("../../api/assessmentMediaApi");
    vi.spyOn(media, "uploadAssessmentImportAsset")
      .mockRejectedValueOnce(new Error("Asset storage unavailable."))
      .mockResolvedValueOnce({
        id: "asset-1",
        contentType: "image/png",
        fileName: "graph_01.png",
        uploadStatus: "finalized",
        downloadUrl: "https://media.example/asset-1",
      });

    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "SAT.xlsx")] },
    });

    fireEvent.click(await screen.findByRole("button", { name: "Retry securing visuals" }));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Import 147 questions" })).toBeEnabled()
    );
    expect(previewSpy).toHaveBeenCalledTimes(1);
  });

  it("detects the module in the sheet with no scope or module choice, and imports only it", async () => {
    const singlePreview: SatWorkbookPreview = {
      ...validPreview,
      questionCount: 27,
      rowCount: 27,
      targetModuleKeys: ["rw-m1"],
      detected: detectedModules(["rw-m1"]),
      modules: [
        {
          moduleKey: "rw-m1",
          sectionKey: "reading-writing",
          questions: Array.from({ length: 27 }, () => draft),
        },
      ],
    };
    const preview = vi
      .spyOn(assessmentAuthoringApi, "previewSatWorkbook")
      .mockResolvedValue(singlePreview);
    const commit = vi
      .spyOn(assessmentAuthoringApi, "commitSatWorkbook")
      .mockResolvedValue({ shell, undo: { importId: "import-1", available: true } });
    const draftShell = {
      ...shell,
      sections: [
        {
          moduleKeys: ["rw-m1"],
          modules: [{ moduleKey: "rw-m1", questions: Array.from({ length: 20 }) }],
        },
      ],
    } as unknown as AssessmentAuthoringShell;
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={draftShell}
        existingQuestionCount={20}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    expect(
      screen.queryByRole("radio", { name: /whole draft|single module|all modules/i })
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Target module")).not.toBeInTheDocument();

    const file = new File(["xlsx"], "Verbal.xlsx");
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [file] },
    });
    const action = await screen.findByRole("button", { name: "Replace module with 27 questions" });
    expect(preview).toHaveBeenCalledWith("exam-1", file);
    expect(screen.getByText("Found in your workbook · 1 of 1 ready")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Preview Reading & Writing · Module 1" })
    ).toHaveTextContent("Ready to import");
    expect(screen.getByText("27/27")).toBeInTheDocument();
    expect(screen.getByText(/left unchanged: .*Math · Module 2 — Higher/)).toBeInTheDocument();
    expect(screen.queryByText(/this replaces all 20/)).not.toBeInTheDocument();
    expect(action).toBeEnabled();
    fireEvent.click(action);
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    const request = commit.mock.calls[0][1];
    expect(request.targetModuleKeys).toEqual(["rw-m1"]);
    expect(request.modules).toHaveLength(1);
    expect(request).not.toHaveProperty("pretestResolution");
    // The commit carries no pretest field.
    expect(request.modules[0].questions.every((question) => !("isPretest" in question))).toBe(true);
  });

  it("imports several detected modules together", async () => {
    const keys = ["rw-m1", "math-m1"];
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      questionCount: 49,
      targetModuleKeys: keys,
      detected: detectedModules(keys),
      modules: keys.map((moduleKey) => ({ moduleKey, sectionKey: "x", questions: [draft] })),
    });
    const commit = vi
      .spyOn(assessmentAuthoringApi, "commitSatWorkbook")
      .mockResolvedValue({ shell, undo: { importId: "import-1", available: true } });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Two.xlsx")] },
    });
    const action = await screen.findByRole("button", { name: "Import 49 questions" });
    expect(screen.getByText("Found in your workbook · 2 of 2 ready")).toBeInTheDocument();
    expect(screen.getByText("All 2 modules checked and ready to import")).toBeInTheDocument();
    expect(
      screen.getByText(
        /will be imported into Reading & Writing · Module 1, Math · Module 1\. Other modules stay unchanged\./
      )
    ).toBeInTheDocument();
    fireEvent.click(action);
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
    expect(commit.mock.calls[0][1]).toMatchObject({ targetModuleKeys: keys });
  });

  it("names the detected module that needs attention and blocks the whole import", async () => {
    const keys = ["rw-m1", "math-m1"];
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      valid: false,
      questionCount: 47,
      targetModuleKeys: keys,
      detected: detectedModules(keys, { "math-m1": { questionCount: 20, ready: false } }),
      issues: [
        {
          row: 0,
          field: "Module",
          message: "Math · Module 1 requires exactly 22 questions; found 20.",
          blocking: true,
          moduleKey: "math-m1",
        },
      ],
    });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Partial.xlsx")] },
    });
    await screen.findByText("Found in your workbook · 1 of 2 ready");
    expect(screen.getByRole("button", { name: "Preview Math · Module 1" })).toHaveTextContent(
      "Needs attention · 1 issue"
    );
    expect(
      screen.getByRole("button", { name: "Preview Reading & Writing · Module 1" })
    ).toHaveTextContent("Ready to import");
    expect(screen.getByText("20/22")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
    expect(
      screen.getByText("Fix the module marked Needs attention, then choose the file again.")
    ).toBeInTheDocument();
  });

  it("explains when the workbook has no module content", async () => {
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      valid: false,
      questionCount: 0,
      targetModuleKeys: [],
      detected: [],
      modules: [],
      issues: [
        {
          row: 0,
          field: "file",
          message:
            "No SAT questions were found. Fill in the rows of at least one module in the template.",
          blocking: true,
        },
      ],
    });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Blank.xlsx")] },
    });
    expect(
      await screen.findByText(/No module with questions was found\. Fill in the rows/)
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
    expect(
      screen.getByText("No module with questions was found in this workbook.")
    ).toBeInTheDocument();
  });

  it("points at the workbook-wide issues when every detected module is ready but the file is blocked", async () => {
    const keys = ["rw-m1"];
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue({
      ...validPreview,
      valid: false,
      questionCount: 27,
      targetModuleKeys: keys,
      detected: detectedModules(keys),
      issues: [
        {
          row: 0,
          field: "file",
          message:
            "Formulas are not allowed in SAT imports. Replace formulas with their displayed values.",
          blocking: true,
        },
      ],
    });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Formula.xlsx")] },
    });
    await screen.findByText(/Formulas are not allowed/);
    expect(
      screen.getByRole("button", { name: "Preview Reading & Writing · Module 1" })
    ).toHaveTextContent("Ready to import");
    expect(
      screen.getByText(
        "Fix the workbook issues listed under Needs attention, then choose the file again."
      )
    ).toBeInTheDocument();
    expect(screen.queryByText(/marked Needs attention/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Import workbook" })).toBeDisabled();
  });

  it("freezes the complete request for a lost-response retry across a shell revision change", async () => {
    const singlePreview: SatWorkbookPreview = {
      ...validPreview,
      questionCount: 27,
      targetModuleKeys: ["rw-m1"],
      detected: detectedModules(["rw-m1"]),
      modules: [
        {
          moduleKey: "rw-m1",
          sectionKey: "reading-writing",
          questions: Array.from({ length: 27 }, (_, i) => ({ ...draft })),
        },
      ],
    };
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook").mockResolvedValue(singlePreview);
    const commit = vi
      .spyOn(assessmentAuthoringApi, "commitSatWorkbook")
      .mockRejectedValueOnce(new Error("Response lost"))
      .mockResolvedValueOnce({ shell, undo: { importId: "import-1", available: true } });
    const props = {
      open: true,
      examId: "exam-1",
      shell,
      existingQuestionCount: 0,
      onClose: vi.fn(),
      onCommitted: vi.fn(),
    };
    const view = render(<SatWorkbookImportSheet {...props} />);
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Verbal.xlsx")] },
    });
    const action = await screen.findByRole("button", { name: "Import 27 questions" });
    fireEvent.click(action);
    await screen.findByText("Response lost");
    view.rerender(
      <SatWorkbookImportSheet {...props} shell={{ ...props.shell, versionRevision: 8 }} />
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry import" }));
    await waitFor(() => expect(commit).toHaveBeenCalledTimes(2));
    expect(commit.mock.calls[1][1]).toEqual(commit.mock.calls[0][1]);
    expect(commit.mock.calls[1][1].expectedVersionRevision).toBe(7);
  });

  it("discards an old workbook check response after a new file finishes checking", async () => {
    let resolveOld!: (preview: SatWorkbookPreview) => void;
    const old = new Promise<SatWorkbookPreview>((resolve) => {
      resolveOld = resolve;
    });
    vi.spyOn(assessmentAuthoringApi, "previewSatWorkbook")
      .mockReturnValueOnce(old)
      .mockResolvedValueOnce({ ...validPreview, importId: "new", questionCount: 148 });
    const commit = vi
      .spyOn(assessmentAuthoringApi, "commitSatWorkbook")
      .mockResolvedValue({ shell, undo: { importId: "new", available: true } });
    render(
      <SatWorkbookImportSheet
        open
        examId="exam-1"
        shell={shell}
        existingQuestionCount={0}
        onClose={vi.fn()}
        onCommitted={vi.fn()}
      />
    );
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "Old.xlsx")] },
    });
    fireEvent.change(screen.getByLabelText("Choose SAT Excel workbook"), {
      target: { files: [new File(["xlsx"], "New.xlsx")] },
    });
    await screen.findByRole("button", { name: "Import 148 questions" });
    await act(async () => {
      resolveOld(validPreview);
      await old;
    });
    expect(screen.getByRole("button", { name: "Import 148 questions" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "Import 148 questions" }));
    await waitFor(() => expect(commit.mock.calls[0][1].importId).toBe("new"));
  });
});
