import { Compartment, type Extension, type StateEffect } from '@codemirror/state'

export interface MarkdownEditorCompartments {
  placeholder: Compartment
  theme: Compartment
}

export function createMarkdownEditorCompartments(): MarkdownEditorCompartments {
  return {
    placeholder: new Compartment(),
    theme: new Compartment()
  }
}

export function createInitialSelection(doc: string): { anchor: number } {
  return { anchor: doc.length }
}

export interface EditableLikeElement {
  tagName?: string
  isContentEditable?: boolean
}

/**
 * Only auto-focus a newly mounted editor when explicitly requested AND the user is not
 * already typing inside another editable control (e.g. Lead composer while Worker mounts,
 * Sidebar search input, or QuickSwitcher).
 */
export function shouldAutoFocusEditor(
  autoFocus: boolean,
  activeElement: EditableLikeElement | null | undefined,
  isBody = false
): boolean {
  if (!autoFocus) return false
  if (!activeElement || isBody) return true
  if (activeElement.isContentEditable) return false
  const tag = (activeElement.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return false
  return true
}

export interface DeferredReconfigState {
  appliedPlaceholder: string
  appliedFontSize: number
  pendingPlaceholder: string | null
  pendingFontSize: number | null
}

export function createDeferredReconfigState(placeholder: string, fontSize: number): DeferredReconfigState {
  return {
    appliedPlaceholder: placeholder,
    appliedFontSize: fontSize,
    pendingPlaceholder: null,
    pendingFontSize: null
  }
}

/**
 * Computes Compartment reconfigure effects for placeholder updates without destroying EditorView.
 * Skips no-op updates and defers updates while IME composition is active (`composing === true`).
 */
export function planPlaceholderReconfig(
  state: DeferredReconfigState,
  compartments: MarkdownEditorCompartments,
  nextPlaceholder: string,
  composing: boolean,
  makePlaceholderExt: (text: string) => Extension
): StateEffect<unknown>[] {
  if (nextPlaceholder === state.appliedPlaceholder) {
    state.pendingPlaceholder = null
    return []
  }
  if (composing) {
    state.pendingPlaceholder = nextPlaceholder
    return []
  }
  state.appliedPlaceholder = nextPlaceholder
  state.pendingPlaceholder = null
  return [compartments.placeholder.reconfigure(makePlaceholderExt(nextPlaceholder))]
}

/**
 * Computes Compartment reconfigure effects for fontSize/theme updates without destroying EditorView.
 * Skips no-op updates and defers updates while IME composition is active (`composing === true`).
 */
export function planFontSizeReconfig(
  state: DeferredReconfigState,
  compartments: MarkdownEditorCompartments,
  nextFontSize: number,
  composing: boolean,
  makeThemeExt: (size: number) => Extension
): StateEffect<unknown>[] {
  if (nextFontSize === state.appliedFontSize) {
    state.pendingFontSize = null
    return []
  }
  if (composing) {
    state.pendingFontSize = nextFontSize
    return []
  }
  state.appliedFontSize = nextFontSize
  state.pendingFontSize = null
  return [compartments.theme.reconfigure(makeThemeExt(nextFontSize))]
}

/**
 * Flushes any placeholder/fontSize reconfigurations deferred during active IME composition.
 */
export function flushDeferredReconfigs(
  state: DeferredReconfigState,
  compartments: MarkdownEditorCompartments,
  makePlaceholderExt: (text: string) => Extension,
  makeThemeExt: (size: number) => Extension
): StateEffect<unknown>[] {
  const effects: StateEffect<unknown>[] = []
  if (state.pendingPlaceholder !== null && state.pendingPlaceholder !== state.appliedPlaceholder) {
    const next = state.pendingPlaceholder
    state.appliedPlaceholder = next
    state.pendingPlaceholder = null
    effects.push(compartments.placeholder.reconfigure(makePlaceholderExt(next)))
  } else {
    state.pendingPlaceholder = null
  }
  if (state.pendingFontSize !== null && state.pendingFontSize !== state.appliedFontSize) {
    const next = state.pendingFontSize
    state.appliedFontSize = next
    state.pendingFontSize = null
    effects.push(compartments.theme.reconfigure(makeThemeExt(next)))
  } else {
    state.pendingFontSize = null
  }
  return effects
}
