import { describe, expect, it } from "vitest";
import { cn } from "./utils";

describe("cn", () => {
  it("lets a caller's class override a component's class in the same group", () => {
    expect(cn("inline-flex h-9 px-4 py-2", "px-2")).toBe("inline-flex h-9 py-2 px-2");
    expect(cn("text-foreground/80", "text-muted-foreground/50")).toBe("text-muted-foreground/50");
  });

  it("keeps variant-scoped classes apart from their base and from other variants", () => {
    expect(cn("bg-accent hover:bg-accent", "hover:bg-muted/40")).toBe(
      "bg-accent hover:bg-muted/40",
    );
    expect(cn("p-4 sm:p-6", "lg:p-8")).toBe("p-4 sm:p-6 lg:p-8");
  });

  it("merges arbitrary values by the property they set", () => {
    expect(cn("text-[11px]", "text-sm")).toBe("text-sm");
    expect(cn("text-[11px]", "text-[var(--eclipse-glow)]")).toBe(
      "text-[11px] text-[var(--eclipse-glow)]",
    );
    expect(cn("max-h-[min(32rem,60dvh)]", "max-h-80")).toBe("max-h-80");
    expect(cn("rounded-md", "rounded-[1px]")).toBe("rounded-[1px]");
  });

  it("drops falsy inputs and honours conditional objects and arrays", () => {
    const disabled = false;

    expect(
      cn("p-4", disabled && "p-2", undefined, null, ["gap-2", { "p-6": true, "p-8": false }]),
    ).toBe("gap-2 p-6");
  });
});
