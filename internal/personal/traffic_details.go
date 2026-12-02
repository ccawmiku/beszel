package personal

import (
	"database/sql"
	"net/http"
	"os"
	"strconv"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

type trafficDomain struct {
	Label        string  `json:"label" db:"label"`
	RootDomain   string  `json:"rootDomain" db:"root_domain"`
	FullDomain   *string `json:"fullDomain,omitempty" db:"full_domain"`
	ServiceLabel *string `json:"serviceLabel,omitempty" db:"service_label"`
	Category     *string `json:"category,omitempty" db:"category"`
	TxBytes      int64   `json:"txBytes" db:"tx"`
	RxBytes      int64   `json:"rxBytes" db:"rx"`
	Connections  int64   `json:"connections" db:"connections"`
	LastSeenAt   *string `json:"lastSeenAt,omitempty" db:"last_seen"`
	ECH          *bool   `json:"ech,omitempty" db:"ech"`
	Unidentified bool    `json:"unidentified" db:"unidentified"`
	SharePct     float64 `json:"sharePct" db:"share_pct"`
}

type trafficDomainTotals struct {
	TxBytes             *int64 `json:"txBytes" db:"tx"`
	RxBytes             *int64 `json:"rxBytes" db:"rx"`
	Connections         *int64 `json:"connections" db:"connections"`
	UnidentifiedTxBytes *int64 `json:"unidentifiedTxBytes" db:"unidentified_tx"`
	UnidentifiedRxBytes *int64 `json:"unidentifiedRxBytes" db:"unidentified_rx"`
}

type trafficCategory struct {
	Category   string  `json:"category" db:"category"`
	TotalBytes int64   `json:"totalBytes" db:"total_bytes"`
	SharePct   float64 `json:"sharePct" db:"share_pct"`
}

type trafficSource struct {
	Label           string  `json:"label" db:"source"`
	Source          string  `json:"source" db:"-"`
	CountryCode     *string `json:"countryCode" db:"country_code"`
	Ports           string  `json:"ports" db:"ports"`
	UploadBytes     *int64  `json:"uploadBytes" db:"upload"`
	DownloadBytes   *int64  `json:"downloadBytes" db:"download"`
	Connections     int64   `json:"connections" db:"connections"`
	LastSeenAt      string  `json:"lastSeenAt" db:"last_seen"`
	MissingByteRows int64   `json:"missingByteRows" db:"missing_byte_rows"`
}

type trafficSourceTotals struct {
	UniqueSources   int64  `json:"uniqueSources" db:"unique_sources"`
	UploadBytes     *int64 `json:"uploadBytes" db:"upload"`
	DownloadBytes   *int64 `json:"downloadBytes" db:"download"`
	Connections     *int64 `json:"connections" db:"connections"`
	MissingByteRows *int64 `json:"missingByteRows" db:"missing_byte_rows"`
}

type trafficRegion struct {
	CountryCode     *string `json:"countryCode" db:"country_code"`
	UniqueSources   int64   `json:"uniqueSources" db:"unique_sources"`
	TotalBytes      *int64  `json:"totalBytes" db:"bytes"`
	MissingByteRows int64   `json:"missingByteRows" db:"missing_byte_rows"`
}

const trafficDetailsPageSize = 50

func (m module) trafficDetails(e *core.RequestEvent) error {
	params, where, err := observationFilter(e, m.name)
	if err != nil {
		return err
	}
	if params["start"] == nil || params["end"] == nil {
		return e.BadRequestError("A start and end timestamp are required.", nil)
	}
	start, _ := time.Parse(timestampLayout, params["start"].(string))
	end, _ := time.Parse(timestampLayout, params["end"].(string))
	if !start.Before(end) || end.Sub(start) > 366*24*time.Hour {
		return e.BadRequestError("Choose a positive range of at most 366 days.", nil)
	}
	q := e.Request.URL.Query()
	kind := q.Get("kind")
	switch kind {
	case "", "domain":
		where += " AND json_extract(o.details, '$.kind') = 'domain'"
	case "source", "subdomain":
	default:
		return e.BadRequestError("Invalid traffic statistic kind.", nil)
	}
	if root := q.Get("rootDomain"); root != "" {
		params["root"] = root
		where += " AND json_extract(o.details, '$.rootDomain') = {:root}"
	}
	page, _ := strconv.Atoi(q.Get("page"))
	page = max(1, min(page, 10000))
	params["limit"] = trafficDetailsPageSize + 1
	params["offset"] = (page - 1) * trafficDetailsPageSize

	// Rankings, totals, and categories use the same SQLite read snapshot.
	db, ok := e.App.ConcurrentDB().(*dbx.DB)
	if !ok {
		return e.InternalServerError("Traffic statistics database unavailable.", nil)
	}
	tx, err := db.BeginTx(e.Request.Context(), &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return e.InternalServerError("Unable to start traffic statistics query.", nil)
	}
	defer tx.Rollback()

	result := map[string]any{"page": page}
	if kind == "source" {
		err = trafficSources(tx, params, where, result)
	} else {
		err = trafficDomains(tx, params, where, result)
	}
	if err != nil {
		return e.InternalServerError("Unable to aggregate traffic statistics.", nil)
	}
	return e.JSON(http.StatusOK, result)
}

func trafficDomains(db dbx.Builder, params dbx.Params, where string, result map[string]any) error {
	base := `WITH raw AS (
		SELECT o.label, json_extract(o.details, '$.rootDomain') AS root_domain,
			json_extract(o.details, '$.fullDomain') AS full_domain,
			json_extract(o.details, '$.serviceLabel') AS service_label,
			json_extract(o.details, '$.category') AS category,
			json_extract(o.details, '$.txBytes') AS tx, json_extract(o.details, '$.rxBytes') AS rx,
			json_extract(o.details, '$.connections') AS connections,
			json_extract(o.details, '$.lastSeenAt') AS last_seen,
			json_extract(o.details, '$.ech') AS ech,
			coalesce(json_extract(o.details, '$.unidentified'), 0) AS unidentified
		FROM personal_observations o WHERE ` + where + `
	)`
	totals := trafficDomainTotals{}
	if err := db.NewQuery(base + `
		SELECT sum(tx) AS tx, sum(rx) AS rx, sum(connections) AS connections,
			sum(CASE WHEN unidentified THEN tx ELSE 0 END) AS unidentified_tx,
			sum(CASE WHEN unidentified THEN rx ELSE 0 END) AS unidentified_rx
		FROM raw`).Bind(params).One(&totals); err != nil {
		return err
	}
	rows := []trafficDomain{}
	if err := db.NewQuery(base + `, ranked AS (
		SELECT label, root_domain, full_domain, max(service_label) AS service_label,
			max(category) AS category, sum(tx) AS tx, sum(rx) AS rx, sum(connections) AS connections,
			max(last_seen) AS last_seen, max(ech) AS ech, max(unidentified) AS unidentified
		FROM raw GROUP BY label, root_domain, full_domain
		)
		SELECT *, CASE WHEN sum(tx + rx) OVER () > 0
			THEN 100.0 * (tx + rx) / sum(tx + rx) OVER () ELSE 0 END AS share_pct
		FROM ranked ORDER BY (tx + rx) DESC, connections DESC, label
		LIMIT {:limit} OFFSET {:offset}`).Bind(params).All(&rows); err != nil {
		return err
	}
	categories := []trafficCategory{}
	if err := db.NewQuery(base + `, grouped AS (
		SELECT coalesce(category, 'unclassified') AS category, sum(tx + rx) AS total_bytes
		FROM raw GROUP BY coalesce(category, 'unclassified') HAVING sum(tx + rx) > 0
		)
		SELECT *, 100.0 * total_bytes / sum(total_bytes) OVER () as share_pct
		FROM grouped ORDER BY total_bytes DESC, category ASC`).Bind(params).All(&categories); err != nil {
		return err
	}
	result["totals"] = totals
	result["rows"] = rows[:min(len(rows), trafficDetailsPageSize)]
	result["hasMore"] = len(rows) > trafficDetailsPageSize
	result["categories"] = categories
	return nil
}

func trafficSources(db dbx.Builder, params dbx.Params, where string, result map[string]any) error {
	base := `WITH raw AS (
		SELECT json_extract(o.details, '$.source') AS source,
			json_extract(o.details, '$.countryCode') AS country_code,
			json_extract(o.details, '$.inboundPort') AS port,
			json_extract(o.details, '$.connections') AS connections,
			json_extract(o.details, '$.uploadBytes') AS upload,
			json_extract(o.details, '$.downloadBytes') AS download,
			json_extract(o.details, '$.lastSeenAt') AS last_seen,
			coalesce(json_extract(o.details, '$.geolocationEnabled'), 0) AS geolocation_enabled,
			o.system_id, o.observed_at, o.series_key
		FROM personal_observations o WHERE ` + where + `
	), located AS (
		SELECT *, first_value(country_code) OVER (
			PARTITION BY source ORDER BY geolocation_enabled DESC, observed_at DESC, system_id, series_key
		) AS current_country
		FROM raw
	), grouped AS (
		SELECT source, max(current_country) AS country_code, group_concat(DISTINCT port) AS ports,
			sum(connections) AS connections, sum(upload) AS upload, sum(download) AS download,
			max(last_seen) AS last_seen, max(geolocation_enabled) AS geolocation_enabled,
			sum(CASE WHEN upload IS NULL OR download IS NULL THEN 1 ELSE 0 END) AS missing_byte_rows
		FROM located GROUP BY source
	)`
	totals := trafficSourceTotals{}
	if err := db.NewQuery(base + `
		SELECT count(*) AS unique_sources, sum(connections) AS connections, sum(upload) AS upload,
			sum(download) AS download, sum(missing_byte_rows) AS missing_byte_rows
		FROM grouped`).Bind(params).One(&totals); err != nil {
		return err
	}
	rows := []trafficSource{}
	if err := db.NewQuery(base + `
		SELECT source, country_code, ports, upload, download, connections, last_seen, missing_byte_rows
		FROM grouped ORDER BY (coalesce(upload, 0) + coalesce(download, 0)) DESC, connections DESC,
			last_seen DESC, source LIMIT {:limit} OFFSET {:offset}`).Bind(params).All(&rows); err != nil {
		return err
	}
	for i := range rows {
		rows[i].Source = rows[i].Label
	}
	regions := []trafficRegion{}
	if err := db.NewQuery(base + `
		SELECT country_code, count(*) AS unique_sources,
			CASE WHEN count(upload) + count(download) = 0 THEN NULL
				ELSE coalesce(sum(upload), 0) + coalesce(sum(download), 0) END AS bytes,
			sum(missing_byte_rows) AS missing_byte_rows
		FROM grouped WHERE geolocation_enabled GROUP BY country_code
		ORDER BY bytes DESC, unique_sources DESC, country_code`).Bind(params).All(&regions); err != nil {
		return err
	}
	result["totals"] = totals
	result["rows"] = rows[:min(len(rows), trafficDetailsPageSize)]
	result["hasMore"] = len(rows) > trafficDetailsPageSize
	result["regions"] = regions
	return nil
}

func pruneTrafficDetails(app core.App, now time.Time) error {
	hours, err := strconv.Atoi(os.Getenv("BESZEL_PERSONAL_TRAFFIC_SUBDOMAIN_RETENTION_HOURS"))
	if err != nil || hours < 1 || hours > 3650*24 {
		hours = 48
	}
	cutoff := now.Add(-time.Duration(hours) * time.Hour).UTC().Format(timestampLayout)
	for range 100 {
		deleted, err := app.DB().NewQuery(`
			DELETE FROM personal_observations WHERE (module, series_key, system_id, observed_at) IN (
				SELECT module, series_key, system_id, observed_at FROM personal_observations
				WHERE module='traffic' AND observed_at < {:cutoff}
					AND json_extract(details, '$.kind') = 'subdomain' ORDER BY observed_at LIMIT 1000
			)`).Bind(dbx.Params{"cutoff": cutoff}).Execute()
		if err != nil {
			return err
		}
		count, err := deleted.RowsAffected()
		if err != nil || count < 1000 {
			return err
		}
	}
	return nil
}
