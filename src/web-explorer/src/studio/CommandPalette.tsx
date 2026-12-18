import { useEffect, useMemo, useRef, useState } from 'react';
import { AlertTriangle, Command, Keyboard, Search, X } from 'lucide-react';
import type { Row } from './model';
import {
  DEFAULT_SHORTCUTS,
  type ShortcutBinding,
  detectShortcutConflicts,
  normalizeShortcutKeys,
} from './shortcuts';

export interface PaletteCommand {
  id: string;
  label: string;
  shortcut?: string;
  category: string;
  run: () => void;
}

export interface CommandPaletteProps {
  mode: 'commands' | 'jump' | 'shortcuts';
  rows: readonly Row[];
  commands: readonly PaletteCommand[];
  shortcuts: readonly ShortcutBinding[];
  onUpdateShortcuts: (next: ShortcutBinding[]) => void;
  onJump: (id: string) => void;
  onClose: () => void;
}

export function CommandPalette({
  mode: initialMode,
  rows,
  commands,
  shortcuts,
  onUpdateShortcuts,
  onJump,
  onClose,
}: CommandPaletteProps) {
  const [mode, setMode] = useState<'commands' | 'jump' | 'shortcuts'>(initialMode);
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setMode(initialMode);
    setQuery('');
    setActiveIndex(0);
    requestAnimationFrame(() => inputRef.current?.focus());
  }, [initialMode]);

  const conflicts = useMemo(() => detectShortcutConflicts(shortcuts), [shortcuts]);
  const conflictIds = useMemo(
    () => new Set(conflicts.flatMap((c) => c.bindingIds)),
    [conflicts],
  );

  const filteredCommands = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (c) =>
        c.label.toLowerCase().includes(q) ||
        c.category.toLowerCase().includes(q) ||
        (c.shortcut?.toLowerCase().includes(q) ?? false),
    );
  }, [commands, query]);

  // UX06-AC1: Search by ID, name, title, and bilingual Chinese/English description
  const filteredObjects = useMemo(() => {
    const q = query.trim().toLowerCase();
    const list = rows.filter((r) => r.kind !== 'project');
    if (!q) return list.slice(0, 60);
    const tokens = q.split(/\s+/).filter(Boolean);
    return list
      .filter((r) => {
        const hay = [
          r.id,
          r.kind,
          r.file,
          r.data.name,
          r.data.title,
          r.data.description,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        return tokens.every((tok) => hay.includes(tok));
      })
      .slice(0, 80);
  }, [rows, query]);

  const activeItemsCount =
    mode === 'commands' ? filteredCommands.length : mode === 'jump' ? filteredObjects.length : 0;

  useEffect(() => {
    setActiveIndex(0);
  }, [query, mode]);

  function executeCurrent() {
    if (mode === 'commands') {
      const cmd = filteredCommands[activeIndex];
      if (cmd) {
        onClose();
        cmd.run();
      }
    } else if (mode === 'jump') {
      const row = filteredObjects[activeIndex];
      if (row) {
        onClose();
        onJump(row.id);
      }
    }
  }

  return (
    <div className="shade" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={
          mode === 'commands'
            ? 'Command Palette'
            : mode === 'jump'
              ? 'Quick Object Jump'
              : 'Keyboard Shortcuts'
        }
        className="modal commandPalette"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.preventDefault();
            onClose();
          } else if (e.key === 'ArrowDown' && activeItemsCount > 0) {
            e.preventDefault();
            setActiveIndex((i) => (i + 1) % activeItemsCount);
          } else if (e.key === 'ArrowUp' && activeItemsCount > 0) {
            e.preventDefault();
            setActiveIndex((i) => (i - 1 + activeItemsCount) % activeItemsCount);
          } else if (e.key === 'Enter' && mode !== 'shortcuts') {
            e.preventDefault();
            executeCurrent();
          }
        }}
      >
        <div className="paletteHeader inline">
          <div className="paletteTabs inline" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'commands'}
              className={mode === 'commands' ? 'active' : ''}
              onClick={() => setMode('commands')}
            >
              <Command size={13} /> Commands
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'jump'}
              className={mode === 'jump' ? 'active' : ''}
              onClick={() => setMode('jump')}
            >
              <Search size={13} /> Jump to Object
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'shortcuts'}
              className={mode === 'shortcuts' ? 'active' : ''}
              onClick={() => setMode('shortcuts')}
            >
              <Keyboard size={13} /> Shortcuts
              {conflicts.length > 0 && (
                <span className="conflictPill">{conflicts.length} conflict</span>
              )}
            </button>
          </div>
          <span />
          <button type="button" aria-label="Close palette" onClick={onClose}>
            <X size={15} />
          </button>
        </div>

        {mode !== 'shortcuts' && (
          <div className="paletteSearch inline">
            <Search size={14} aria-hidden="true" />
            <input
              ref={inputRef}
              aria-label={mode === 'commands' ? 'Filter commands' : 'Search objects by ID, name, or description'}
              placeholder={
                mode === 'commands'
                  ? 'Type a command (e.g. Validate, Matrices, TSV, Duplicate)…'
                  : 'Jump by ID, name, or Chinese/English description…'
              }
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>
        )}

        <div className="paletteBody">
          {mode === 'commands' && (
            <ul className="paletteList" role="listbox" aria-label="Commands">
              {filteredCommands.map((cmd, idx) => (
                <li key={cmd.id} role="option" aria-selected={idx === activeIndex}>
                  <button
                    type="button"
                    className={idx === activeIndex ? 'active' : ''}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      onClose();
                      cmd.run();
                    }}
                  >
                    <span className="paletteCategory">{cmd.category}</span>
                    <span className="paletteLabel">{cmd.label}</span>
                    {cmd.shortcut && <kbd>{cmd.shortcut}</kbd>}
                  </button>
                </li>
              ))}
              {!filteredCommands.length && <li className="paletteEmpty">No matching commands.</li>}
            </ul>
          )}

          {mode === 'jump' && (
            <ul className="paletteList" role="listbox" aria-label="Objects">
              {filteredObjects.map((row, idx) => (
                <li key={row.id} role="option" aria-selected={idx === activeIndex}>
                  <button
                    type="button"
                    className={idx === activeIndex ? 'active' : ''}
                    onMouseEnter={() => setActiveIndex(idx)}
                    onClick={() => {
                      onClose();
                      onJump(row.id);
                    }}
                  >
                    <span className="paletteCategory">{row.kind}</span>
                    <span className="paletteLabel">
                      <strong>{String(row.data.name || row.data.title || row.id)}</strong>{' '}
                      <code>{row.id}</code>
                      {row.data.description && (
                        <small className="paletteDesc"> — {String(row.data.description)}</small>
                      )}
                    </span>
                  </button>
                </li>
              ))}
              {!filteredObjects.length && <li className="paletteEmpty">No matching objects.</li>}
            </ul>
          )}

          {mode === 'shortcuts' && (
            <div className="shortcutsEditor">
              {conflicts.length > 0 && (
                <div className="shortcutConflictBanner" role="alert">
                  <AlertTriangle size={14} />
                  <span>
                    Shortcut conflict detected:{' '}
                    {conflicts.map((c) => `${c.keys} (${c.labels.join(' / ')})`).join('; ')}
                  </span>
                </div>
              )}
              <table className="shortcutsTable">
                <thead>
                  <tr>
                    <th>Action</th>
                    <th>Category</th>
                    <th>Shortcut</th>
                  </tr>
                </thead>
                <tbody>
                  {shortcuts.map((binding) => {
                    const hasConflict = conflictIds.has(binding.id);
                    return (
                      <tr key={binding.id} className={hasConflict ? 'conflictRow' : ''}>
                        <td>{binding.label}</td>
                        <td>{binding.category}</td>
                        <td>
                          <input
                            aria-label={`Shortcut for ${binding.label}`}
                            value={binding.keys}
                            onChange={(e) => {
                              const nextVal = e.target.value;
                              onUpdateShortcuts(
                                shortcuts.map((s) =>
                                  s.id === binding.id
                                    ? { ...s, keys: nextVal }
                                    : s,
                                ),
                              );
                            }}
                            onBlur={(e) => {
                              const norm = normalizeShortcutKeys(e.target.value);
                              onUpdateShortcuts(
                                shortcuts.map((s) =>
                                  s.id === binding.id ? { ...s, keys: norm || s.keys } : s,
                                ),
                              );
                            }}
                          />
                          {hasConflict && <span className="conflictTag">Conflict</span>}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="inline">
                <button
                  type="button"
                  onClick={() => onUpdateShortcuts(DEFAULT_SHORTCUTS.map((s) => ({ ...s })))}
                >
                  Reset defaults
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
