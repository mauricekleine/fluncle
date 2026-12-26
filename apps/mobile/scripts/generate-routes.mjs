import { contract } from "@fluncle/contracts/orpc";
import { $ } from "bun";
import { fileURLToPath } from "node:url";

export const mobileInputs = {
  get_radio_now_playing: undefined,
  get_track: { idOrLogId: "F /+?#" },
  list_findings: { cursor: "abc+/=" },
  list_mix_openers: { limit: "24", taste: "artist,artist2" },
  list_mixable_artists: { limit: "48", q: "A & B" },
  list_mixable_tracks: { exclude: "a,b", idOrLogId: "F/123", limit: "12", taste: "artist" },
  list_mixtapes: undefined,
  list_set_tracks: { set: "one,two" },
  register_device: { platform: "ios", token: "ExponentPushToken[fixture]" },
  search_archive: { q: "drum & bass" },
  search_tracks: { q: "test + mix" },
  submit_track: { note: "demo", title: "Test" },
};

if (import.meta.main) {
  const routes = Object.keys(mobileInputs).map((name) => {
    const { inputStructure, method, outputStructure, path } = contract[name]["~orpc"].route;
    const route = JSON.stringify({ inputStructure, method, outputStructure, path });
    return `${name}: oc.route(${route})`;
  });
  const output = fileURLToPath(new URL("../src/api/routes.gen.ts", import.meta.url));
  await Bun.write(
    output,
    `import { oc } from "@orpc/contract";\n\nexport const routes = {${routes.join(",")}};`,
  );
  await $`bun fmt ${output}`;
}
