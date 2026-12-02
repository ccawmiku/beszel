package migrations

import (
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	m "ganigeorgiev.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		for _, query := range []string{
			`CREATE TABLE IF NOT EXISTS personal_observations (
				module TEXT NOT NULL, series_key TEXT NOT NULL, system_id TEXT NOT NULL,
				observed_at TEXT NOT NULL, label TEXT NOT NULL, status TEXT NOT NULL,
				details TEXT NOT NULL CHECK(json_valid(details)),
				PRIMARY KEY (module, series_key, system_id, observed_at)
			) WITHOUT ROWID`,
			`CREATE INDEX IF NOT EXISTS personal_observations_time
			    ON personal_observations (module, observed_at DESC, series_key, system_id)`,
			`CREATE TABLE IF NOT EXISTS personal_uptime_config (
				revision INTEGER PRIMARY KEY CHECK(revision > 0), published_at TEXT NOT NULL,
				config TEXT NOT NULL CHECK(json_valid(config))
			)`,
		} {
			if _, err := app.DB().NewQuery(query).Execute(); err != nil {
				return err
			}
		}
		return nil
	}, nil)
}
