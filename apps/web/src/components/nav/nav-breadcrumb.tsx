import { NavLink } from "@/components/nav/nav-links";
import { CaretRightIcon } from "@phosphor-icons/react";
import { type ReactNode } from "react";
import { siteUrl } from "@/lib/fluncle-links";
import { serializeJsonLd } from "@/lib/json-ld";
import { artistTitleLine } from "@/lib/log-prose";

const SEGMENTS: Record<string, { index?: string; label: string; opaqueLeaf?: true }> = {
  about: { label: "About" },
  account: { label: "Your account" },
  album: { index: "/albums", label: "Albums" },
  albums: { label: "Albums" },
  artist: { index: "/artists", label: "Artists" },
  artists: { label: "Artists" },
  chat: { label: "ChatDnB" },
  docs: { label: "Docs" },
  fresh: { label: "Fresh" },
  galaxies: { label: "Galaxies" },
  identity: { label: "Identity", opaqueLeaf: true },
  label: { index: "/labels", label: "Labels" },
  labels: { label: "Labels" },
  log: { label: "Log" },
  logbook: { label: "Logbook" },
  mixtapes: { label: "Mixtapes" },
  newsletter: { label: "Newsletter" },
  privacy: { label: "Privacy" },
  reach: { label: "Reach" },
  recommendations: { label: "Recommendations" },
  search: { label: "Search" },
  status: { label: "Status" },
  stories: { label: "Stories" },
  terms: { label: "Terms" },
  track: { index: "/tracks", label: "Tracks", opaqueLeaf: true },
  tracks: { label: "Tracks" },
};

export type Crumb = { label: string; to?: string };

function humanizeSlug(slug: string): string {
  if (/^[\d.]+[\dA-Za-z.]*$/.test(slug)) {
    return slug;
  }

  return slug
    .split("-")
    .map((word) => (word ? `${word.charAt(0).toUpperCase()}${word.slice(1)}` : word))
    .join(" ");
}

export function entityCrumbLabel(loaderData: unknown): string | undefined {
  if (typeof loaderData !== "object" || loaderData === null) {
    return undefined;
  }

  const { name, status, track } = loaderData as {
    name?: unknown;
    status?: unknown;
    track?: unknown;
  };

  if (status !== "found") {
    return undefined;
  }

  return typeof name === "string" && name.trim() ? name : trackCrumbLabel(track);
}

function trackCrumbLabel(track: unknown): string | undefined {
  if (typeof track !== "object" || track === null) {
    return undefined;
  }

  const { artists, title } = track as { artists?: unknown; title?: unknown };

  if (!Array.isArray(artists) || typeof title !== "string" || !title.trim()) {
    return undefined;
  }

  const names = artists.flatMap((artist: { name?: unknown } | null) =>
    typeof artist?.name === "string" ? [artist.name] : [],
  );

  return names.length > 0 ? artistTitleLine({ artists: names, title }) : undefined;
}

export function resolveCrumbs(pathname: string, leafLabel?: string, tail?: string): Crumb[] {
  const segments = pathname.split("/").filter(Boolean);
  const root = segments[0];

  if (!root) {
    return [];
  }

  const known = SEGMENTS[root];

  if (!known) {
    return [];
  }

  if (segments.length === 1) {
    return tail
      ? [{ label: known.label, to: `/${root}` }, { label: tail }]
      : [{ label: known.label }];
  }

  const hub = { label: known.label, to: known.index ?? `/${root}` };

  if (known.opaqueLeaf && !leafLabel) {
    return [hub];
  }

  const raw = decodeURIComponent(segments.slice(1).join("/"));
  const numbered = root === "newsletter" && /^\d+$/.test(raw);

  return [hub, { label: leafLabel ?? (numbered ? `#${raw}` : humanizeSlug(raw)) }];
}

export function NavBreadcrumb({
  leafLabel,
  pathname,
  tail,
}: {
  leafLabel?: string;
  pathname: string;

  tail?: string;
}): ReactNode {
  const crumbs = resolveCrumbs(pathname, leafLabel, tail);

  if (crumbs.length === 0) {
    return undefined;
  }

  const breadcrumbList = crumbs.some((crumb) => crumb.to)
    ? undefined
    : {
        "@context": "https://schema.org",
        "@type": "BreadcrumbList",
        itemListElement: [
          { "@type": "ListItem", item: `${siteUrl}/`, name: "Fluncle", position: 1 },
          ...crumbs.map((crumb, index) => ({
            "@type": "ListItem",
            name: crumb.label,
            position: index + 2,
            ...(crumb.to ? { item: `${siteUrl}${crumb.to}` } : {}),
          })),
        ],
      };

  return (
    <nav aria-label="Breadcrumb" className="nav-breadcrumb">
      <ol>
        {crumbs.map((crumb) => (
          <li key={crumb.label}>
            <CaretRightIcon aria-hidden="true" className="nav-breadcrumb-sep" weight="bold" />
            {crumb.to ? (
              <NavLink activeOptions={{ exact: true }} to={crumb.to as never}>
                {crumb.label}
              </NavLink>
            ) : (
              <span aria-current="page" className="nav-breadcrumb-tail">
                {crumb.label}
              </span>
            )}
          </li>
        ))}
      </ol>

      {breadcrumbList ? (
        <script
          dangerouslySetInnerHTML={{ __html: serializeJsonLd(breadcrumbList) }}
          type="application/ld+json"
        />
      ) : undefined}
    </nav>
  );
}
