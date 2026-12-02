package personal

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"ganigeorgiev.com/pocketbase/dbx"
	"ganigeorgiev.com/pocketbase/pocketbase/apis"
	"ganigeorgiev.com/pocketbase/pocketbase/core"
)

type configRevision struct {
	Revision    int    `json:"revision" db:"revision"`
	PublishedAt string `json:"publishedAt" db:"published_at"`
	Config      string `json:"-" db:"config"`
}

func registerConfig(e *core.ServeEvent, m module, authorizeAdmin func(*core.RequestEvent) error) {
	path := prefix + "uptime/config"
	e.Router.GET(path, getConfig).Unbind(apis.DefaultLoadAuthTokenMiddlewareId, apis.DefaultRejectUnknownTokenMiddlewareId).BindFunc(m.authorizeMachine)
	e.Router.GET(path+"/admin", getConfig).BindFunc(authorizeAdmin)
	e.Router.GET(path+"/revisions", listRevisions).BindFunc(authorizeAdmin)
	e.Router.POST(path+"/admin", publishConfig).BindFunc(authorizeAdmin)
}

func currentConfig(app core.App) (configRevision, error) {
	var item configRevision
	err := app.DB().NewQuery(`SELECT revision, published_at, config FROM personal_uptime_config
		ORDER BY revision DESC LIMIT 1`).One(&item)
	return item, err
}

func getConfig(e *core.RequestEvent) error {
	current, err := currentConfig(e.App)
	if errors.Is(err, sql.ErrNoRows) {
		return e.NotFoundError("No configuration has been published.", nil)
	}
	if err != nil {
		return e.InternalServerError("Unable to read configuration.", nil)
	}
	e.Response.Header().Set("Cache-Control", "no-store")
	etag := `"` + strconv.Itoa(current.Revision) + `"`
	e.Response.Header().Set("ETag", etag)
	if e.Request.Header.Get("If-None-Match") == etag {
		return e.NoContent(http.StatusNotModified)
	}
	return e.JSON(http.StatusOK, map[string]any{
		"version": 1, "revision": current.Revision, "publishedAt": current.PublishedAt, "config": json.RawMessage(current.Config),
	})
}

func listRevisions(e *core.RequestEvent) error {
	items := []configRevision{}
	if err := e.App.DB().NewQuery(`SELECT revision, published_at FROM personal_uptime_config ORDER BY revision DESC LIMIT 50`).All(&items); err != nil {
		return e.InternalServerError("Unable to read configuration history.", nil)
	}
	return e.JSON(http.StatusOK, items)
}

type configRequest struct {
	ExpectedRevision *int            `json:"expectedRevision"`
	Config           json.RawMessage `json:"config"`
	RollbackTo       int             `json:"rollbackTo"`
}

var errConfigConflict = errors.New("revision conflict")

func publishConfig(e *core.RequestEvent) error {
	var request configRequest
	if err := readJSON(e, &request); err != nil {
		return err
	}
	if request.ExpectedRevision == nil || *request.ExpectedRevision < 0 || request.RollbackTo < 0 ||
		(request.RollbackTo == 0) == (len(request.Config) == 0) {
		return e.BadRequestError("Specify the current revision and either a configuration or a rollback revision.", nil)
	}
	if request.RollbackTo == 0 {
		if err := validateConfig(request.Config); err != nil {
			return e.BadRequestError(err.Error(), nil)
		}
	}
	revision, err := saveConfig(e.App, request)
	switch {
	case errors.Is(err, errConfigConflict):
		return e.JSON(http.StatusConflict, map[string]string{"message": "Configuration changed. Reload the latest revision before publishing."})
	case errors.Is(err, sql.ErrNoRows):
		return e.NotFoundError("Rollback revision not found.", nil)
	case err != nil:
		return e.InternalServerError("Unable to publish configuration.", nil)
	}
	return e.JSON(http.StatusCreated, revision)
}

func saveConfig(app core.App, request configRequest) (configRevision, error) {
	var published configRevision
	err := app.RunInTransaction(func(tx core.App) error {
		current, err := currentConfig(tx)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if current.Revision != *request.ExpectedRevision {
			return errConfigConflict
		}
		config := string(request.Config)
		if request.RollbackTo > 0 {
			var prior configRevision
			if err := tx.DB().NewQuery(`SELECT config FROM personal_uptime_config WHERE revision={:revision}`).
				Bind(dbx.Params{"revision": request.RollbackTo}).One(&prior); err != nil {
				return err
			}
			config = prior.Config
		}
		published = configRevision{
			Revision: current.Revision + 1, PublishedAt: time.Now().UTC().Format(timestampLayout),
		}
		_, err = tx.DB().NewQuery(`INSERT INTO personal_uptime_config (revision, published_at, config)
			VALUES ({:revision}, {:time}, {:config})`).Bind(dbx.Params{
			"revision": published.Revision, "time": published.PublishedAt, "config": config,
		}).Execute()
		return err
	})
	return published, err
}

var monitorID = regexp.MustCompile(`^[a-zA-Z0-9_.-]{1,120}$`)
var secretReference = regexp.MustCompile(`^\$\{secret:[A-Za-z_][A-Za-z0-9_]{0,79}\}$`)

func validateConfig(raw json.RawMessage) error {
	if len(raw) > 256<<10 {
		return errors.New("Configuration exceeds 256 KiB.")
	}
	var config map[string]json.RawMessage
	if json.Unmarshal(raw, &config) != nil || config == nil {
		return errors.New("Configuration must be a JSON object.")
	}
	for key := range config {
		switch key {
		case "monitors", "maintenances", "page", "notification", "notificationRef", "latencyRetentionHours", "kvWriteCooldownMinutes":
		default:
			return errors.New("Configuration has an unsupported field.")
		}
	}
	var monitors []struct {
		ID      string                     `json:"id"`
		Name    string                     `json:"name"`
		Method  string                     `json:"method"`
		Target  string                     `json:"target"`
		Headers map[string]json.RawMessage `json:"headers"`
	}
	if json.Unmarshal(config["monitors"], &monitors) != nil || monitors == nil || len(monitors) > 200 {
		return errors.New("Provide an array of up to 200 monitors.")
	}
	seen := make(map[string]bool, len(monitors))
	for _, monitor := range monitors {
		if !monitorID.MatchString(monitor.ID) || seen[monitor.ID] || !validText(monitor.Name, 200) {
			return errors.New("Each monitor needs a unique ID and a valid name.")
		}
		seen[monitor.ID] = true
		if !validMonitorTarget(monitor.Target, strings.ToUpper(monitor.Method)) {
			return errors.New("Provide an HTTP, HTTPS or TCP target without credentials, or a Worker secret reference.")
		}
		if !validText(monitor.Method, 20) {
			return errors.New("Provide a method for every monitor.")
		}
		for header, value := range monitor.Headers {
			switch strings.ToLower(header) {
			case "authorization", "proxy-authorization", "cookie", "x-api-key":
				if !isSecretRef(value) {
					return errors.New("Use a Worker secret reference for credential headers.")
				}
			}
		}
	}
	if notification := config["notification"]; len(notification) != 0 {
		var fields map[string]json.RawMessage
		if json.Unmarshal(notification, &fields) != nil {
			return errors.New("Invalid notification settings.")
		}
		if value, ok := fields["webhook"]; ok && !validWebhooks(value) {
			return errors.New("Use Worker secret references for webhook URLs and credential headers.")
		}
	}
	return nil
}

func validMonitorTarget(value, method string) bool {
	if secretReference.MatchString(value) {
		return true
	}
	if method == "TCP_PING" {
		host, port, err := net.SplitHostPort(strings.TrimPrefix(value, "tcp://"))
		portNumber, portErr := strconv.Atoi(port)
		return err == nil && portErr == nil && host != "" &&
			!strings.ContainsAny(host, "/@?# \r\n") && portNumber >= 1 && portNumber <= 65535
	}
	target, err := url.Parse(value)
	return err == nil && target.User == nil && target.Hostname() != "" &&
		(target.Scheme == "http" || target.Scheme == "https")
}

func validWebhooks(value json.RawMessage) bool {
	type webhook struct {
		URL     string                     `json:"url"`
		Headers map[string]json.RawMessage `json:"headers"`
	}
	var webhooks []webhook
	if json.Unmarshal(value, &webhooks) != nil {
		var single webhook
		if json.Unmarshal(value, &single) != nil {
			return false
		}
		webhooks = []webhook{single}
	}
	for _, hook := range webhooks {
		if !secretReference.MatchString(hook.URL) {
			return false
		}
		for key, header := range hook.Headers {
			switch strings.ToLower(key) {
			case "authorization", "proxy-authorization", "cookie", "x-api-key":
				if !isSecretRef(header) {
					return false
				}
			}
		}
	}
	return true
}

func isSecretRef(value json.RawMessage) bool {
	var ref string
	return json.Unmarshal(value, &ref) == nil && secretReference.MatchString(ref)
}
