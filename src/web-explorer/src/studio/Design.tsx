import { useMemo, useState } from 'react';
import { ArrowRight, CornerDownRight, Plus } from 'lucide-react';
import {
  ancestors,
  assistants,
  caption,
  records,
  requirementTree,
  type Assistant,
} from './authoring';
import { label, type Row, type View, type State, type Data } from './model';
import './overview.css';
import type { Launch } from './Wizard';

type Props = {
  rows: Row[];
  view: View;
  selected: string;
  scope: string;
  enter: (id: string) => void;
  launch?: (wizard: Launch) => void;
  pick: (id: string) => void;
  traceIndex?: TraceIndex;
};

export function DesignBar({ rows, view, scope, selected, launch, enter }: Props) {
  const item = rows.find((r) =>