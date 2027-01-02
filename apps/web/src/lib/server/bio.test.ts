import { beforeEach, describe, expect, it, vi } from "vitest";
import { maskEntityName } from "./voice-check";

const execute = vi.fn();

vi.mock("./db", () => ({
  getDb: async () => ({ execute }),
  typedRow: (rows: unknown[]) => rows[0],
  typedRows: (rows: unknown[]) => rows,
}));

const readOptionalEnv = vi.fn();

vi.mock("./env", () => ({
  readEnv: (...args: unknown[]) => readOptionalEnv(...args),
  readOptionalEnv: (...args: unknown[]) => readOptionalEnv(...args),
}));

const {
  acceptFinalDraftBio,
  buildEntityBioPrompt,
  buildEntityFactsQuery,
  fetchEntityFacts,
  gateBioText,
} = await import("./bio");

beforeEach(() => {
  execute.mockReset().mockRejectedValue(new Error("store down"));
  readOptionalEnv.mockReset();
});

const GOOD_BIO =
  "One of the names I keep coming back to when the rollers need to breathe. The drums do the talking, and I have logged enough of them to trust the stamp.";

function codeOf(run: () => unknown): string {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code ?? "(no code)";
  }

  return "(did not throw)";
}

const CALIBRE = "Calibre";

describe("gateBioText", () => {
  it("passes a clean, dry entity bio", () => {
    expect(gateBioText(GOOD_BIO, CALIBRE)).toBe(GOOD_BIO);
  });

  it("trims surrounding whitespace", () => {
    expect(gateBioText(`  ${GOOD_BIO}  `, CALIBRE)).toBe(GOOD_BIO);
  });

  it("throws no_bio for a non-string / empty", () => {
    expect(codeOf(() => gateBioText(undefined, CALIBRE))).toBe("no_bio");
    expect(codeOf(() => gateBioText(42, CALIBRE))).toBe("no_bio");
    expect(codeOf(() => gateBioText("   ", CALIBRE))).toBe("no_bio");
  });

  it("throws bio_too_short below the floor", () => {
    expect(codeOf(() => gateBioText("A producer.", CALIBRE))).toBe("bio_too_short");
  });

  it("throws bio_too_long over the 500-char ceiling", () => {
    expect(codeOf(() => gateBioText("ok ".repeat(260), CALIBRE))).toBe("bio_too_long");
  });

  it("accepts a paragraph up to the ceiling (looser than the note's 280 budget)", () => {
    const paragraph =
      "A stamp I trust when the night wants weight without noise, patient and certain in a way the loud imprints never quite land. " +
      "The tracks I have logged from it hold their nerve through the drop and keep their shape after it. " +
      "When one turns up in a set, the crew know before I say a word.";
    expect(paragraph.length).toBeGreaterThan(280);
    expect(paragraph.length).toBeLessThanOrEqual(500);
    expect(gateBioText(paragraph, CALIBRE)).toBe(paragraph);
  });

  it("rejects a banned identity word (voice_gate)", () => {
    expect(
      codeOf(() =>
        gateBioText("A clean transmission of rolling menace, and I have logged plenty.", CALIBRE),
      ),
    ).toBe("voice_gate");
  });

  it("ACCEPTS earthly geography — the factual dossier register names a real place plainly", () => {
    const withCity = "Netsky is a drum and bass producer from Belgium. He has released widely.";
    expect(gateBioText(withCity, "Netsky")).toBe(withCity);

    const withLondon =
      "Hospital Records is a drum and bass label run out of London since the 1990s.";
    expect(gateBioText(withLondon, "Hospital Records")).toBe(withLondon);
  });

  it("returns a realistic factual bio naming geography, trimmed", () => {
    const factual =
      "Calibre is the alias of Dominick Martin, a drum and bass producer from Belfast. He runs the Signature Recordings label and is known for a warm, rolling sound.";
    expect(gateBioText(`  ${factual}  `, CALIBRE)).toBe(factual);
  });

  it("rejects an exclamation mark — the Dry Rule (voice_gate)", () => {
    expect(codeOf(() => gateBioText(`${GOOD_BIO.slice(0, -1)}!`, CALIBRE))).toBe("voice_gate");
  });

  it('rejects "we"-as-company (voice_gate)', () => {
    expect(
      codeOf(() =>
        gateBioText(
          "We keep coming back to this one because the rollers breathe the way they do.",
          CALIBRE,
        ),
      ),
    ).toBe("voice_gate");
  });
});

describe("gateBioText refuses a bio that reports its own gaps", () => {
  const refused = [
    "20 Below Zero EP is a drum & bass EP release. No confirmed artist, label, or release year attaches to it in the available record.",
    "Blue EP turns up in listener rundowns of the genre, though its artist, label, and release year aren't confirmed here.",
    "The gathered facts don't support a bio for this album. Writing anything beyond the title would require inventing facts.",
    "Fix is a drum and bass record label. No further details are on record.",
    "The Chrome EP is a drum & bass release. Beyond the title and genre, specific credits for this EP are not established.",
    "Dark Industry is a drum and bass label. Little else about its founding, roster or base is publicly documented.",
    "The Dark Defender is an album for which verified artist, label, and release details are not on record.",
    "Relentless is a drum & bass album. Details beyond genre and name are thin.",
  ];

  it.each(refused)("refuses: %s", (bio) => {
    expect(codeOf(() => gateBioText(bio, CALIBRE))).toBe("voice_gate");
  });

  const accepted = [
    "Soulvent Records is an independent drum and bass label based in East London, established in 2013.",
    "Flexout 2024 places established label residents Teej and Amoss alongside newer artists Samath and Vektah.",
    "Kniteforce Again puts out limited 12-inch black vinyl. Its stated aim is to bring back the spirit of the rave era.",
    "From the Vaults collects material the band had on hand but had not issued before.",
    "Charge Recordings is a drum and bass label. The catalogue is available exclusively on Beatport.",
    "One Nation Records gives its artists a platform rather than chasing an established roster.",
  ];

  it.each(accepted)("keeps: %s", (bio) => {
    expect(gateBioText(bio, CALIBRE)).toBe(bio);
  });

  it("names the phrase without breaking the reason the sweep feeds back", () => {
    const { violations } = acceptFinalDraftBio(
      'Fate is an album. No release called "Fate", on any label, is confirmed.',
      CALIBRE,
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]?.word).toBe("No release called Fate , on any label, is confirmed");
  });

  it("does not judge the entity's own name", () => {
    const bio =
      "Unconfirmed is a drum and bass producer from Bristol with a run of 12-inch releases.";

    expect(gateBioText(bio, "Unconfirmed")).toBe(bio);
  });
});

describe("maskEntityName (what the scanner is allowed to see)", () => {
  it("masks every case-insensitive occurrence of the full name", () => {
    expect(maskEntityName("Future Signal is future signal.", "Future Signal")).toBe("  is  .");
  });

  it("leaves the text alone when the name does not appear", () => {
    expect(maskEntityName("A rolling stamp I trust.", "Calibre")).toBe("A rolling stamp I trust.");
  });

  it("leaves the text alone for a blank name (no name, nothing exempt)", () => {
    expect(maskEntityName("A rolling stamp I trust.", "   ")).toBe("A rolling stamp I trust.");
  });

  it("escapes regex metacharacters in a name rather than interpreting them", () => {
    expect(maskEntityName("Sub Focus (UK) rolls.", "Sub Focus (UK)")).toBe("  rolls.");
    expect(maskEntityName("A.B.C. rolls.", "A.B.C.")).toBe("  rolls.");
  });

  it("does NOT mask inside a longer word (the short-name case)", () => {
    expect(
      maskEntityName("Sign cut through the signal, and the signals keep coming.", "Sign"),
    ).toBe("  cut through the signal, and the signals keep coming.");
  });

  it("does NOT mask inside a longer word when the name ends in punctuation", () => {
    expect(maskEntityName("The transmission: arrived late.", "Mission:")).toBe(
      "The transmission: arrived late.",
    );

    expect(maskEntityName("Mission: arrived late.", "Mission:")).toBe("  arrived late.");
  });

  it("still masks a name that ENDS in punctuation followed by a letter", () => {
    expect(
      maskEntityName(
        "Jungle Sound: The Bassline Strikes Back! is a compilation.",
        "Jungle Sound: The Bassline Strikes Back!",
      ),
    ).toBe("  is a compilation.");
  });
});

describe("gateBioText + the name exemption (the three production loops)", () => {
  it("PASSES an artist whose own name carries a banned word", () => {
    const bio =
      "Future Signal is a drum and bass producer with a long run of releases behind him. The drums do the talking, and I have logged enough of them to trust the stamp.";
    expect(gateBioText(bio, "Future Signal")).toBe(bio);
  });

  it("PASSES a label whose own name carries a banned word", () => {
    const bio =
      "Invaderz Transmissions is a drum and bass imprint with a taste for the heavier end. The records I have logged from it hold their nerve through the drop.";
    expect(gateBioText(bio, "Invaderz Transmissions")).toBe(bio);
  });

  it("PASSES an album whose own title carries an exclamation mark (the Dry Rule)", () => {
    const bio =
      "Jungle Sound: The Bassline Strikes Back! is a compilation that pulls the older end of the sound back into the room. The cuts I have logged off it still hit.";
    expect(gateBioText(bio, "Jungle Sound: The Bassline Strikes Back!")).toBe(bio);
  });

  it("STILL REJECTS the banned word used generically elsewhere in the same bio", () => {
    expect(
      codeOf(() =>
        gateBioText(
          "Future Signal is a drum and bass producer. Every record is a signal that the night is turning, and I have logged plenty.",
          "Future Signal",
        ),
      ),
    ).toBe("voice_gate");
  });

  it("STILL REJECTS an exclamation mark Fluncle wrote, on an entity whose title contains one", () => {
    expect(
      codeOf(() =>
        gateBioText(
          "Jungle Sound: The Bassline Strikes Back! is a compilation, and the cuts still hit!",
          "Jungle Sound: The Bassline Strikes Back!",
        ),
      ),
    ).toBe("voice_gate");
  });

  it("STILL REJECTS a banned word the entity's SHORT name is merely a prefix of", () => {
    expect(
      codeOf(() =>
        gateBioText(
          "Sign is a drum and bass producer whose records cut through the signal of a busy night, and I have logged plenty.",
          "Sign",
        ),
      ),
    ).toBe("voice_gate");
  });

  it("STILL REJECTS a banned word the entity's punctuated name is a suffix of", () => {
    expect(
      codeOf(() =>
        gateBioText(
          "Mission: is a drum and bass imprint, and every transmission: from it lands the same way.",
          "Mission:",
        ),
      ),
    ).toBe("voice_gate");
  });

  it("fully amnesties a banned word when the entity's WHOLE name is that word (accepted cost)", () => {
    const bio =
      "Signal is a drum and bass producer with a long run of releases behind him. The drums do the talking, and I have logged enough to trust the stamp.";
    expect(gateBioText(bio, "Signal")).toBe(bio);
  });

  it("REJECTS a partial-name reference (the exemption is the full name only)", () => {
    expect(
      codeOf(() =>
        gateBioText(
          "Signal is a drum and bass producer with a long run of releases behind him, and the drums do the talking.",
          "Future Signal",
        ),
      ),
    ).toBe("voice_gate");
  });

  it("still measures LENGTH on the whole bio, name included", () => {
    expect(codeOf(() => gateBioText("Future Signal.", "Future Signal"))).toBe("bio_too_short");
  });
});

describe("acceptFinalDraftBio", () => {
  it("returns a clean bio with NO violations (an ordinary write, no marker)", () => {
    expect(acceptFinalDraftBio(GOOD_BIO, CALIBRE)).toEqual({ bio: GOOD_BIO, violations: [] });
  });

  it("ACCEPTS a bio the voice scan refuses, and reports why", () => {
    const refused = "A clean transmission of rolling menace, and I have logged plenty.";
    const accepted = acceptFinalDraftBio(refused, CALIBRE);

    expect(accepted.bio).toBe(refused);
    expect(accepted.violations).toHaveLength(1);
    expect(accepted.violations[0]?.word).toBe("transmission");
  });

  it("runs the SAME name exemption, so it never reports the entity's own name back", () => {
    const bio =
      "Future Signal is a drum and bass producer with a long run of releases behind him. The drums do the talking, and I have logged enough of them to trust the stamp.";
    expect(acceptFinalDraftBio(bio, "Future Signal").violations).toEqual([]);
  });

  it("STILL enforces the structural bounds — those are not voice judgments", () => {
    expect(codeOf(() => acceptFinalDraftBio(undefined, CALIBRE))).toBe("no_bio");
    expect(codeOf(() => acceptFinalDraftBio("   ", CALIBRE))).toBe("no_bio");
    expect(codeOf(() => acceptFinalDraftBio("A producer.", CALIBRE))).toBe("bio_too_short");
    expect(codeOf(() => acceptFinalDraftBio("ok ".repeat(260), CALIBRE))).toBe("bio_too_long");
  });
});

describe("buildEntityFactsQuery", () => {
  it("anchors an artist query on producer + the genre lane", () => {
    expect(buildEntityFactsQuery("artist", "Calibre")).toBe("Calibre drum and bass producer");
  });

  it("anchors a label query on record label + the genre lane", () => {
    expect(buildEntityFactsQuery("label", "Shogun Audio")).toBe(
      "Shogun Audio drum and bass record label",
    );
  });

  it("anchors an album query on album + the genre lane", () => {
    expect(buildEntityFactsQuery("album", "Colours in the Dark")).toBe(
      "Colours in the Dark drum and bass album",
    );
  });
});

describe("fetchEntityFacts", () => {
  it("returns null (no facts, skip) when Firecrawl is unprovisioned", async () => {
    readOptionalEnv.mockResolvedValue(undefined);

    expect(await fetchEntityFacts({ kind: "artist", name: "Calibre" })).toBeNull();
  });
});

describe("buildEntityBioPrompt (the reusable authoring-prompt assembly)", () => {
  it("renders the baked artist prompt with the grounding rail, findings, and name", async () => {
    const { body, version } = await buildEntityBioPrompt({
      facts: "Runs the Signature imprint; long-running producer.",
      findingTitles: ["Mr Majestic", "Even If"],
      kind: "artist",
      name: "Calibre",
    });

    expect(version).toBe(0);

    expect(body).toContain("GROUNDING RAIL");
    expect(body).toContain("Never invent");

    expect(body).toContain("Calibre");
    expect(body).toContain("Mr Majestic");
    expect(body).toContain("Even If");

    expect(body).toContain("Signature imprint");

    expect(body).toContain("2");
  });

  it("fires the noFacts branch (author from findings alone) when no facts are gathered", async () => {
    const { body } = await buildEntityBioPrompt({
      facts: null,
      findingTitles: ["Terminus"],
      kind: "label",
      name: "Metalheadz",
    });

    expect(body).toContain("No facts gathered");
    expect(body).toContain("Metalheadz");
    expect(body).toContain("Terminus");
  });

  it("renders the baked album prompt with the grounding rail, findings, and name", async () => {
    const { body, version } = await buildEntityBioPrompt({
      facts: "Third studio album; released on Hospital Records.",
      findingTitles: ["Higher Ground"],
      kind: "album",
      name: "Colours in the Dark",
    });

    expect(version).toBe(0);
    expect(body).toContain("GROUNDING RAIL");
    expect(body).toContain("Colours in the Dark");
    expect(body).toContain("Higher Ground");
    expect(body).toContain("Hospital Records");
  });
});
