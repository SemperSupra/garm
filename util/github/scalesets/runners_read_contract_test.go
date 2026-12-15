// Copyright 2024 Cloudbase Solutions SRL
//
//    Licensed under the Apache License, Version 2.0 (the "License"); you may
//    not use this file except in compliance with the License. You may obtain
//    a copy of the License at
//
//         http://www.apache.org/licenses/LICENSE-2.0
//
//    Unless required by applicable law or agreed to in writing, software
//    distributed under the License is distributed on an "AS IS" BASIS, WITHOUT
//    WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied. See the
//    License for the specific language governing permissions and limitations
//    under the License.

package scalesets

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	runnerErrors "github.com/cloudbase/garm-provider-common/errors"
	"github.com/cloudbase/garm/params"
	jwt "github.com/golang-jwt/jwt/v5"
	"github.com/google/go-github/v84/github"
	"github.com/stretchr/testify/require"
)

func runnerReadFixture(t *testing.T, body, wantQuery string) *ScaleSetClient {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("method = %s, want GET", r.Method)
		}
		if r.URL.Query().Get("agentName") != wantQuery {
			t.Errorf("agentName = %q, want %q", r.URL.Query().Get("agentName"), wantQuery)
		}
		_, _ = fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	expires := time.Now().Add(time.Hour)
	token, err := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.RegisteredClaims{
		ExpiresAt: jwt.NewNumericDate(expires),
	}).SignedString([]byte("test-only"))
	require.NoError(t, err)
	return &ScaleSetClient{
		ghCli:      githubClientWithCABundle(t, nil),
		httpClient: srv.Client(),
		runnerRegistrationToken: &github.RegistrationToken{
			ExpiresAt: &github.Timestamp{Time: expires},
		},
		actionsServiceInfo: &params.ActionsServiceAdminInfoResponse{
			URL: srv.URL, Token: token,
		},
	}
}

func TestRunnerReadContractNumeric(t *testing.T) {
	for _, tt := range []struct {
		name, body string
		valid      bool
	}{
		{"matching", `{"id":42,"name":"runner-a"}`, true},
		{"wrong_id", `{"id":43,"name":"runner-a"}`, false},
		{"missing_id", `{"name":"runner-a"}`, false},
		{"missing_name", `{"id":42}`, false},
		{"null", `null`, false},
		{"trailing_document", `{"id":42,"name":"runner-a"} {}`, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := runnerReadFixture(t, tt.body, "").GetRunner(context.Background(), 42)
			if tt.valid {
				require.NoError(t, err)
				require.Equal(t, int64(42), got.ID)
				return
			}
			require.Error(t, err)
			require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
		})
	}
}

func TestRunnerReadContractName(t *testing.T) {
	for _, tt := range []struct {
		name, body, runner string
		valid, missing     bool
	}{
		{"matching", `{"count":1,"value":[{"id":42,"name":"runner-a"}]}`, "runner-a", true, false},
		{"query_escape", `{"count":1,"value":[{"id":42,"name":"runner+a&b"}]}`, "runner+a&b", true, false},
		{"empty", `{"count":0,"value":[]}`, "runner-a", false, true},
		{"count_one_empty", `{"count":1,"value":[]}`, "runner-a", false, false},
		{"count_zero_nonempty", `{"count":0,"value":[{"id":42,"name":"runner-a"}]}`, "runner-a", false, false},
		{"count_one_two", `{"count":1,"value":[{"id":42,"name":"runner-a"},{"id":43,"name":"runner-b"}]}`, "runner-a", false, false},
		{"wrong_name", `{"count":1,"value":[{"id":42,"name":"runner-b"}]}`, "runner-a", false, false},
		{"zero_id", `{"count":1,"value":[{"id":0,"name":"runner-a"}]}`, "runner-a", false, false},
		{"missing_count", `{"value":[]}`, "runner-a", false, false},
		{"null_value", `{"count":0,"value":null}`, "runner-a", false, false},
		{"null_document", `null`, "runner-a", false, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			cli := runnerReadFixture(t, tt.body, tt.runner)
			var got params.RunnerReference
			var err error
			require.NotPanics(t, func() {
				got, err = cli.GetRunnerByName(context.Background(), tt.runner)
			})
			if tt.valid {
				require.NoError(t, err)
				require.Equal(t, tt.runner, got.Name)
				return
			}
			require.Error(t, err)
			if tt.missing {
				require.ErrorIs(t, err, runnerErrors.ErrNotFound)
			} else {
				require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
			}
		})
	}
}

func TestRunnerReadContractList(t *testing.T) {
	for _, tt := range []struct {
		name, body string
		valid      bool
	}{
		{"empty", `{"count":0,"value":[]}`, true},
		{"matching", `{"count":2,"value":[{"id":42,"name":"runner-a"},{"id":43,"name":"runner-b"}]}`, true},
		{"truncated", `{"count":2,"value":[{"id":42,"name":"runner-a"}]}`, false},
		{"negative_count", `{"count":-1,"value":[]}`, false},
		{"duplicate_id", `{"count":2,"value":[{"id":42,"name":"runner-a"},{"id":42,"name":"runner-b"}]}`, false},
		{"duplicate_name", `{"count":2,"value":[{"id":42,"name":"runner-a"},{"id":43,"name":"runner-a"}]}`, false},
		{"null_value", `{"count":0,"value":null}`, false},
		{"missing_count", `{"value":[]}`, false},
		{"missing_value", `{"count":0}`, false},
		{"invalid_entry", `{"count":1,"value":[{"id":0,"name":"runner-a"}]}`, false},
		{"duplicate_count", `{"count":1,"count":0,"value":[]}`, false},
		{"duplicate_value", `{"count":1,"value":[{"id":42,"name":"runner-a"}],"value":[{"id":43,"name":"runner-b"}]}`, false},
		{"case_alias_value", `{"count":0,"Value":[]}`, false},
		{"case_alias_count", `{"Count":0,"value":[]}`, false},
		{"trailing_document", `{"count":0,"value":[]} {}`, false},
	} {
		t.Run(tt.name, func(t *testing.T) {
			got, err := runnerReadFixture(t, tt.body, "").ListAllRunners(context.Background())
			if tt.valid {
				require.NoError(t, err)
				require.Equal(t, got.Count, len(got.RunnerReferences))
				return
			}
			require.Error(t, err)
			require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
		})
	}
}

func TestRunnerReadContractIdleEvidence(t *testing.T) {
	for _, tt := range []struct {
		name, body string
		want       params.RunnerStatus
		invalid    bool
	}{
		{"online_idle", `{"id":42,"name":"runner-a","status":"online","busy":false}`, params.RunnerIdle, false},
		{"online_busy", `{"id":42,"name":"runner-a","status":"online","busy":true}`, params.RunnerActive, false},
		{"explicit_idle", `{"id":42,"name":"runner-a","status":"idle","busy":false}`, params.RunnerIdle, false},
		{"offline_unknown_busy", `{"id":42,"name":"runner-a","status":"offline"}`, params.RunnerOffline, false},
		{"online_missing_busy", `{"id":42,"name":"runner-a","status":"online"}`, "", true},
		{"online_null_busy", `{"id":42,"name":"runner-a","status":"online","busy":null}`, "", true},
		{"idle_missing_busy", `{"id":42,"name":"runner-a","status":"idle"}`, "", true},
		{"idle_null_busy", `{"id":42,"name":"runner-a","status":"idle","busy":null}`, "", true},
		{"idle_busy_conflict", `{"id":42,"name":"runner-a","status":"idle","busy":true}`, "", true},
		{"duplicate_busy", `{"id":42,"name":"runner-a","status":"online","busy":true,"busy":false}`, "", true},
		{"escaped_duplicate_busy", `{"id":42,"name":"runner-a","status":"online","busy":true,"b\u0075sy":false}`, "", true},
		{"fold_alias_busy", `{"id":42,"name":"runner-a","status":"online","busy":true,"bu\u017fy":false}`, "", true},
		{"fold_alias_status", `{"id":42,"name":"runner-a","status":"offline","\u017ftatus":"online","busy":false}`, "", true},
		{"case_alias_busy", `{"id":42,"name":"runner-a","status":"online","Busy":false}`, "", true},
		{"duplicate_status", `{"id":42,"name":"runner-a","status":"active","status":"online","busy":false}`, "", true},
		{"case_alias_status", `{"id":42,"name":"runner-a","Status":"online","busy":false}`, "", true},
		{"duplicate_id", `{"id":43,"id":42,"name":"runner-a","status":"online","busy":false}`, "", true},
		{"case_alias_name", `{"id":42,"Name":"runner-a","status":"online","busy":false}`, "", true},
	} {
		t.Run(tt.name, func(t *testing.T) {
			assertStatus := func(t *testing.T, got params.RunnerReference, err error) {
				t.Helper()
				if tt.invalid {
					require.Error(t, err)
					require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
					return
				}
				require.NoError(t, err)
				require.Equal(t, tt.want, got.GetStatus())
			}
			t.Run("numeric", func(t *testing.T) {
				got, err := runnerReadFixture(t, tt.body, "").GetRunner(context.Background(), 42)
				assertStatus(t, got, err)
			})
			list := fmt.Sprintf(`{"count":1,"value":[%s]}`, tt.body)
			t.Run("name", func(t *testing.T) {
				got, err := runnerReadFixture(t, list, "runner-a").GetRunnerByName(context.Background(), "runner-a")
				assertStatus(t, got, err)
			})
			t.Run("list", func(t *testing.T) {
				got, err := runnerReadFixture(t, list, "").ListAllRunners(context.Background())
				if tt.invalid {
					require.Empty(t, got.RunnerReferences)
					require.Error(t, err)
					require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
					return
				}
				require.NoError(t, err)
				require.Len(t, got.RunnerReferences, 1)
				assertStatus(t, got.RunnerReferences[0], nil)
			})
		})
	}
}

func TestRunnerReadResponseSizeContract(t *testing.T) {
	const pointLimit = 1 << 20
	const listLimit = 32 << 20
	const point = `{"id":42,"name":"runner-a","status":"online","busy":false}`
	const list = `{"count":1,"value":[` + point + `]}`
	const empty = `{"count":0,"value":[]}`
	for _, tc := range []struct {
		name, body, query string
		limit             int
		read              func(*ScaleSetClient) error
	}{
		{
			name: "numeric", body: point, limit: pointLimit,
			read: func(c *ScaleSetClient) error {
				_, err := c.GetRunner(context.Background(), 42)
				return err
			},
		},
		{
			name: "name", body: list, query: "runner-a", limit: pointLimit,
			read: func(c *ScaleSetClient) error {
				_, err := c.GetRunnerByName(context.Background(), "runner-a")
				return err
			},
		},
		{
			name: "inventory", body: list, limit: listLimit,
			read: func(c *ScaleSetClient) error {
				_, err := c.ListAllRunners(context.Background())
				return err
			},
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Run("at_limit", func(t *testing.T) {
				body := tc.body + strings.Repeat(" ", tc.limit-len(tc.body))
				require.NoError(t, tc.read(runnerReadFixture(t, body, tc.query)))
			})
			t.Run("over_limit", func(t *testing.T) {
				body := tc.body + strings.Repeat(" ", tc.limit+1-len(tc.body))
				err := tc.read(runnerReadFixture(t, body, tc.query))
				require.Error(t, err)
				require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
			})
		})
	}
	t.Run("oversize_empty_lookup_is_not_absence", func(t *testing.T) {
		body := empty + strings.Repeat(" ", pointLimit+1-len(empty))
		_, err := runnerReadFixture(t, body, "runner-a").GetRunnerByName(context.Background(), "runner-a")
		require.Error(t, err)
		require.NotErrorIs(t, err, runnerErrors.ErrNotFound)
	})
}
