import { useEffect, useRef, useState } from 'react';
import { resolveStudentExamViewportPolicy } from './studentExamViewportPolicy';

export interface StudentExamViewportState {
  /** Height (px) the exam shell must keep, or null before the first settle. */
  readonly stableExamHeight: number | null;
  readonly visualViewportHeight: number;
  readonly visualViewportOffsetTop: number;
  readonly keyboardOpen: boolean;
}

// A focused choice cannot summon a keyboard. Freezing the height here would
// leave Next below the visible area when the browser bars return on scroll.
const EDITABLE_SELECTOR = 'input:not([type="radio"], [type="checkbox"]), textarea, select, [contenteditable="true"]';

/**
 * A rotation swaps both layout dimensions. A keyboard or Safari chrome change
 * only shrinks one dimension (usually height), so a one-sided change must not
 * be misread as an orientation change.
 */
const ORIENTATION_DIMENSION_CHANGE_PX = 40;

export function isEditableElement(target: Element): boolean {
  return (
    target.matches(EDITABLE_SELECTOR) ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}

// A pinch narrows the visible page. Ignore near-100% rounding and scale
// changes with a full-width viewport for both shell height and navigation.
export function studentPinchScale(viewport: VisualViewport | null): number {
  if (!viewport || viewport.scale <= 1.02) return 1;
  const layoutWidth = document.documentElement.clientWidth || window.innerWidth;
  return viewport.width >= layoutWidth - 1 ? 1 : viewport.scale;
}

function readVisualViewport() {
  const visualViewport = window.visualViewport;
  return {
    visualHeight: visualViewport?.height ?? window.innerHeight,
    visualScale: studentPinchScale(visualViewport),
    offsetTop: visualViewport?.offsetTop ?? 0,
    layoutWidth: window.innerWidth,
    layoutHeight: window.innerHeight,
  };
}

/**
 * Observes the browser and converts raw environment events into viewport
 * policy output. The hook never writes geometry itself — it returns state so
 * StudentExamShell can own the `--student-exam-height` CSS variable.
 *
 * The hook only listens to environment events:
 *   visualViewport.resize, visualViewport.scroll, window.resize,
 *   orientationchange, focusin, focusout
 * It never updates during `input`, `keydown`, or individual typed characters.
 */
export function useStudentExamViewport(
  active: boolean,
  { adaptToBrowserZoom = false } = {},
): StudentExamViewportState {
  const [state, setState] = useState<StudentExamViewportState>(() => {
    if (typeof window === 'undefined') {
      return {
        stableExamHeight: null,
        visualViewportHeight: 0,
        visualViewportOffsetTop: 0,
        keyboardOpen: false,
      };
    }
    const { visualHeight, offsetTop } = readVisualViewport();
    return {
      stableExamHeight: null,
      visualViewportHeight: visualHeight,
      visualViewportOffsetTop: offsetTop,
      keyboardOpen: false,
    };
  });

  const refsRef = useRef({
    editableFocused: false,
    previousStableHeight: null as number | null,
    previousOrientation: null as 'portrait' | 'landscape' | null,
    keyboardOpen: false,
    layoutWidth: 0,
    layoutHeight: 0,
  });

  useEffect(() => {
    if (!active || typeof window === 'undefined') {
      return;
    }

    const refs = refsRef.current;

    const evaluate = () => {
      const { visualHeight, visualScale, offsetTop, layoutWidth, layoutHeight } = readVisualViewport();
      const currentOrientation: 'portrait' | 'landscape' =
        layoutWidth >= layoutHeight ? 'landscape' : 'portrait';
      const widthChanged =
        Math.abs(layoutWidth - refs.layoutWidth) > ORIENTATION_DIMENSION_CHANGE_PX;
      const heightChanged =
        Math.abs(layoutHeight - refs.layoutHeight) > ORIENTATION_DIMENSION_CHANGE_PX;
      const orientation =
        widthChanged && heightChanged
          ? currentOrientation
          : (refs.previousOrientation ?? currentOrientation);
      const layoutResized = adaptToBrowserZoom && refs.layoutWidth > 0 && visualHeight > 0 &&
        layoutWidth !== refs.layoutWidth && layoutHeight !== refs.layoutHeight;
      // Measure keyboard occlusion in layout pixels even during a pinch.
      const heightInLayout = adaptToBrowserZoom ? visualHeight * visualScale : visualHeight;
      const output = resolveStudentExamViewportPolicy({
        // Desktop page zoom changes both layout axes, even with an answer focused.
        previousStableHeight: layoutResized ? layoutHeight : refs.previousStableHeight,
        currentVisualHeight: heightInLayout,
        layoutHeight,
        editableFocused: refs.editableFocused,
        orientation,
        previousOrientation: refs.previousOrientation,
        keyboardOpen: refs.keyboardOpen,
      });
      const stableExamHeight = layoutResized && !output.keyboardOpen ? heightInLayout : output.stableExamHeight;

      refs.layoutWidth = layoutWidth;
      refs.layoutHeight = layoutHeight;
      refs.previousStableHeight = stableExamHeight;
      refs.previousOrientation = orientation;
      refs.keyboardOpen = output.keyboardOpen;

      setState((current) => {
        if (
          current.stableExamHeight === stableExamHeight &&
          current.visualViewportHeight === visualHeight &&
          current.visualViewportOffsetTop === offsetTop &&
          current.keyboardOpen === output.keyboardOpen
        ) {
          return current;
        }
        return {
          stableExamHeight,
          visualViewportHeight: visualHeight,
          visualViewportOffsetTop: offsetTop,
          keyboardOpen: output.keyboardOpen,
        };
      });
    };

    const onFocusIn = (event: FocusEvent) => {
      refs.editableFocused =
        event.target instanceof Element && isEditableElement(event.target);
      evaluate();
    };

    const onFocusOut = (event: FocusEvent) => {
      const nextTarget = event.relatedTarget;
      refs.editableFocused =
        nextTarget instanceof Element && isEditableElement(nextTarget);
      evaluate();
    };

    const visualViewport = window.visualViewport;
    window.addEventListener('resize', evaluate);
    window.addEventListener('orientationchange', evaluate);
    visualViewport?.addEventListener('resize', evaluate);
    visualViewport?.addEventListener('scroll', evaluate);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);

    evaluate();

    return () => {
      window.removeEventListener('resize', evaluate);
      window.removeEventListener('orientationchange', evaluate);
      visualViewport?.removeEventListener('resize', evaluate);
      visualViewport?.removeEventListener('scroll', evaluate);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [active, adaptToBrowserZoom]);

  return state;
}
