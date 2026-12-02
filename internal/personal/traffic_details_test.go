package personal

import (
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
)

func trafficTestDB(t testing.TB) *dbx.DB {
	t.Helper()
	db, err := dbx.Open("sqlite", filepath.Join(t.TempDir(), "traffic.sqlite"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	_, err = db.NewQuery(`CREATE TABLE personal_observations (
		module TEXT, series_key TEXT, system_id TEXT, observed_at TEXT, label TEXT, details TEXT
	)`).Execute()
	if err != nil {
		t.Fatal(err)
	}
	return db
}

func insertTraffic(t testing.TB, db dbx.Builder, ts, label, details string) {
	t.Helper()
	_, err := db.NewQuery(`INSERT INTO personal_observations (module, series_key, system_id, observed_at, label, details)
		VALUES ('traffic', {:label}, 'system-a', {:ts}, {:label}, {:details})`).Bind(
		dbx.Params{"ts": ts, "label": label, "details": details},
	).Execute()
	if err != nil {
		t.Fatal(err)
	}
}

func TestTrafficDomainRanksAndMissingTotals(t *testing.T) {
	db := trafficTestDB(t)
	params := dbx.Params{"limit": 51, "offset": 0}
	result := map[string]any{}
	filter := "json_extract(o.details, '$.kind') = 'domain'"
	if err := trafficDomains(db, params, filter, result); err != nil {
		t.Fatal(err)
	}
	if totals := result["totals"].(trafficDomainTotals); totals.TxBytes != nil || totals.RxBytes != nil {
		t.Fatalf("empty totals: %+v", totals)
	}

	insertTraffic(t, db, "2026-11-01T09:00:00Z", "video.test",
		`{"kind":"domain","rootDomain":"video.test","serviceLabel":"Videos","category":"video","txBytes":100,"rxBytes":20,"connections":3}`)
	insertTraffic(t, db, "2026-11-01T09:05:00Z", "video.test",
		`{"kind":"domain","rootDomain":"video.test","serviceLabel":"Videos","category":"video","txBytes":10,"rxBytes":0,"connections":1}`)
	insertTraffic(t, db, "2026-11-01T09:05:00Z", "未识别",
		`{"kind":"domain","rootDomain":"未识别","unidentified":true,"category":"unidentified","txBytes":20,"rxBytes":50,"connections":2}`)
	if err := trafficDomains(db, params, filter, result); err != nil {
		t.Fatal(err)
	}
	rows := result["rows"].([]trafficDomain)
	if len(rows) != 2 || rows[0].TxBytes != 110 || rows[0].SharePct != 65 || !rows[1].Unidentified {
		t.Fatalf("incorrect ranking: %+v", rows)
	}
	totals := result["totals"].(trafficDomainTotals)
	if *totals.TxBytes != 130 || *totals.RxBytes != 70 || *totals.Connections != 6 || *totals.UnidentifiedRxBytes != 50 {
		t.Fatalf("incorrect totals: %+v", totals)
	}
	categories := result["categories"].([]trafficCategory)
	if len(categories) != 2 || categories[0].TotalBytes != 130 || categories[0].Category != "video" || categories[1].SharePct != 35 {
		t.Fatalf("incorrect categories: %+v", categories)
	}
}

func TestTrafficSourceRanksDeduplicateAndPreserveUnknownBytes(t *testing.T) {
	db := trafficTestDB(t)
	insertTraffic(t, db, "2026-11-01T09:00:00Z", "anon-a",
		`{"kind":"source","source":"anon-a","inboundPort":443,"countryCode":"US","geolocationEnabled":true,"uploadBytes":null,"downloadBytes":null,"connections":4,"lastSeenAt":"2026-11-01T09:00:01Z"}`)
	insertTraffic(t, db, "2026-11-01T09:05:00Z", "anon-a",
		`{"kind":"source","source":"anon-a","inboundPort":2443,"countryCode":"US","geolocationEnabled":true,"uploadBytes":5,"downloadBytes":0,"connections":2,"lastSeenAt":"2026-11-01T09:06:01Z"}`)
	insertTraffic(t, db, "2026-11-01T09:05:00Z", "anon-b",
		`{"kind":"source","source":"anon-b","inboundPort":443,"countryCode":null,"geolocationEnabled":true,"uploadBytes":0,"downloadBytes":0,"connections":1,"lastSeenAt":"2026-11-01T09:05:15Z"}`)

	result := map[string]any{}
	if err := trafficSources(db, dbx.Params{"limit": 51, "offset": 0}, "json_extract(o.details, '$.kind') = 'source'", result); err != nil {
		t.Fatal(err)
	}
	rows := result["rows"].([]trafficSource)
	totals := result["totals"].(trafficSourceTotals)
	regions := result["regions"].([]trafficRegion)
	if len(rows) != 2 || rows[0].Source != "anon-a" || rows[0].Connections != 6 || rows[0].MissingByteRows != 1 {
		t.Fatalf("incorrect source ranking: %+v", rows)
	}
	if totals.UniqueSources != 2 || *totals.UploadBytes != 5 || *totals.DownloadBytes != 0 || *totals.MissingByteRows != 1 {
		t.Fatalf("incorrect source totals: %+v", totals)
	}
	if len(regions) != 2 || *regions[0].CountryCode != "US" || regions[0].UniqueSources != 1 || regions[1].CountryCode != nil {
		t.Fatalf("incorrect regions: %+v", regions)
	}
}

// BenchmarkTrafficRange simulates a day of 100 active domains reported every five minutes.
func BenchmarkTrafficRange(b *testing.B) {
	db := trafficTestDB(b)
	_, err := db.NewQuery("CREATE INDEX traffic_time ON personal_observations(module, observed_at)").Execute()
	if err != nil {
		b.Fatal(err)
	}
	tx, err := db.Begin()
	if err != nil {
		b.Fatal(err)
	}
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	for bucket := range 288 {
		when := start.Add(time.Duration(bucket) * 5 * time.Minute).Format(timestampLayout)
		for domain := range 100 {
			label := fmt.Sprintf("domain-%03d.example.invalid", domain)
			details := fmt.Sprintf(`{"kind":"domain","rootDomain":%q,"txBytes":12000,"rxBytes":64000,"connections":4}`, label)
			insertTraffic(b, tx, when, label, details)
		}
	}
	if err = tx.Commit(); err != nil {
		b.Fatal(err)
	}
	params := dbx.Params{"start": start.Format(timestampLayout), "limit": 51, "offset": 0}
	where := "o.module='traffic' AND o.observed_at >= {:start} AND json_extract(o.details, '$.kind')='domain'"
	b.ReportAllocs()
	b.ResetTimer()
	for range b.N {
		if err := trafficDomains(db, params, where, map[string]any{}); err != nil {
			b.Fatal(err)
		}
	}
}
