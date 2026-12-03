package main

import (
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestLatestSkipsMixtapes(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"tracks":[{"type":"mixtape","title":"Mix","artists":["Fluncle"],"externalUrls":{},"memberCount":0,"members":[],"status":"published"},{"trackId":"track","title":"Tune","artists":["Artist"]}],"totalCount":2}`)
	}))
	defer server.Close()
	m := model{app: &app{cfg: config{apiURL: server.URL}, client: server.Client()}}
	got := m.fetchLatest()().(tracksMsg)
	if got.err != nil || len(got.tracks) != 1 || got.tracks[0].TrackID != "track" {
		t.Fatalf("latest: %+v", got)
	}
}
