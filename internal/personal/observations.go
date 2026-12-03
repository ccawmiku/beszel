// Package personal implements optional monitoring integrations for the Beszel Hub.
package personal

import (
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

const (
	prefix       = "/api/personal/v1/"
	maxBodyBytes = 2 << 20
	maxBatchSize = 250
	// Use fixed-width UTC timestamps so SQLite's text index is chronological.
	timestampLayout = "2006-01-02T15:04:05.000000000Z"
)

type module struct {
	name       string
	token      [sha256.Size]byte
	systemIDs  []string
	retention  time.Duration
	staleAfter time.Duration
}

func loadModule(name string) (module, bool) {
	env := "BESZEL_PERSONAL_" + strings.ToUpper(name)
	token := os.Getenv(env + "_TOKEN")
	if len(token) < 32 {
		return module{}, false
	}
	days, err := strconv.Atoi(os.Getenv(env + "_RETENTION_DAYS"))
	if err != nil || days < 1 || days > 3650 {
		days = 90
	}
	staleAfter := map[string]time.Duration{"updates": 30 * time.Hour, "tls": 30 * time.Minute, "traffic": 30 * time.Minute, "uptime": 10 * time.Minute}
	m := module{name: name, token: sha256.Sum256([]byte(token)), retention: time.Duration(days) * 24 * time.Hour, staleAfter: staleAfter[name]}
	for systemID := range strings.SplitSeq(os.Getenv(env+"_SYSTEMS"), ",") {
		if systemID = strings.TrimSpace(systemID); systemID != "" {
			m.systemIDs = append(m.systemIDs, systemID)
		}
	}
	return m, name != "traffic" || len(m.systemIDs) > 0
}

var moduleNames = []string{"updates", "tls", "traffic", "uptime"}

// EnabledModules is exposed as deployment metadata for navigation. Data still requires authentication.
func EnabledModules() []string {
	var names []string
	for _, name := range moduleNames {
		if _, ok := loadModule(name); ok {
			names = append(names, name)
		}
	}
	return names
}

// Register binds the optional API to the Hub router without changing Agent permissions.
func Register(event *core.ServeEvent, authorizeAdmin func(*core.RequestEvent) error) {
	private := func(e *core.RequestEvent) error {
		e.Response.Header().Set("Cache-Control", "no-store")
		return authorizeAdmin(e)
	}
	for _, name := range moduleNames {
		m, ok := loadModule(name)
		if !ok {
			continue
		}
		path := prefix + m.name
		event.Router.POST(path+"/observations", m.ingest).Unbind(apis.DefaultLoadAuthTokenMiddlewareId, apis.DefaultRejectUnknownTokenMiddlewareId).BindFunc(m.authorizeMachine)
		event.Router.GET(path+"/observations", m.list).BindFunc(private)
		if m.name != "uptime" {
			event.Router.GET(path+"/devices", m.listDevices).BindFunc(private)
		}
		event.App.Cron().MustAdd("personal-retention-"+m.name, "37 * * * *", func() {
			if err := m.prune(event.App, time.Now()); err != nil {
				event.App.Logger().Warn("Personal monitoring retention failed", "module", m.name, "error", err)
			}
			if m.name == "traffic" {
				if err := pruneTrafficDetails(event.App, time.Now()); err != nil {
					event.App.Logger().Warn("Traffic subdomain retention failed", "error", err)
				}
			}
		})
		switch m.name {
		case "uptime":
			registerConfig(event, m, private)
		case "traffic":
			event.Router.GET(path+"/summary", m.trafficSummary).BindFunc(private)
			event.Router.GET(path+"/details", m.trafficDetails).BindFunc(private)
		}
	}
}

func (m module) authorizeMachine(e *core.RequestEvent) error {
	header, hasToken := strings.CutPrefix(e.Request.Header.Get("Authorization"), "Bearer ")
	hash := sha256.Sum256([]byte(header))
	if !hasToken || subtle.ConstantTimeCompare(hash[:], m.token[:]) != 1 {
		return e.UnauthorizedError("Invalid monitoring credential.", nil)
	}
	return e.Next()
}

type observation struct {
	Key        string          `json:"key" db:"series_key"`
	SystemID   string          `json:"systemId,omitempty" db:"system_id"`
	ObservedAt string          `json:"observedAt" db:"observed_at"`
	Label      string          `json:"label" db:"label"`
	Status     string          `json:"status" db:"status"`
	Details    string          `json:"-" db:"details"`
	Payload    json.RawMessage `json:"details" db:"-"`
}

type ingestEnvelope struct {
	Version      int           `json:"version"`
	Observations []observation `json:"observations"`
}

func readJSON(e *core.RequestEvent, value any) error {
	decoder := json.NewDecoder(http.MaxBytesReader(e.Response, e.Request.Body, maxBodyBytes))
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(value); err != nil {
		return e.BadRequestError("Invalid monitoring JSON.", nil)
	}
	if err := decoder.Decode(new(any)); !errors.Is(err, io.EOF) {
		return e.BadRequestError("Expected a single JSON document.", nil)
	}
	return nil
}

func (m module) ingest(e *core.RequestEvent) error {
	var batch ingestEnvelope
	if err := readJSON(e, &batch); err != nil {
		return err
	}
	if err := m.validateBatch(&batch, time.Now()); err != nil {
		return e.BadRequestError(err.Error(), nil)
	}
	if err := m.saveBatch(e.App, batch.Observations); err != nil {
		var missing *invalidSystemError
		if errors.As(err, &missing) {
			return e.BadRequestError("Unknown or disallowed Beszel system.", nil)
		}
		e.App.Logger().Error("Personal monitoring write failed", "module", m.name, "error", err)
		return e.InternalServerError("Unable to store monitoring observations.", nil)
	}
	return e.JSON(http.StatusOK, map[string]int{"accepted": len(batch.Observations)})
}

func (m module) validateBatch(batch *ingestEnvelope, now time.Time) error {
	if batch.Version != 1 || len(batch.Observations) == 0 || len(batch.Observations) > maxBatchSize {
		return errors.New("Expected version 1 and between 1 and 250 observations.")
	}
	for i := range batch.Observations {
		record := &batch.Observations[i]
		if !validText(record.Key, 200) || !validText(record.Label, 512) ||
			(record.SystemID != "" && !validText(record.SystemID, 64)) {
			return fmt.Errorf("Observation %d has an invalid key, label or system ID.", i)
		}
		if len(m.systemIDs) > 0 && !slices.Contains(m.systemIDs, record.SystemID) {
			return fmt.Errorf("Observation %d has a disallowed system ID.", i)
		}
		switch record.Status {
		case "ok", "warning", "critical", "offline", "unavailable", "paused", "maintenance", "unknown":
		default:
			return fmt.Errorf("Observation %d has an invalid status.", i)
		}
		observed, err := time.Parse(time.RFC3339Nano, record.ObservedAt)
		if err != nil || observed.Before(time.Unix(0, 0)) || observed.After(now.Add(5*time.Minute)) {
			return fmt.Errorf("Observation %d has an invalid timestamp.", i)
		}
		record.ObservedAt = observed.UTC().Format(timestampLayout)
		record.Details = string(record.Payload)
		if len(record.Payload) < 2 || record.Payload[0] != '{' || len(record.Payload) > 64<<10 {
			return fmt.Errorf("Observation %d requires a JSON details object of at most 64 KiB.", i)
		}
	}
	return nil
}

func validText(value string, maxChars int) bool {
	return strings.TrimSpace(value) != "" && utf8.RuneCountInString(value) <= maxChars &&
		strings.IndexFunc(value, func(r rune) bool { return r < 32 || r == 127 }) < 0
}

type invalidSystemError struct{}

func (*invalidSystemError) Error() string { return "unknown monitoring system" }

func (m module) saveBatch(app core.App, records []observation) error {
	return app.RunInTransaction(func(tx core.App) error {
		checked := map[string]bool{"": true}
		for _, record := range records {
			if !checked[record.SystemID] {
				if _, err := tx.FindRecordById("systems", record.SystemID); err != nil {
					return &invalidSystemError{}
				}
				checked[record.SystemID] = true
			}
			_, err := tx.DB().NewQuery(`INSERT INTO personal_observations
				(module, series_key, system_id, observed_at, label, status, details)
				VALUES ({:module}, {:key}, {:system}, {:time}, {:label}, {:status}, {:details})
				ON CONFLICT(module, series_key, system_id, observed_at)
				DO UPDATE SET label=excluded.label, status=excluded.status, details=excluded.details
				WHERE (label<>excluded.label OR status<>excluded.status OR details<>excluded.details)
				AND ({:module} <> 'uptime' OR coalesce(json_extract(excluded.details, '$.backfill'), 0) = 0
					OR coalesce(json_extract(personal_observations.details, '$.backfill'), 0) = 1)`).Bind(dbx.Params{
				"module": m.name, "key": record.Key, "system": record.SystemID, "time": record.ObservedAt,
				"label": record.Label, "status": record.Status, "details": record.Details,
			}).Execute()
			if err != nil {
				return err
			}
		}
		return nil
	})
}

func (m module) prune(app core.App, now time.Time) error {
	// Bounded deletes yield the writer lock between batches. Modules with no data are a single indexed query.
	for range 100 {
		result, err := app.DB().NewQuery(`DELETE FROM personal_observations WHERE (module, series_key, system_id, observed_at) IN
			(SELECT module, series_key, system_id, observed_at FROM personal_observations
			WHERE module={:module} AND observed_at < {:cutoff} ORDER BY observed_at LIMIT 1000)`).Bind(dbx.Params{
			"module": m.name, "cutoff": now.Add(-m.retention).UTC().Format(timestampLayout),
		}).Execute()
		if err != nil {
			return err
		}
		removed, err := result.RowsAffected()
		if err != nil || removed < 1000 {
			return err
		}
	}
	return nil
}
