import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router-dom";
import { within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AssessmentPreviewProjection,
  StructuredContent,
} from "../../../exam-authoring/api/assessmentContracts";
import { SatPreviewRoute } from "../SatPreviewRoute";

const getPreviewMock = vi.hoisted(() => vi.fn());
vi.mock("../../../exam-authoring/api/assessmentAuthoringApi", () => ({
  assessmentAuthoringApi: { getPreview: getPreviewMock },
}));

const content = (text: string): StructuredContent => ({
  version: 1,
  nodes: [{ type: "paragraph", id: `p-${text}`, text }],
});

const projection: AssessmentPreviewProjection = {
  examId: "exam-1",
  providerKey: "sat",
  versionId: "draft-1",
  versionRevision: 1,
  sections: [
    {
      id: "rw",
      sectionKey: "reading-writing",
      title: "Reading & Writing",
      displayOrder: 0,
      durationSeconds: 1200,
      breakAfterSeconds: 600,
      instructions: content("Section directions"),
      modules: [
        {
          id: "rw-m1",
          moduleKey: "rw-m1",
          title: "Module 1",
          displayOrder: 0,
          durationSeconds: 600,
          targetQuestionCount: 1,
          adaptiveRole: "base",
          instructions: content("Module directions"),
          toolPolicy: [],
          questions: [
            {
              examQuestionId: "rw-q1",
              questionId: "q1",
              displayOrder: 0,
              isPretest: false,
              questionType: "single_choice",
              stimulus: content("Passage"),
              prompt: content("Preview question"),
              answer: {
                kind: "single_choice",
                options: ["A", "B", "C", "D"].map((id) => ({
                  id,
                  content: content(`Choice ${id}`),
                })),
              },
              metadata: {
                sectionKey: "reading-writing",
                domain: null,
                skill: null,
                difficulty: "medium",
                tags: [],
              },
              accessibility: { longDescription: null },
            },
          ],
        },
        {
          id: "rw-m2-lower",
          moduleKey: "rw-m2-lower",
          title: "Module 2",
          displayOrder: 1,
          durationSeconds: 600,
          targetQuestionCount: 1,
          adaptiveRole: "lower_branch",
          instructions: content("Lower directions"),
          toolPolicy: [],
          questions: [
            {
              examQuestionId: "lower-q1",
              questionId: "lower-q1",
              displayOrder: 0,
              isPretest: false,
              questionType: "single_choice",
              stimulus: content("Lower passage"),
              prompt: content("Lower branch question"),
              answer: { kind: "single_choice", options: [] },
              metadata: {
                sectionKey: "reading-writing",
                domain: null,
                skill: null,
                difficulty: "medium",
                tags: [],
              },
              accessibility: { longDescription: null },
            },
          ],
        },
        {
          id: "rw-m2-higher",
          moduleKey: "rw-m2-higher",
          title: "Module 2",
          displayOrder: 2,
          durationSeconds: 600,
          targetQuestionCount: 1,
          adaptiveRole: "higher_branch",
          instructions: content("Higher directions"),
          toolPolicy: [],
          questions: [
            {
              examQuestionId: "higher-q1",
              questionId: "higher-q1",
              displayOrder: 0,
              isPretest: false,
              questionType: "single_choice",
              stimulus: content("Higher passage"),
              prompt: content("Higher branch question"),
              answer: { kind: "single_choice", options: [] },
              metadata: {
                sectionKey: "reading-writing",
                domain: null,
                skill: null,
                difficulty: "hard",
                tags: [],
              },
              accessibility: { longDescription: null },
            },
          ],
        },
      ],
    },
    {
      id: "math",
      sectionKey: "math",
      title: "Math",
      displayOrder: 1,
      durationSeconds: 700,
      breakAfterSeconds: 0,
      instructions: content("Math directions"),
      modules: [
        {
          id: "math-m1",
          moduleKey: "math-m1",
          title: "Module 1",
          displayOrder: 0,
          durationSeconds: 700,
          targetQuestionCount: 1,
          adaptiveRole: "base",
          instructions: content("Math module directions"),
          toolPolicy: ["calculator", "reference_sheet"],
          questions: [
            {
              examQuestionId: "math-q1",
              questionId: "math-q1",
              displayOrder: 0,
              isPretest: false,
              questionType: "student_produced_response",
              stimulus: { version: 1, nodes: [] },
              prompt: content("Math preview question"),
              answer: {
                kind: "student_produced_response",
                normalizeFraction: true,
                normalizeDecimal: true,
                numericTolerance: null,
              },
              metadata: {
                sectionKey: "math",
                domain: null,
                skill: null,
                difficulty: "medium",
                tags: [],
              },
              accessibility: { longDescription: null },
            },
          ],
        },
      ],
    },
  ],
};

describe("SatPreviewRoute", () => {
  beforeEach(() => {
    window.localStorage.clear();
    getPreviewMock.mockReset();
    getPreviewMock.mockResolvedValue(projection);
  });

  it("renders the real SAT shell and lets staff inspect adaptive modules and sections", async () => {
    render(
      <MemoryRouter>
        <SatPreviewRoute examId="exam-1" />
      </MemoryRouter>
    );
    await waitFor(() => expect(screen.getByTestId("sat-exam-shell")).toBeInTheDocument());
    expect(await screen.findByText("Preview question")).toBeInTheDocument();
    expect(screen.getByText("Staff Preview")).toBeInTheDocument();

    const storageWrite = vi.spyOn(window.localStorage, "setItem");
    fireEvent.click(screen.getByRole("button", { name: "Display" }));
    const reading = screen.getByRole("dialog", { name: "Display" });
    fireEvent.click(within(reading).getByRole("button", { name: "Increase text size" }));
    expect(reading).toHaveTextContent("115%");
    fireEvent.click(within(reading).getByRole("button", { name: "Close display settings" }));

    fireEvent.change(screen.getByLabelText("Preview module"), {
      target: { value: "rw-m2-higher" },
    });
    expect(await screen.findByText("Higher branch question")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Display" }));
    expect(screen.getByRole("dialog", { name: "Display" })).toHaveTextContent("115%");
    fireEvent.click(screen.getByRole("button", { name: "Close display settings" }));
    expect(storageWrite).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Preview section"), { target: { value: "math" } });
    expect(await screen.findByText("Math preview question")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /calculator/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /reference/i })).toBeInTheDocument();
  });

  it("keeps preview navigation hidden until pinch zoom returns to normal", async () => {
    const viewport = Object.assign(new EventTarget(), {
      scale: 1, width: 1024, height: 768, offsetLeft: 0, offsetTop: 0,
    });
    vi.stubGlobal("visualViewport", viewport);
    const setScale = (scale: number) => act(() => {
      viewport.scale = scale;
      viewport.width = 1024 / scale;
      viewport.dispatchEvent(new Event("resize"));
    });
    try {
      render(<MemoryRouter><SatPreviewRoute examId="exam-1" /></MemoryRouter>);
      const openerName = /open question navigator/i;
      fireEvent.click(await screen.findByRole("button", { name: openerName }));
      expect(screen.getByRole("dialog", { name: /questions/i })).toBeInTheDocument();

      setScale(1.01);
      expect(screen.getByRole("button", { name: openerName })).toHaveAttribute("aria-expanded", "true");

      setScale(2);
      expect(screen.queryByRole("button", { name: openerName })).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog", { name: /questions/i })).not.toBeInTheDocument();
      setScale(1.2);
      expect(screen.getByText("Preview question")).toBeVisible();
      expect(screen.queryByRole("button", { name: openerName })).not.toBeInTheDocument();

      setScale(1.005);
      expect(screen.getByRole("button", { name: openerName })).toHaveAttribute("aria-expanded", "false");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("prewarms upcoming Math during the preview break and retains frames through review", async () => {
    render(<MemoryRouter><SatPreviewRoute examId="exam-1" /></MemoryRouter>);
    await screen.findByText("Preview question");
    fireEvent.click(screen.getByRole("button", { name: "Preview break" }));
    const graphing = await screen.findByTitle("Desmos graphing calculator, College Board testing version");
    expect(screen.queryByTitle("Desmos scientific calculator, College Board testing version")).toBeNull();
    expect(graphing).toHaveAttribute("inert");
    // Explicit intent mounts the deferred second mode immediately.
    fireEvent.focus(graphing);
    const scientific = screen.getByTitle("Desmos scientific calculator, College Board testing version");
    fireEvent.load(scientific); fireEvent.load(graphing);
    fireEvent.change(screen.getByLabelText("Preview section"), { target: { value: "math" } });
    await screen.findByText("Math preview question");
    fireEvent.click(screen.getByRole("button", { name: "Calculator", exact: true }));
    expect(screen.getByTitle("Desmos scientific calculator, College Board testing version")).toBe(scientific);
    expect(screen.getByTitle("Desmos graphing calculator, College Board testing version")).toBe(graphing);
    expect(document.querySelector("[data-desmos-loading]")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /^Review answers/ }));
    expect(screen.queryByRole("dialog", { name: "Calculator" })).toBeNull();
    expect(screen.getByTitle("Desmos scientific calculator, College Board testing version")).toBe(scientific);
    fireEvent.click(screen.getByRole("button", { name: "Back to questions" }));
    expect(screen.getByTitle("Desmos scientific calculator, College Board testing version")).toBe(scientific);
  });

  it("performs zero delivery writes while answering in SAT staff preview", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("SAT preview must not fetch"));
    const beaconSpy = vi.fn().mockReturnValue(true);
    const hadBeacon = typeof navigator.sendBeacon === "function";
    const originalBeacon = hadBeacon ? navigator.sendBeacon.bind(navigator) : undefined;
    Object.defineProperty(navigator, "sendBeacon", {
      configurable: true,
      writable: true,
      value: beaconSpy,
    });
    const wsSpy = vi.fn();
    const OriginalWebSocket = globalThis.WebSocket;
    (globalThis as unknown as Record<string, unknown>).WebSocket = wsSpy;
    try {
      render(
        <MemoryRouter>
          <SatPreviewRoute examId="exam-1" />
        </MemoryRouter>
      );
      expect(await screen.findByText("Preview question")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("radio", { name: /option a/i }));
      expect(screen.getByRole("radio", { name: /option a/i })).toBeChecked();
      fireEvent.click(screen.getByRole("radio", { name: /option b/i }));
      expect(screen.getByRole("radio", { name: /option b/i })).toBeChecked();

      // The draft projection resolves via the mocked module API (authoring
      // read, not delivery). Flush microtasks/timers on real timers so any
      // debounced delivery write would surface through the network traps.
      vi.useFakeTimers();
      await vi.advanceTimersByTimeAsync(60_000);
      vi.useRealTimers();

      expect(fetchSpy).not.toHaveBeenCalled();
      expect(beaconSpy).not.toHaveBeenCalled();
      expect(wsSpy).not.toHaveBeenCalled();
      // Draft fetch is authoring-read, not delivery: the only fetch-shaped
      // dependency is mocked at the module boundary, so global fetch stays idle.
      expect(getPreviewMock).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      fetchSpy.mockRestore();
      vi.restoreAllMocks();
      if (originalBeacon) {
        Object.defineProperty(navigator, "sendBeacon", {
          configurable: true,
          writable: true,
          value: originalBeacon,
        });
      } else {
        Reflect.deleteProperty(navigator, "sendBeacon");
      }
      (globalThis as unknown as Record<string, unknown>).WebSocket = OriginalWebSocket;
    }
  });
});
