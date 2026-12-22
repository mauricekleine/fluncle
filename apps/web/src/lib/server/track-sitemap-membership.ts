import { trackPageIndexableWhere } from "../../db/track-page-indexability";
import { listedArtistWhere } from "../artist-visibility";

const TRACK_SITEMAP_MIN_ARTIST_TRACKS = 200;

export const TRACK_SITEMAP_WHERE = `${trackPageIndexableWhere("tracks")} and exists (
    select 1 from track_artists sitemap_credit
    join artists sitemap_artist on sitemap_artist.id = sitemap_credit.artist_id
    where sitemap_credit.track_id = tracks.track_id
      and sitemap_artist.renderable_track_count >= ${TRACK_SITEMAP_MIN_ARTIST_TRACKS}
      and ${listedArtistWhere("sitemap_artist")}
  )`;
