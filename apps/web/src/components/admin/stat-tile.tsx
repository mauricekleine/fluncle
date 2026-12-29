import { type ReactNode } from "react";

export function StatTile({
  accent,
  hint,
  icon,
  label,
  value,
}: {
  accent?: boolean;
  hint: ReactNode;
  icon: ReactNode;
  label: string;
  value: ReactNode;
}) {
  return (
    <div className="rounded-lg border border-border bg-card/60 p-4">
      <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <span className={accent ? "text-primary" : undefined}>{icon}</span>
        <span>{label}</span>
      </div>
      <div
        className={`mt-1 font-display text-2xl font-semibold tabular-nums ${accent ? "text-primary" : ""}`}
      >
        {value}
      </div>
      <div className="mt-1 text-xs text-muted-foreground">{hint}</div>
    </div>
  );
}
