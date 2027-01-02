import type { Problem } from "../types";

export function ProblemPills({ problems }: { problems: Problem[] }) {
  if (!problems.length) {
    return <span className="arction-matrix-pill arction-matrix-pill--ok">OK</span>;
  }
  return (
    <div className="arction-matrix-problems">
      {problems.map((p, i) => (
        <span
          key={`${p.code}:${i}`}
          title={p.message}
          className={`arction-matrix-pill arction-matrix-pill--${p.severity === "error" ? "err" : "warn"}`}
        >
          {p.code}
        </span>
      ))}
    </div>
  );
}
