import type { BudgetDimension, InitWizardState } from "../initWizardState";

export const BUDGET_DIMENSIONS: ReadonlyArray<{
  key: BudgetDimension;
  label: string;
}> = [
  { key: "network", label: "Network" },
  { key: "power", label: "Power" },
  { key: "compute", label: "Compute" },
];

export const DEFAULT_BUDGET_THRESHOLDS: Readonly<
  Record<BudgetDimension, readonly [number, number]>
> = {
  network: [70, 85],
  power: [80, 95],
  compute: [80, 95],
};

export function isValidSlugId(raw: string): boolean {
  return /^[a-z0-9][a-z0-9_-]*$/.test(raw);
}

// Mirrors authoritative CODEOWNERS handle rules in crates/arction-core/src/codeowners.rs
function isGithubSlugSegment(seg: string): boolean {
  return (
    seg.length > 0 && /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/.test(seg)
  );
}

function isValidEmailHandle(raw: string): boolean {
  const atIndex = raw.indexOf("@");
  if (atIndex <= 0 || raw.indexOf("@", atIndex + 1) !== -1) return false;
  const local = raw.slice(0, atIndex);
  const domain = raw.slice(atIndex + 1);
  if (!local || !domain || /[\s@#/]/.test(local)) return false;
  const labels = domain.split(".");
  return (
    labels.length >= 2 &&
    labels.every((l) => l.length > 0 && !/[\s@#/]/.test(l))
  );
}

export function isValidGithubHandle(raw: string): boolean {
  if (!raw || /[\s#]/.test(raw)) return false;
  if (!raw.startsWith("@") && raw.includes("@")) {
    return isValidEmailHandle(raw);
  }
  const slug = raw.startsWith("@") ? raw.slice(1) : raw;
  const parts = slug.split("/");
  if (parts.length === 1) return isGithubSlugSegment(parts[0]);
  if (parts.length === 2) {
    return isGithubSlugSegment(parts[0]) && isGithubSlugSegment(parts[1]);
  }
  return false;
}

export function isPlaceholderOrgHandle(raw: string): boolean {
  const trimmed = raw.trim();
  return /^@?org\//i.test(trimmed);
}

export interface GovernanceValidation {
  errors: string[];
  invalidTeamIds: Set<number>;
  invalidTeamHandles: Set<number>;
  invalidDomainIds: Set<number>;
  placeholderOrgTeams: string[];
}

function validateEntitySlugId(
  rawId: string,
  entityLabel: string,
  idx: number,
  seenIds: Set<string>,
  invalidIds: Set<number>,
  errors: string[],
): void {
  const id = rawId.trim();
  if (!id) {
    invalidIds.add(idx);
    errors.push(`${entityLabel} ${idx + 1} ID is required.`);
  } else if (!isValidSlugId(id)) {
    invalidIds.add(idx);
    errors.push(
      `${entityLabel} ${idx + 1} ID '${id}' must be a valid slug (lowercase letters, digits, '-', '_').`,
    );
  } else if (seenIds.has(id)) {
    invalidIds.add(idx);
    errors.push(`Duplicate ID '${id}' on ${entityLabel} ${idx + 1}.`);
  } else {
    seenIds.add(id);
  }
}

export function validateGovernanceStep(
  state: InitWizardState,
): GovernanceValidation {
  const errors: string[] = [];
  const invalidTeamIds = new Set<number>();
  const invalidTeamHandles = new Set<number>();
  const invalidDomainIds = new Set<number>();
  const placeholderOrgTeams: string[] = [];
  const seenIds = new Set<string>();

  state.teams.forEach((team, idx) => {
    validateEntitySlugId(team.id, "Team", idx, seenIds, invalidTeamIds, errors);

    const handle = team.github_team.trim();
    if (handle) {
      if (!isValidGithubHandle(handle)) {
        invalidTeamHandles.add(idx);
        errors.push(
          `Team ${idx + 1} GitHub Team '${handle}' is invalid (expected '@org/team', '@user', or email without spaces or '#').`,
        );
      } else if (isPlaceholderOrgHandle(handle)) {
        placeholderOrgTeams.push(
          `${team.id.trim() || `Team ${idx + 1}`} (${handle})`,
        );
      }
    }
  });

  state.domains.forEach((domain, idx) => {
    validateEntitySlugId(
      domain.id,
      "Domain",
      idx,
      seenIds,
      invalidDomainIds,
      errors,
    );
  });

  return {
    errors,
    invalidTeamIds,
    invalidTeamHandles,
    invalidDomainIds,
    placeholderOrgTeams,
  };
}

export interface ConfigValidation {
  errors: string[];
  invalidPowerModes: Set<number>;
  invalidBudgets: Set<BudgetDimension>;
  invalidPowerModeBudgets: Set<string>;
}

function parseThresholdInput(raw: string): {
  value: number | null;
  invalid: boolean;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { value: null, invalid: false };
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { value: null, invalid: true };
  }
  return { value: parsed, invalid: false };
}

function validateThresholdPair(
  rawWarn: string,
  rawErr: string,
  defaultWarn: number,
  defaultErr: number,
  label: string,
  errors: string[],
): { valid: boolean; resolvedWarn: number; resolvedErr: number } {
  const w = parseThresholdInput(rawWarn);
  const e = parseThresholdInput(rawErr);
  if (w.invalid || e.invalid) {
    errors.push(`${label} thresholds must be non-negative numbers.`);
    return { valid: false, resolvedWarn: defaultWarn, resolvedErr: defaultErr };
  }
  const effWarn = w.value ?? defaultWarn;
  const effErr = e.value ?? defaultErr;
  if (effWarn > effErr) {
    errors.push(`${label} Warning (${effWarn}%) must be <= Error (${effErr}%).`);
    return { valid: false, resolvedWarn: effWarn, resolvedErr: effErr };
  }
  return { valid: true, resolvedWarn: effWarn, resolvedErr: effErr };
}

export function validateConfigStep(state: InitWizardState): ConfigValidation {
  const errors: string[] = [];
  const invalidPowerModes = new Set<number>();
  const invalidBudgets = new Set<BudgetDimension>();
  const invalidPowerModeBudgets = new Set<string>();
  const seenModes = new Set<string>();

  state.powerModes.forEach((rawMode, idx) => {
    const mode = rawMode.trim();
    if (!mode) {
      invalidPowerModes.add(idx);
      errors.push(`PowerMode ${idx + 1} cannot be empty.`);
    } else if (!isValidSlugId(mode)) {
      invalidPowerModes.add(idx);
      errors.push(
        `PowerMode '${mode}' must be a valid slug (lowercase letters, digits, '-', '_').`,
      );
    } else if (seenModes.has(mode)) {
      invalidPowerModes.add(idx);
      errors.push(`Duplicate PowerMode '${mode}'.`);
    } else {
      seenModes.add(mode);
    }
  });

  let resolvedPowerWarn = DEFAULT_BUDGET_THRESHOLDS.power[0];
  let resolvedPowerErr = DEFAULT_BUDGET_THRESHOLDS.power[1];

  for (const { key, label } of BUDGET_DIMENSIONS) {
    const draft = state.budgets[key];
    const [defaultWarn, defaultErr] = DEFAULT_BUDGET_THRESHOLDS[key];
    const result = validateThresholdPair(
      draft.warn,
      draft.err,
      defaultWarn,
      defaultErr,
      label,
      errors,
    );
    if (!result.valid) {
      invalidBudgets.add(key);
    }
    if (key === "power") {
      resolvedPowerWarn = result.resolvedWarn;
      resolvedPowerErr = result.resolvedErr;
    }
  }

  for (const mode of seenModes) {
    const draft = state.powerModeBudgets[mode];
    if (!draft || (!draft.warn.trim() && !draft.err.trim())) continue;
    const result = validateThresholdPair(
      draft.warn,
      draft.err,
      resolvedPowerWarn,
      resolvedPowerErr,
      `PowerMode '${mode}'`,
      errors,
    );
    if (!result.valid) {
      invalidPowerModeBudgets.add(mode);
    }
  }

  return {
    errors,
    invalidPowerModes,
    invalidBudgets,
    invalidPowerModeBudgets,
  };
}
