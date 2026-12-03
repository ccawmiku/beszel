//go:build testing

package hub_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"testing"
	"time"

	beszelTests "github.com/henrygd/beszel/internal/tests"
	"github.com/stretchr/testify/require"
)

const personalAPI = "/api/personal/v1/"
const mockUpdatesToken = "fixture-updates-token-for-local-tests-only"
const mockUptimeToken = "fixture-uptime-token-for-local-tests-only"
const mockTrafficToken = "fixture-traffic-token-for-local-tests-only"

func personalRequest(handler http.Handler, method, path, token string, payload any) *httptest.ResponseRecorder {
	request := httptest.NewRequest(method, personalAPI+path, jsonReader(payload))
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("Authorization", token)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, request)
	return recorder
}

func TestPersonalMonitoringObservations(t *testing.T) {
	t.Setenv("BESZEL_PERSONAL_UPDATES_TOKEN", mockUpdatesToken)
	t.Setenv("BESZEL_PERSONAL_TLS_TOKEN", "")
	hub, handler := firstUserTestMux(t)
	defer hub.Cleanup()
	admin, err := beszelTests.CreateUserWithRole(hub, "personal-admin@example.invalid", "password123", "admin")
	require.NoError(t, err)
	reader, err := beszelTests.CreateUserWithRole(hub, "personal-reader@example.invalid", "password123", "readonly")
	require.NoError(t, err)
	adminToken, err := admin.NewAuthToken()
	require.NoError(t, err)
	readerToken, err := reader.NewAuthToken()
	require.NoError(t, err)

	now := time.Now().UTC()
	record := func(key, label, system string, when time.Time, details map[string]any) map[string]any {
		return map[string]any{"key": key, "label": label, "systemId": system, "observedAt": when.Format(time.RFC3339Nano),
			"status": "ok", "details": details}
	}
	batch := func(rows ...map[string]any) map[string]any {
		return map[string]any{"version": 1, "observations": rows}
	}
	base := record("update:demo", "演示组件", "", now.Add(-48*time.Hour), map[string]any{"currentVersion": "1.0", "remaining": 0})
	unknownSystem := record("update:invalid", "Unknown system", "does-not-exist", now, map[string]any{})
	path := "updates/observations"
	machine := "Bearer " + mockUpdatesToken
	response := personalRequest(handler, http.MethodPost, path, adminToken, batch(base))
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, path, machine, nil)
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, path, readerToken, nil)
	require.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, "updates/devices", readerToken, nil)
	require.Equal(t, http.StatusForbidden, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, "updates/devices", machine, nil)
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, "tls/observations", adminToken, nil)
	require.Equal(t, http.StatusNotFound, response.Code, response.Body.String())

	response = personalRequest(handler, http.MethodPost, path, machine, batch(base, unknownSystem))
	require.Equal(t, http.StatusBadRequest, response.Code, response.Body.String())
	count := 0
	require.NoError(t, hub.DB().NewQuery("SELECT count(*) FROM personal_observations").Row(&count))
	require.Zero(t, count)

	for range 2 {
		response = personalRequest(handler, http.MethodPost, path, machine, batch(base))
		require.Equal(t, http.StatusOK, response.Code, response.Body.String())
		require.JSONEq(t, `{"accepted":1}`, response.Body.String())
	}
	response = personalRequest(handler, http.MethodGet, path+"?search=演示", adminToken, nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var list struct {
		Items []struct {
			Stale   bool
			Details map[string]any
		}
	}
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &list))
	require.Len(t, list.Items, 1)
	require.True(t, list.Items[0].Stale)
	require.Equal(t, float64(0), list.Items[0].Details["remaining"])
	retired := record("update:demo", "演示组件", "", now, map[string]any{"retired": true})
	response = personalRequest(handler, http.MethodPost, path, machine, batch(retired))
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, path, adminToken, nil)
	require.JSONEq(t, `{"items":[],"page":1,"hasMore":false}`, response.Body.String())
	response = personalRequest(handler, http.MethodGet, path+"?history=true&key=update:demo", adminToken, nil)
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &list))
	require.Len(t, list.Items, 2)
	require.False(t, list.Items[1].Stale)
}

func TestPersonalMonitoringDeviceScope(t *testing.T) {
	const tlsToken = "fixture-tls-token-for-local-tests-only"
	t.Setenv("BESZEL_PERSONAL_TLS_TOKEN", tlsToken)
	hub, handler := firstUserTestMux(t)
	defer hub.Cleanup()
	admin, err := beszelTests.CreateUserWithRole(hub, "device-admin@example.invalid", "password123", "admin")
	require.NoError(t, err)
	adminToken, err := admin.NewAuthToken()
	require.NoError(t, err)
	now := time.Now().UTC()
	record := func(key, kind, node, label, status string, at time.Time) map[string]any {
		return map[string]any{"key": key, "label": label, "observedAt": at.Format(time.RFC3339Nano), "status": status,
			"details": map[string]any{"kind": kind, "node": node, "config": map[string]any{"name": label}}}
	}
	response := personalRequest(handler, http.MethodPost, "tls/observations", "Bearer "+tlsToken, map[string]any{
		"version": 1,
		"observations": []map[string]any{
			record("edge-a:heartbeat", "heartbeat", "edge-a", "Edge A", "ok", now.Add(-time.Minute)),
			record("edge-a:incident:agent", "incident", "edge-a", "Old incident", "critical", now),
			record("edge-b:heartbeat", "heartbeat", "edge-b", "Edge B", "paused", now.Add(-time.Minute)),
			record("edge-b:agent:target", "agent", "edge-b", "Edge B", "critical", now.Add(-time.Hour)),
		},
	})
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, "tls/devices", adminToken, nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	var list struct {
		Devices []struct {
			Key        string
			Label      string
			Status     string
			ObservedAt string
			Stale      bool
		}
	}
	require.NoError(t, json.Unmarshal(response.Body.Bytes(), &list))
	require.Len(t, list.Devices, 2)
	for _, device := range list.Devices {
		require.False(t, device.Stale)
		require.NotEmpty(t, device.ObservedAt)
		switch device.Key {
		case "node:edge-a":
			require.Equal(t, "ok", device.Status)
			require.Equal(t, "Edge A", device.Label)
		case "node:edge-b":
			require.Equal(t, "paused", device.Status)
			require.Equal(t, "Edge B", device.Label)
		default:
			t.Fatalf("unexpected device %q", device.Key)
		}
	}
	response = personalRequest(handler, http.MethodGet, "tls/observations?device="+url.QueryEscape("node:edge-a"), adminToken, nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	require.Contains(t, response.Body.String(), "Old incident")
	require.Contains(t, response.Body.String(), "Edge A")
	require.NotContains(t, response.Body.String(), "Edge B")
}

func TestPersonalUptimeConfig(t *testing.T) {
	t.Setenv("BESZEL_PERSONAL_UPTIME_TOKEN", mockUptimeToken)
	hub, handler := firstUserTestMux(t)
	defer hub.Cleanup()
	admin, err := beszelTests.CreateUserWithRole(hub, "uptime-admin@example.invalid", "password123", "admin")
	require.NoError(t, err)
	adminToken, err := admin.NewAuthToken()
	require.NoError(t, err)
	machine := "Bearer " + mockUptimeToken
	path := "uptime/config"
	response := personalRequest(handler, http.MethodGet, path, machine, nil)
	require.Equal(t, http.StatusNotFound, response.Code)
	config := func(name string) map[string]any {
		return map[string]any{"monitors": []map[string]any{{"id": "edge.test", "name": name, "method": "TCP_PING", "target": "example.invalid:443"}}}
	}
	push := func(expected int, name string) *httptest.ResponseRecorder {
		return personalRequest(handler, http.MethodPost, path+"/admin", adminToken, map[string]any{"expectedRevision": expected, "config": config(name)})
	}
	require.Equal(t, http.StatusCreated, push(0, "initial").Code)
	response = push(0, "conflicting")
	require.Equal(t, http.StatusConflict, response.Code, response.Body.String())
	require.Equal(t, http.StatusCreated, push(1, "second").Code)
	response = personalRequest(handler, http.MethodPost, path+"/admin", machine, map[string]any{"expectedRevision": 2, "rollbackTo": 1})
	require.Equal(t, http.StatusUnauthorized, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodPost, path+"/admin", adminToken, map[string]any{"expectedRevision": 2, "rollbackTo": 1})
	require.Equal(t, http.StatusCreated, response.Code, response.Body.String())
	response = personalRequest(handler, http.MethodGet, path, machine, nil)
	require.Equal(t, http.StatusOK, response.Code, response.Body.String())
	require.Equal(t, "no-store", response.Header().Get("Cache-Control"))
	require.Contains(t, response.Body.String(), `"revision":3`)
	require.Contains(t, response.Body.String(), `"name":"initial"`)
}
