package personal

import (
	"encoding/json"
	"net/http"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

// A Beszel system ID is authoritative. Older update rows and TLS nodes that
// have no system mapping are grouped by their source identity.
const deviceKey = `CASE
	WHEN o.system_id <> '' THEN 'system:' || o.system_id
	WHEN o.module = 'tls' AND json_type(o.details, '$.node') = 'text'
		AND json_extract(o.details, '$.node') <> '' THEN 'node:' || json_extract(o.details, '$.node')
	WHEN o.module = 'updates' AND json_type(o.details, '$.host') = 'text'
		AND json_extract(o.details, '$.host') <> '' THEN 'host:' || json_extract(o.details, '$.host')
	ELSE 'global' END`

type deviceObservation struct {
	observation
	Device string `db:"device"`
	Name   string `db:"device_name"`
	Kind   string `db:"kind"`
}

type deviceSummary struct {
	Key        string `json:"key"`
	SystemID   string `json:"systemId,omitempty"`
	Label      string `json:"label,omitempty"`
	Status     string `json:"status"`
	ObservedAt string `json:"observedAt,omitempty"`
	Stale      bool   `json:"stale"`
}

func (m module) listDevices(e *core.RequestEvent) error {
	rows := []deviceObservation{}
	var err error
	if m.name == "traffic" {
		rows, err = m.trafficDevices(e)
	} else {
		err = e.App.ConcurrentDB().NewQuery(`SELECT o.series_key, o.system_id, o.observed_at, o.label,
			o.status, o.details, coalesce(json_extract(o.details, '$.kind'), '') AS kind, ` + deviceKey + ` AS device,
			coalesce(nullif(json_extract(o.details, '$.config.name'), ''), nullif(json_extract(o.details, '$.host'), ''),
				json_extract(o.details, '$.node'), o.system_id) AS device_name
			FROM personal_observations o WHERE o.module={:module}` + latestObservations).
			Bind(dbx.Params{"module": m.name}).WithContext(e.Request.Context()).All(&rows)
	}
	if err != nil {
		return e.InternalServerError("Unable to read monitoring devices.", nil)
	}
	return e.JSON(http.StatusOK, map[string]any{"devices": m.summarizeDevices(rows, time.Now())})
}

func (m module) trafficDevices(e *core.RequestEvent) ([]deviceObservation, error) {
	db := e.App.ConcurrentDB()
	ids := []string{}
	configured, err := json.Marshal(m.systemIDs)
	if err != nil {
		return nil, err
	}
	// Include historical devices even if the write allowlist has since changed.
	err = db.NewQuery(`SELECT DISTINCT system_id FROM personal_observations WHERE module='traffic' AND system_id<>''
		UNION SELECT id FROM systems WHERE id IN (SELECT value FROM json_each({:configured}) WHERE type='text')`).
		Bind(dbx.Params{"configured": string(configured)}).WithContext(e.Request.Context()).Column(&ids)
	if err != nil {
		return nil, err
	}
	out := make([]deviceObservation, 0, len(ids))
	for _, id := range ids {
		samples := []deviceObservation{}
		// Collector observations use a stable collector-* series key. Prefer
		// its health over an accounting bucket when that heartbeat is present.
		err := db.NewQuery(`SELECT o.series_key, o.system_id, o.observed_at, o.label, o.status, o.details
			FROM personal_observations o
			WHERE o.module='traffic' AND o.system_id={:system}
			AND o.observed_at = coalesce(
				(SELECT max(observed_at) FROM personal_observations
				 WHERE module='traffic' AND system_id={:system} AND series_key GLOB 'collector-*'),
				(SELECT max(observed_at) FROM personal_observations
				 WHERE module='traffic' AND system_id={:system}))
			ORDER BY (o.series_key GLOB 'collector-*') DESC, o.series_key LIMIT 1`).
			Bind(dbx.Params{"system": id}).WithContext(e.Request.Context()).All(&samples)
		if err != nil {
			return nil, err
		}
		row := deviceObservation{observation: observation{SystemID: id, Status: "unavailable"}}
		if len(samples) != 0 {
			row = samples[0]
		}
		row.Device = "system:" + id
		row.Name = id
		out = append(out, row)
	}
	return out, nil
}

var deviceStatusPriority = map[string]int{
	"unavailable": 0, "unknown": 0, "paused": 1, "maintenance": 1,
	"ok": 2, "stale": 3, "warning": 4, "offline": 5, "critical": 6,
}

func (m module) summarizeDevices(rows []deviceObservation, now time.Time) []deviceSummary {
	positions := map[string]int{}
	paused := map[string]bool{}
	out := make([]deviceSummary, 0)
	for _, row := range rows {
		pos, exists := positions[row.Device]
		if !exists {
			pos = len(out)
			positions[row.Device] = pos
			out = append(out, deviceSummary{Key: row.Device, SystemID: row.SystemID, Label: row.Name, Status: "unavailable"})
		}
		device := &out[pos]
		// A past incident can keep a device discoverable without making its
		// current check critical or replacing its most recent check time.
		if row.Kind == "incident" {
			continue
		}
		if row.ObservedAt == "" {
			continue
		}
		if m.name == "tls" && row.Kind == "heartbeat" && row.Status == "paused" {
			paused[row.Device] = true
		}
		status := row.Status
		row.Payload = json.RawMessage(row.Details)
		stale := m.isStale(row.observation, now)
		if stale {
			status = "stale"
		}
		current := device.Status
		if device.Stale {
			current = "stale"
		}
		if device.ObservedAt == "" || deviceStatusPriority[status] >= deviceStatusPriority[current] {
			device.Status = row.Status
			device.Stale = stale
		}
		if row.ObservedAt > device.ObservedAt {
			device.ObservedAt = row.ObservedAt
			device.Label = row.Name
		}
	}
	for key := range paused {
		out[positions[key]].Status = "paused"
		out[positions[key]].Stale = false
	}
	return out
}
