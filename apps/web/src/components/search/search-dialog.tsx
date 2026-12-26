import {
  Command,
  CommandDialog,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@fluncle/ui/components/command";
import {
  ArrowRightIcon,
  CaretRightIcon,
  ListMagnifyingGlassIcon,
  WaveformIcon,
} from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { SpotifyIcon } from "@/components/platform-icons";
import { SearchFilterChips } from "@/components/search/search-filter-chips";
import { SearchExampleGlyph } from "@/components/search/search-glyph";
import { anchorCredit, EntitySoundLine } from "@/components/search/search-results-list";
import {
  classifySearchQueryKind,
  emitDiscoveryEvent,
  emitDiscoveryFromHref,
} from "@/lib/discovery-events";
import { albumCoverAtSize, coverSrcSet } from "@/lib/media";
import { createPaletteSearchCommit } from "@/lib/palette-search-commit";
import {
  EMPTY_SEARCH,
  ENTITY_GROUPS,
  MIN_QUERY_LENGTH,
  SEARCH_EXAMPLES,
  type SearchEntity,
  type SearchHit,
  type SearchResponse,
  entityHref,
  hitHref,
  searchArchiveApiPath,
  searchPagePath,
} from "@/lib/search-results";
import { cn } from "@/lib/utils";

async function fetchSearch(q: string): Promise<SearchResponse> {
  const response = await fetch(searchArchiveApiPath(q));

  if (!response.ok) {
    return EMPTY_SEARCH;
  }

  return (await response.json()) as SearchResponse;
}

function Cover({ hit }: { hit: SearchHit }): ReactNode {
  if (!hit.albumImageUrl) {
    return <span aria-hidden="true" className="search-cover search-cover--empty" />;
  }

  return (
    <img
      alt=""
      className="search-cover"
      loading="lazy"
      sizes="2.25rem"
      src={hit.albumImageUrl}
      srcSet={coverSrcSet(hit.albumImageUrl, "source")}
    />
  );
}

function TrackRow({
  hit,
  onPick,
}: {
  hit: SearchHit;
  onPick: (hit: SearchHit) => void;
}): ReactNode {
  return (
    <CommandItem
      className={cn("search-row", !hit.certified && "search-row--unlit")}
      key={hit.trackId}
      onSelect={() => onPick(hit)}
      value={`${hit.trackId} ${hit.title} ${hit.artists.join(" ")}`}
    >
      <Cover hit={hit} />
      <span className="search-row-text">
        <span className="search-row-title">{hit.title}</span>
        <span className="search-row-artists">{hit.artists.join(", ")}</span>
      </span>

      <CommandShortcut className="search-row-tail">
        {hit.certified && hit.logId ? (
          <span className="search-row-coordinate">{hit.logId}</span>
        ) : hitHref(hit)?.external === false ? (
          <CaretRightIcon aria-hidden="true" className="search-row-out" size={16} weight="bold" />
        ) : (
          <SpotifyIcon className="search-row-out" />
        )}
      </CommandShortcut>
    </CommandItem>
  );
}

function EntityRow({
  entity,
  onPick,
}: {
  entity: SearchEntity;
  onPick: (entity: SearchEntity) => void;
}): ReactNode {
  return (
    <CommandItem
      className="search-row"
      onSelect={() => onPick(entity)}
      value={`${entity.kind}-${entity.slug}`}
    >
      {entity.imageUrl ? (
        <img
          alt=""
          className="search-cover"
          decoding="async"
          loading="lazy"
          src={albumCoverAtSize(entity.imageUrl, "small")}
        />
      ) : (
        <span aria-hidden="true" className="search-cover search-cover--empty" />
      )}
      <span className="search-row-text">
        <span className="search-row-title">{entity.name}</span>
        <EntitySoundLine entity={entity} />
      </span>
      <CommandShortcut className="search-row-tail">
        <ArrowRightIcon aria-hidden="true" className="search-jump-icon" />
      </CommandShortcut>
    </CommandItem>
  );
}

export function SearchDialog({
  onOpenChange,
  open,
  seed,
  takePendingInput,
}: {
  onOpenChange: (open: boolean) => void;
  open: boolean;

  seed?: { query: string; token: number };

  takePendingInput?: () => string;
}): ReactNode {
  const navigate = useNavigate();
  const [query, setQuery] = useState(seed?.query ?? "");
  const [debounced, setDebounced] = useState("");
  const exampleClick = useRef(false);
  const [searchCommit] = useState(() =>
    createPaletteSearchCommit((settled) =>
      emitDiscoveryEvent("discovery_search", { kind: classifySearchQueryKind(settled) }),
    ),
  );
  const seedToken = seed?.token;
  const seedQuery = seed?.query;

  useEffect(() => {
    if (seedToken === undefined || seedQuery === undefined) {
      return;
    }

    exampleClick.current = false;
    setQuery(seedQuery);

    setDebounced(seedQuery.trim());
  }, [seedQuery, seedToken]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = query.trim();

      setDebounced(next);
    }, 180);

    return () => clearTimeout(timer);
  }, [query]);

  useEffect(() => {
    if (!open) {
      searchCommit.commit(query, exampleClick.current);
      searchCommit.reset();
      exampleClick.current = false;
      setQuery("");
      setDebounced("");

      return;
    }

    searchCommit.settle(query, exampleClick.current);

    return searchCommit.cancelIdle;
  }, [open, query, searchCommit]);

  const enabled = debounced.length >= MIN_QUERY_LENGTH;
  const { data = EMPTY_SEARCH, isFetching } = useQuery({
    enabled,
    queryFn: () => fetchSearch(debounced),
    queryKey: ["search", debounced],

    refetchOnWindowFocus: false,
    staleTime: 60_000,
  });

  const close = useCallback(() => {
    searchCommit.commit(query, exampleClick.current);
    searchCommit.reset();
    exampleClick.current = false;
    onOpenChange(false);
    setQuery("");
    setDebounced("");
  }, [onOpenChange, query, searchCommit]);

  const goTo = useCallback(
    (to: string) => {
      close();
      void navigate({ to: to as never });
    },
    [close, navigate],
  );

  const pickEntity = useCallback(
    (entity: SearchEntity) => {
      const href = entityHref(entity);

      searchCommit.commit(query, exampleClick.current);
      emitDiscoveryFromHref(href);
      goTo(href);
    },
    [goTo, query, searchCommit],
  );

  const pick = useCallback(
    (hit: SearchHit) => {
      const destination = hitHref(hit);

      if (!destination) {
        return;
      }

      searchCommit.commit(query, exampleClick.current);
      emitDiscoveryFromHref(destination.href);

      if (destination.external) {
        close();
        window.open(destination.href, "_blank", "noopener,noreferrer");

        return;
      }

      goTo(destination.href);
    },
    [close, goTo, query, searchCommit],
  );

  const openPage = useCallback(() => goTo(searchPagePath(query.trim())), [query, goTo]);

  const showExamples = query.trim().length === 0;
  const nothing = enabled && !isFetching && data.results.length === 0 && data.entities.length === 0;

  const findings = useMemo(() => data.results.filter((hit) => hit.certified), [data.results]);
  const unlit = useMemo(() => data.results.filter((hit) => !hit.certified), [data.results]);

  const headUnlit = findings.length > 0 || data.entities.length > 0;

  const emptyCopy = useMemo(() => {
    if (data.kind === "coordinate") {
      return "No finding at that coordinate.";
    }

    return "Nothing out here.";
  }, [data.kind]);

  return (
    <CommandDialog
      className="search-dialog"
      description="Search Fluncle's archive by name, coordinate, or the sound of it."
      onOpenChange={(next) => (next ? onOpenChange(true) : close())}
      open={open}
      title="Search the archive"
    >
      <Command shouldFilter={false}>
        <CommandInput
          onFocus={() => {
            const typed = takePendingInput?.() ?? "";

            if (typed) {
              exampleClick.current = false;
              setQuery((current) => `${current}${typed}`);
            }
          }}
          onValueChange={(next) => {
            exampleClick.current = false;
            setQuery(next);
          }}
          placeholder="A name, a coordinate, or the sound of it…"
          value={query}
        />

        {showExamples ? (
          <div className="search-examples">
            {SEARCH_EXAMPLES.map((example) => (
              <button
                className="search-example"
                key={example.query}
                onClick={() => {
                  exampleClick.current = true;
                  emitDiscoveryEvent("discovery_example", { kind: example.icon });
                  setQuery(example.query);
                }}
                type="button"
              >
                <SearchExampleGlyph className="search-example-icon" icon={example.icon} />
                {example.query}
              </button>
            ))}
          </div>
        ) : undefined}

        {data.anchor ? (
          <p className="search-note">
            <WaveformIcon aria-hidden="true" className="search-note-icon" />
            Near <strong>{anchorCredit(data.anchor)}</strong>
          </p>
        ) : undefined}

        {data.degraded ? (
          <p className="search-note search-note--degraded">
            Reading by name only right now. These are the closest words I've got.
          </p>
        ) : undefined}

        {data.filters ? <SearchFilterChips filters={data.filters} /> : undefined}

        {nothing ? <p className="search-note search-note--empty">{emptyCopy}</p> : undefined}

        <CommandList>
          {ENTITY_GROUPS.map((group) => {
            const entities = data.entities.filter((entity) => entity.kind === group.kind);

            if (entities.length === 0) {
              return undefined;
            }

            return (
              <CommandGroup heading={group.heading} key={group.kind}>
                {entities.map((entity) => (
                  <EntityRow
                    entity={entity}
                    key={`${entity.kind}-${entity.slug}`}
                    onPick={pickEntity}
                  />
                ))}
              </CommandGroup>
            );
          })}

          {findings.length > 0 ? (
            <CommandGroup heading="Findings">
              {findings.map((hit) => (
                <TrackRow hit={hit} key={hit.trackId} onPick={pick} />
              ))}
            </CommandGroup>
          ) : undefined}

          {unlit.length > 0 ? (
            headUnlit ? (
              <CommandGroup heading="Tracks">
                {unlit.map((hit) => (
                  <TrackRow hit={hit} key={hit.trackId} onPick={pick} />
                ))}
              </CommandGroup>
            ) : (
              unlit.map((hit) => <TrackRow hit={hit} key={hit.trackId} onPick={pick} />)
            )
          ) : undefined}

          {enabled ? (
            <CommandGroup>
              <CommandItem
                className="search-row search-handoff"
                onSelect={openPage}
                value="__open-search-page"
              >
                <ListMagnifyingGlassIcon aria-hidden="true" className="search-handoff-icon" />
                <span className="search-row-text">
                  <span className="search-row-title">Open this search as a page</span>
                </span>
                <CommandShortcut className="search-row-tail">
                  <ArrowRightIcon aria-hidden="true" className="search-jump-icon" />
                </CommandShortcut>
              </CommandItem>
            </CommandGroup>
          ) : undefined}
        </CommandList>
      </Command>
    </CommandDialog>
  );
}
