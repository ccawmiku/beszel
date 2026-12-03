package migrations

import (
	"ganigeorgiev.com/pocketbase/pocketbase/core"
	m "ganigeorgiev.com/pocketbase/pocketbase/migrations"
)

func init() {
	m.Register(func(app core.App) error {
		_, err := app.DB().NewQuery(`CREATE INDEX IF NOT EXISTS personal_observations_device_time
			ON personal_observations (module, system_id, observed_at DESC)`).Execute()
		return err
	}, func(app core.App) error {
		_, err := app.DB().NewQuery("DROP INDEX IF EXISTS personal_observations_device_time").Execute()
		return err
	})
}
