/**
 * Configurable keyboard shortcut registry with visible conflict detection (UX06).
 */
export interface ShortcutBinding {
  id: string;
  label: string;
  keys: string;
  category: 'Navigation' | 'Editing' | 'Validation' | 'Workspace';
}

export const DEFAULT_SHORTCUTS: ShortcutBinding[] = [
  { id: 'commandPalette', label: 'Command Palette', keys: 'Ctrl+K', category: 'Navigation' },
  { id: 'quickJump', label: 'Quick Object Jump', keys: 'Ctrl+P', category: 'Navigation' },
  { id: 'findInView', label: 'Find in View / Tree', keys: 'Ctrl+F', category: 'Navigation' },
  { id: 'globalSearch', label: 'Global Search', keys: 'Ctrl+Shift+F', category: 'Navigation' },
  { id: 'navBack', label: 'Navigate Back', keys: 'Alt+ArrowLeft', category: 'Navigation' },
  { id: 'navForward', label: 'Navigate Forward', keys: 'Alt+ArrowRight', category: 'Navigation' },
  { id: 'duplicate', label: 'Safe Duplicate Object', keys: 'Ctrl+D', category: 'Editing' },
  { id: 'rename', label: 'Rename Object ID', keys: 'F2', category: 'Editing' },
  { id: 'focusInspector', label: 'Focus Property Inspector', keys: 'F4', category: 'Workspace' },
  { id: 'forceValidate', label: 'Force Full Validation', keys: 'F5', category: 'Validation' },
  { id: 'confirmDialog', label: 'Confirm Preview Dialog', keys: 'Ctrl+Enter', category: 'Editing' },
  { id: 'save', label: 'Save Changes', keys: 'Ctrl+S', category: 'Workspace' },
  { id: 'undo', label: 'Undo', keys: 'Ctrl+Z', category: 'Editing' },
  { id: 'redo', label: 'Redo', keys: 'Ctrl+Y', category: 'Editing' },
];

export function normalizeShortcutKeys(keys: string): string {
  const parts = keys
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean);
  const mods: string[] = [];
  let main = '';
  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === 'ctrl' || low === 'control' || low === 'cmd' || low === 'meta') {
      if (!mods.includes('Ctrl')) mods.push('Ctrl');
    } else if (low === 'shift') {
      if (!mods.includes('Shift')) mods.push('Shift');
    } else if (low === 'alt' || low === 'option') {
      if (!mods.includes('Alt')) mods.push('Alt');
    } else {
      main = part.length === 1 ? part.toUpperCase() : part;
    }
  }
  const order = ['Ctrl', 'Shift', 'Alt'];
  mods.sort((a, b) => order.indexOf(a) - order.indexOf(b));
  return [...mods, main].filter(Boolean).join('+');
}

export function eventToShortcut(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (e.ctrlKey || e.metaKey) mods.push('Ctrl');
  if (e.shiftKey) mods.push('Shift');
  if (e.altKey) mods.push('Alt');
  let key = e.key;
  if (key === ' ') key = 'Space';
  else if (key.length === 1) key = key.toUpperCase();
  return normalizeShortcutKeys([...mods, key].join('+'));
}

export interface ShortcutConflict {
  keys: string;
  bindingIds: string[];
  labels: string[];
}

export function detectShortcutConflicts(bindings: readonly ShortcutBinding[]): ShortcutConflict[] {
  const byKey = new Map<string, ShortcutBinding[]>();
  for (const binding of bindings) {
    const norm = normalizeShortcutKeys(binding.keys);
    if (!norm) continue;
    const list = byKey.get(norm) ?? [];
    list.push(binding);
    byKey.set(norm, list);
  }
  const conflicts: ShortcutConflict[] = [];
  for (const [keys, group] of byKey.entries()) {
    if (group.length > 1) {
      conflicts.push({
        keys,
        bindingIds: group.map((b) => b.id),
        labels: group.map((b) => b.label),
      });
    }
  }
  return conflicts;
}

export function matchShortcutAction(
  e: KeyboardEvent,
  bindings: readonly ShortcutBinding[],
): string | null {
  const pressed = eventToShortcut(e);
  for (const binding of bindings) {
    if (normalizeShortcutKeys(binding.keys) === pressed) {
      return binding.id;
    }
  }
  return null;
}
