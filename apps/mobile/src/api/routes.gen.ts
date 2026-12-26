import { oc } from "@orpc/contract";

export const routes = {
  get_radio_now_playing: oc.route({ method: "GET", path: "/radio/now-playing" }),
  get_track: oc.route({ method: "GET", path: "/tracks/{idOrLogId}" }),
  list_findings: oc.route({ method: "GET", path: "/findings" }),
  list_mix_openers: oc.route({ method: "GET", path: "/mix/openers" }),
  list_mixable_artists: oc.route({ method: "GET", path: "/mix/artists" }),
  list_mixable_tracks: oc.route({ method: "GET", path: "/tracks/{idOrLogId}/mixable" }),
  list_mixtapes: oc.route({ method: "GET", path: "/mixtapes" }),
  list_set_tracks: oc.route({ method: "GET", path: "/mix/set-tracks" }),
  register_device: oc.route({ method: "POST", path: "/devices" }),
  search_archive: oc.route({ method: "GET", path: "/search/archive" }),
  search_tracks: oc.route({ method: "GET", path: "/search" }),
  submit_track: oc.route({ method: "POST", path: "/submissions" }),
};
