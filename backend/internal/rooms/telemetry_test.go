package rooms

import (
	"bytes"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestBrowserDiagnosticsAdmissionLimitsAndStorageFailure(t *testing.T) {
	f := newCFFixture(t, "https://player.test", &fakeMedia{})
	alice, bob := f.login(t, "33"), f.login(t, "34")
	_, admitted := f.post(t, alice, "", f.ref, "join", cfInput{})
	peer := admitted["identity"].(string)
	player := "6059100c-ba68-4384-9272-631f872ff66e"
	body := func(event clientEvent) []byte {
		b, _ := json.Marshal(map[string]any{"events": []clientEvent{event}})
		return b
	}
	post := func(cookie *http.Cookie, origin, player string, data []byte) int {
		r := httptest.NewRequest("POST", "/discord/"+f.ref+"/media/telemetry", bytes.NewReader(data))
		r.Header.Set("Origin", origin)
		r.Header.Set("Content-Type", "application/json")
		r.Header.Set("X-Whiterun-Peer", peer)
		r.Header.Set("X-Diagnostic-Player", player)
		if cookie != nil {
			r.AddCookie(cookie)
		}
		w := httptest.NewRecorder()
		f.api.ServeHTTP(w, r)
		return w.Code
	}
	good := clientEvent{At: f.a.now().UnixMilli(), Event: "sample", Code: "video_receive", Metrics: map[string]float64{"displayedFps": 59.9}}
	for _, tc := range []struct {
		name           string
		cookie         *http.Cookie
		origin, player string
		want           int
	}{
		{"no cookie", nil, f.cfg.Origin, player, 401},
		{"wrong owner", bob, f.cfg.Origin, player, 403},
		{"cross origin", alice, "https://elsewhere.test", player, 403},
		{"invalid player", alice, f.cfg.Origin, "arbitrary string", 400},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if code := post(tc.cookie, tc.origin, tc.player, body(good)); code != tc.want {
				t.Fatalf("status = %d, want %d", code, tc.want)
			}
		})
	}

	sink := f.a.prototype.diagnostics
	f.a.prototype.diagnostics = nil // Model a saturated/unavailable log sink.
	if code := post(alice, f.cfg.Origin, player, body(good)); code != 503 {
		t.Fatalf("backpressure status = %d", code)
	}
	if code, _ := f.post(t, alice, peer, f.ref, "state", cfInput{}); code != 200 {
		t.Fatalf("media state fails when telemetry is unavailable: %d", code)
	}
	f.a.prototype.diagnostics = sink
	if code := post(alice, f.cfg.Origin, player, body(good)); code != 204 {
		t.Fatalf("recovered sink status = %d", code)
	}
	if code := post(alice, f.cfg.Origin, player, append(body(good), []byte(strings.Repeat(" ", 16<<10))...)); code != 400 {
		t.Fatalf("oversize request status = %d", code)
	}
	if code := post(alice, f.cfg.Origin, player, body(good)); code != 429 {
		t.Fatalf("rate limit status = %d", code)
	}
}

func TestBrowserDiagnosticsSchemaAndEventAge(t *testing.T) {
	now := time.Now()
	for _, event := range []clientEvent{
		{At: now.UnixMilli(), Event: "sample", Code: "audio_receive", Metrics: map[string]float64{"samples": 48}},
		{At: now.Add(-29 * time.Minute).UnixMilli(), Event: "playback", Code: "blocked"},
	} {
		if !event.valid(now) {
			t.Fatalf("valid event rejected: %+v", event)
		}
	}
	for _, event := range []clientEvent{
		{At: now.Add(-31 * time.Minute).UnixMilli(), Event: "playback", Code: "blocked"},
		{At: now.Add(6 * time.Minute).UnixMilli(), Event: "playback", Code: "blocked"},
		{At: now.UnixMilli(), Event: "capture", Code: "private source label"},
		{At: now.UnixMilli(), Event: "sample", Code: "video_send", Metrics: map[string]float64{"arbitrary": 17}},
		{At: now.UnixMilli(), Event: "sample", Code: "audio_send", Media: "private URL"},
		{At: now.UnixMilli(), Event: "audio", Code: "track_muted", Flow: "wrong id"},
	} {
		if event.valid(now) {
			t.Fatalf("invalid event accepted: %+v", event)
		}
	}
}
