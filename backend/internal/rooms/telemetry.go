package rooms

import (
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
	"sync"

	"golang.org/x/time/rate"
	"time"
)

var diagnosticUUID = regexp.MustCompile(`^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`)
var diagnosticOpaqueID = regexp.MustCompile(`^[A-Za-z0-9_-]{43}$`)

func diagnosticHeader(r *http.Request, key string) string {
	if value := r.Header.Get(key); diagnosticUUID.MatchString(value) {
		return value
	}
	return ""
}

type clientEvent struct {
	At      int64              `json:"at"`
	Event   string             `json:"event"`
	Code    string             `json:"code"`
	Flow    string             `json:"flow,omitempty"`
	Request string             `json:"request,omitempty"`
	Media   string             `json:"media,omitempty"`
	Metrics map[string]float64 `json:"metrics,omitempty"`
}

var clientCodes = map[string]string{
	"player":           "entered disconnected recovered",
	"auth":             "join unauthorized renewed renew_failed denied expired",
	"signal":           "publish subscribe answer ready close timeout failed",
	"peer":             "new connecting connected disconnected failed closed",
	"codec_preference": "auto browser h264 vp8 vp9 av1",
	"quality":          "smooth balanced high ceiling parameter_failed",
	"capture":          "started declined failed monitor window browser unknown",
	"audio":            "audio_off audio_connecting audio_scope_unknown audio_scope_window audio_ended audio_no_window audio_no_monitor audio_no_tab audio_no_track audio_browser_unsupported audio_helper_pending audio_helper_unavailable audio_helper_failed audio_publish_failed audio_published track_live track_muted track_unmuted subscribed",
	"playback":         "allowed blocked failed unavailable waiting retrying",
	"mix":              "changed",
	"sample":           "video_send video_receive audio_send audio_receive",
}

const metricKeys = "fps captureFps rtpFps displayedFps width height nativeWidth nativeHeight displayWidth displayHeight kbps loss rttMs jitterMs bufferMs sendDelayMs encodeMs decodeMs drops freezes freezeMs displayDrops limit cpuMs bandwidthMs codec implementation efficient captureToDisplay packetsPerSecond samples concealed signalPresent trackMuted trackLive paused volume muted hidden status ceiling browser platform requested returned scope"

func containsWord(words, value string) bool {
	return value != "" && !strings.Contains(value, " ") && strings.Contains(" "+words+" ", " "+value+" ")
}

func (e clientEvent) valid(now time.Time) bool {
	if !containsWord(clientCodes[e.Event], e.Code) || e.At < now.Add(-30*time.Minute).UnixMilli() || e.At > now.Add(5*time.Minute).UnixMilli() ||
		(e.Flow != "" && !diagnosticUUID.MatchString(e.Flow)) || (e.Request != "" && !diagnosticUUID.MatchString(e.Request)) ||
		(e.Media != "" && !diagnosticOpaqueID.MatchString(e.Media)) || len(e.Metrics) > 46 {
		return false
	}
	for name, value := range e.Metrics {
		if !containsWord(metricKeys, name) || value < 0 || value > 1e10 {
			return false
		}
	}
	return true
}

type diagnosticBatch struct {
	session, room, peer, player string
	events                      []clientEvent
}

var anonymousSignalingLogs = rate.NewLimiter(2, 8)

var diagnosticsQueue = sync.OnceValue(startDiagnosticSink)

func startDiagnosticSink() chan diagnosticBatch {
	queue := make(chan diagnosticBatch, 128)
	go func() {
		for batch := range queue {
			for _, event := range batch.events {
				slog.Info("browser_diagnostic", "session_correlation", batch.session, "room", batch.room,
					"peer", batch.peer, "player", batch.player, "sample", event)
			}
		}
	}()
	return queue
}

func (a *API) cfTelemetry(w http.ResponseWriter, r *http.Request) {
	d := a.discord
	if r.Header.Get("Origin") != d.c.Origin {
		w.WriteHeader(http.StatusForbidden)
		return
	}
	id := r.Header.Get("X-Whiterun-Peer")
	player := diagnosticHeader(r, "X-Diagnostic-Player")
	d.mu.Lock()
	b, ok := d.active[id]
	d.mu.Unlock()
	s, authenticated := d.oauth.RoomEntry(r, b.entry)
	switch {
	case !authenticated:
		w.WriteHeader(http.StatusUnauthorized)
	case !ok || b.session != s.ID || b.ref != r.PathValue("ref") || b.voiceChecked.IsZero():
		w.WriteHeader(http.StatusForbidden)
	case !a.now().Before(b.until):
		w.WriteHeader(http.StatusGone)
	case player == "" || r.Header.Get("Content-Type") != "application/json":
		w.WriteHeader(http.StatusBadRequest)
	case !b.diagnosticRequests.Allow() || !a.prototype.diagnosticRequests.Allow():
		w.WriteHeader(http.StatusTooManyRequests)
	default:
		var batch struct {
			Events []clientEvent `json:"events"`
		}
		decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, 16<<10))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&batch) != nil || decoder.Decode(new(any)) != io.EOF || len(batch.Events) == 0 || len(batch.Events) > 12 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		for _, event := range batch.Events {
			if !event.valid(a.now()) {
				w.WriteHeader(http.StatusBadRequest)
				return
			}
		}
		entry := diagnosticBatch{b.correlation, a.prototype.controlFor("diagnostic-room:" + b.ref), id, player, batch.Events}
		select {
		case a.prototype.diagnostics <- entry:
			w.WriteHeader(http.StatusNoContent)
		default:
			w.WriteHeader(http.StatusServiceUnavailable)
		}
	}
}

type diagnosticResponse struct {
	http.ResponseWriter
	status int
}

func (w *diagnosticResponse) WriteHeader(status int) {
	w.status = status
	w.ResponseWriter.WriteHeader(status)
}

func (a *API) diagnosticRoom(w http.ResponseWriter, ref string) {
	if ref != "" {
		w.Header().Set("X-Diagnostic-Room", a.prototype.controlFor("diagnostic-room:"+ref))
	}
}
