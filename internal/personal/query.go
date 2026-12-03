package personal

import (
	"encoding/json"
	"net/http"
	"strconv"
	"strings"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

const latestObservations = ` AND NOT EXISTS (SELECT 1 FROM personal_observations AS newer
		WHERE newer.module=o.module AND newer.series_key=o.series_key
		AND newer.system_id=o.system_id AND newer.observed_at>o.observed_at)
		AND coalesce(json_extract(o.details, '$.retired'), 0) <> 1`

type listItem struct {
	observation
	Stale bool `json:"stale"`
}

func observationFilter(e *core.RequestEvent, name string) (dbx.Params, string, error) {
	params := dbx.Params{"module": name}
	var filters strings.Builder
	filters.WriteString("o.module={:module}")
	q := e.Request.URL.Query()
	for _, bound := range []struct{ name, op string }{{"start", ">="}, {"end", "<"}} {
		if date := q.Get(bound.name); date != "" {
			parsed, err := time.Parse(time.RFC3339Nano, date)
			if err != nil {
				return nil, "", e.BadRequestError("Invalid range timestamp.", nil)
			}
			params[bound.name] = parsed.UTC().Format(timestampLayout)
			filters.WriteString(" AND o.observed_at " + bound.op + " {:" + bound.name + "}")
		}
	}
	for _, field := range []struct{ param, column string }{{"key", "series_key"}, {"systemId", "system_id"}} {
		if value := q.Get(field.param); value != "" || (field.param == "systemId" && q.Has(field.param)) {
			params[field.param] = value
			filters.WriteString(" AND o." + field.column + "={:" + field.param + "}")
		}
	}
	if device := q.Get("device"); device != "" {
		if !validText(device, 256) {
			return nil, "", e.BadRequestError("Invalid monitoring device.", nil)
		}
		if id, ok := strings.CutPrefix(device, "system:"); ok && id != "" {
			params["device"] = id
			filters.WriteString(" AND o.system_id={:device}")
		} else {
			params["device"] = device
			filters.WriteString(" AND o.system_id='' AND (" + deviceKey + ")={:device}")
		}
	}
	if term := strings.TrimSpace(q.Get("search")); term != "" {
		params["search"] = term
		filters.WriteString(" AND instr(lower(o.label), lower({:search})) > 0")
	}
	if kind := q.Get("kind"); kind != "" {
		params["kind"] = kind
		filters.WriteString(" AND json_extract(o.details, '$.kind')={:kind}")
	}
	return params, filters.String(), nil
}

func (m module) list(e *core.RequestEvent) error {
	params, where, err := observationFilter(e, m.name)
	if err != nil {
		return err
	}
	q := e.Request.URL.Query()
	page, _ := strconv.Atoi(q.Get("page"))
	page = max(1, min(page, 10000))
	const perPage = 50
	params["limit"] = perPage + 1
	params["offset"] = (page - 1) * perPage
	order := "o.observed_at DESC, o.series_key, o.system_id"
	if q.Get("sort") == "label" {
		order = "o.label COLLATE NOCASE, " + order
	}
	if q.Get("history") != "true" {
		where += latestObservations
	}
	rows := make([]observation, 0, perPage+1)
	err = e.App.DB().NewQuery(`SELECT o.series_key, o.system_id, o.observed_at, o.label, o.status, o.details
		FROM personal_observations AS o WHERE ` + where + " ORDER BY " + order +
		" LIMIT {:limit} OFFSET {:offset}").Bind(params).All(&rows)
	if err != nil {
		return e.InternalServerError("Unable to read monitoring observations.", nil)
	}
	hasMore := len(rows) > perPage
	items := make([]listItem, 0, min(len(rows), perPage))
	now := time.Now()
	for _, row := range rows[:min(len(rows), perPage)] {
		row.Payload = json.RawMessage(row.Details)
		items = append(items, listItem{observation: row, Stale: q.Get("history") != "true" && m.isStale(row, now)})
	}
	return e.JSON(http.StatusOK, map[string]any{"items": items, "page": page, "hasMore": hasMore})
}

func (m module) isStale(row observation, now time.Time) bool {
	if row.Status == "paused" || row.Status == "maintenance" {
		return false
	}
	observed, err := time.Parse(timestampLayout, row.ObservedAt)
	if err != nil {
		return true
	}
	var refresh struct {
		Hours            float64 `json:"expectedRefreshHours"`
		LastCheckedAt    string  `json:"lastCheckedAt"`
		SourceObservedAt string  `json:"sourceObservedAt"`
	}
	_ = json.Unmarshal(row.Payload, &refresh)
	window := m.staleAfter
	if refresh.Hours > 0 && refresh.Hours <= 168 {
		window = time.Duration(refresh.Hours * float64(time.Hour))
	}
	if checked, err := time.Parse(time.RFC3339Nano, refresh.LastCheckedAt); err == nil && checked.Before(observed) {
		observed = checked
	}
	if m.name == "updates" {
		if source, err := time.Parse(time.RFC3339Nano, refresh.SourceObservedAt); err == nil && now.Sub(source) > 48*time.Hour {
			return true
		}
	}
	return now.Sub(observed) > window
}

type trafficBucket struct {
	At      string `json:"at" db:"at"`
	TxBytes *int64 `json:"txBytes" db:"tx_bytes"`
	RxBytes *int64 `json:"rxBytes" db:"rx_bytes"`
}

func (m module) trafficSummary(e *core.RequestEvent) error {
	params, where, err := observationFilter(e, m.name)
	if err != nil {
		return err
	}
	if params["start"] == nil || params["end"] == nil {
		return e.BadRequestError("A start and end timestamp are required.", nil)
	}
	start, _ := time.Parse(timestampLayout, params["start"].(string))
	end, _ := time.Parse(timestampLayout, params["end"].(string))
	if !start.Before(end) || end.Sub(start) > 31*24*time.Hour {
		return e.BadRequestError("Choose a range of at most 31 days.", nil)
	}
	where += " AND json_extract(o.details, '$.kind') = 'domain'"
	period := 300
	if end.Sub(start) > 24*time.Hour {
		period = 3600
	}
	params["period"] = period
	buckets := []trafficBucket{}
	err = e.App.DB().NewQuery(`SELECT strftime('%Y-%m-%dT%H:%M:%SZ', unixepoch(o.observed_at)
		/ {:period} * {:period}, 'unixepoch') AS at,
		sum(json_extract(o.details, '$.txBytes')) AS tx_bytes,
		sum(json_extract(o.details, '$.rxBytes')) AS rx_bytes
		FROM personal_observations AS o WHERE ` + where + " GROUP BY at ORDER BY at").Bind(params).All(&buckets)
	if err != nil {
		return e.InternalServerError("Unable to read traffic totals.", nil)
	}
	return e.JSON(http.StatusOK, map[string]any{"buckets": buckets, "periodSeconds": period})
}
