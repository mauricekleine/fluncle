import { cronSurfaces, publicStatusCronSurfaces } from "@fluncle/registry";
import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { getStatusCronConfig, type ServiceCheckSampleRow } from "@/lib/server/status";
import {
  INFRA_SERVICE_LABELS,
  INFRA_SERVICE_SUBTITLES,
  ServiceRow,
  SELF_POSTED_AUTOMATION_ORDER,
  SERVICE_ORDER,
  serviceCheckedAtLabel,
  serviceLabel,
  serviceSubtitle,
} from "./status";

const infraServiceIds = [...SERVICE_ORDER, ...SELF_POSTED_AUTOMATION_ORDER];
const cronConfig = getStatusCronConfig();

describe("/status label coverage", () => {
  it("every non-registry infra probe carries an explicit label + subtitle", () => {
    for (const id of infraServiceIds) {
      expect(INFRA_SERVICE_LABELS[id], `${id}: missing an infra label`).toBeTruthy();
      expect(INFRA_SERVICE_SUBTITLES[id], `${id}: missing an infra subtitle`).toBeTruthy();

      expect(serviceLabel(id, cronConfig)).toBe(INFRA_SERVICE_LABELS[id]);
      expect(serviceSubtitle(id, cronConfig)).toBe(INFRA_SERVICE_SUBTITLES[id]);
    }
  });

  it("every public registry cron resolves its title + description from the registry", () => {
    const surfaces = publicStatusCronSurfaces();
    expect(cronConfig.order).toEqual(surfaces.map((surface) => surface.name));

    for (const surface of surfaces) {
      const name = surface.name;
      const label = serviceLabel(name, cronConfig);

      expect(label).toBe(surface.title);
      expect(label).not.toBe(name.slice("cron.".length));
      expect(serviceSubtitle(name, cronConfig)).toBe(surface.statusDescription);
      expect(cronConfig.rows[name]?.cadenceMs).toBe(surface.probeConfig?.cadenceMs);
      expect(cronConfig.rows[name]?.schedule).toEqual(surface.probeConfig?.schedule);
    }

    expect(JSON.parse(JSON.stringify(cronConfig))).toEqual(cronConfig);
  });

  it("sonar files as a service and its freshen timer as an ops automation", () => {
    expect(SERVICE_ORDER).toContain("sonar");
    expect(SELF_POSTED_AUTOMATION_ORDER).not.toContain("sonar");
    expect(cronConfig.order).not.toContain("sonar");

    expect(SELF_POSTED_AUTOMATION_ORDER).toContain("self-deploy-sonar");
    expect(SERVICE_ORDER).not.toContain("self-deploy-sonar");

    expect(serviceLabel("sonar", cronConfig)).toBe("Sonar");
    expect(serviceSubtitle("sonar", cronConfig)).toBe("the sonic-similarity engine");
    expect(serviceLabel("self-deploy-sonar", cronConfig)).toBe("Self-deploy (sonar)");
    expect(serviceSubtitle("self-deploy-sonar", cronConfig)).toBe(
      "the engine pulls a new build when apps/sonar changes",
    );
  });

  it("the infra maps hold ONLY non-registry ids (no cron leaked in)", () => {
    const cronNames = new Set(cronSurfaces().map((surface) => surface.name));
    for (const id of Object.keys(INFRA_SERVICE_LABELS)) {
      expect(cronNames.has(id), `${id}: a registry cron must not be in the infra map`).toBe(false);
    }
  });
});

describe("/status report age", () => {
  it("renders a never-reported row's absence once without inventing a timestamp", () => {
    const now = "2026-07-30T12:00:00.000Z";
    const html = renderToStaticMarkup(
      createElement(ServiceRow, {
        cronConfig,
        now,
        samples: [],
        service: {
          checked_at: null,
          latency_ms: null,
          message: "never reported",
          service: "self-deploy-sonar",
          since: null,
          status: "degraded",
        },
      }),
    );

    expect(html.match(/never reported/g)).toHaveLength(1);
    expect(html).toContain("no history yet");
    expect(html).not.toContain("as of");
    expect(html).not.toContain("<time");
    expect(serviceCheckedAtLabel(now)).toBe("as of Jul 30, 12:00 UTC");
  });
});

describe("/status uptime", () => {
  const oldest = "2026-07-30T10:00:00.000Z";

  function renderHistory(samples: ServiceCheckSampleRow[]) {
    const now = "2026-07-30T12:00:00.000Z";
    return renderToStaticMarkup(
      createElement(ServiceRow, {
        cronConfig,
        now,
        samples,
        service: {
          checked_at: now,
          latency_ms: null,
          message: null,
          service: "web",
          since: now,
          status: "ok",
        },
      }),
    );
  }

  it("pads short histories on the left and highlights only the latest check", () => {
    const html = renderHistory([
      { at: oldest, status: "down" },
      { status: "degraded" },
      { status: "ok" },
    ]);
    expect(html.match(/min-w-px/g)).toHaveLength(90);
    expect(html.match(/bg-muted-foreground\/10/g)).toHaveLength(87);
    expect(html.match(/animate-pulse/g)).toHaveLength(1);
    expect(html).toMatch(
      /bg-destructive.*bg-\[var\(--eclipse-glow\)\].*bg-primary motion-safe:animate-pulse/,
    );
    expect(html).toContain("33.3% uptime");
    expect(html).toContain("2h ago");
  });

  it("renders the same history when an older loader timestamps every check", () => {
    const first = { at: oldest, status: "down" } as const;
    expect(renderHistory([first, { status: "ok" }])).toBe(
      renderHistory([first, { at: "2026-07-30T11:00:00.000Z", status: "ok" }]),
    );
  });

  it("shows the latest 90 checks but counts all stored checks for uptime", () => {
    const html = renderHistory([
      { at: oldest, status: "down" },
      ...Array<ServiceCheckSampleRow>(90).fill({ status: "ok" }),
    ]);
    expect(html.match(/min-w-px/g)).toHaveLength(90);
    expect(html).not.toContain("bg-destructive");
    expect(html).toContain("98.9% uptime");
  });
});
