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
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"

	runnerErrors "github.com/cloudbase/garm-provider-common/errors"
	"github.com/cloudbase/garm/params"
)

// These limits bound memory used to decode runner read responses. They are
// local safety ceilings, not guarantees about the remote API's capacity.
// Oversized responses are errors, never a partial inventory or absence proof.
const (
	maxRunnerLookupResponseBytes    = 1 << 20
	maxRunnerInventoryResponseBytes = 32 << 20
)

func readRunnerResponse(body io.Reader, limit int64) ([]byte, error) {
	raw, err := io.ReadAll(io.LimitReader(body, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(raw)) > limit {
		return nil, fmt.Errorf("runner response exceeds %d-byte limit", limit)
	}
	return raw, nil
}

type scaleSetJitRunnerConfig struct {
	Name       string `json:"name"`
	WorkFolder string `json:"workFolder"`
}

func (s *ScaleSetClient) GenerateJitRunnerConfig(ctx context.Context, runnerName string, scaleSetID int) (_ params.RunnerScaleSetJitRunnerConfig, err error) {
	s.recordOperation("GenerateJitRunnerConfig")
	defer func() {
		if err != nil {
			s.recordFailedOperation("GenerateJitRunnerConfig")
		}
	}()

	runnerSettings := scaleSetJitRunnerConfig{
		Name:       runnerName,
		WorkFolder: "_work",
	}

	body, err := json.Marshal(runnerSettings)
	if err != nil {
		return params.RunnerScaleSetJitRunnerConfig{}, err
	}

	if err := s.ensureAdminInfo(ctx); err != nil {
		return params.RunnerScaleSetJitRunnerConfig{}, fmt.Errorf("failed to ensure admin info: %w", err)
	}

	jitConfigPath := fmt.Sprintf("%s/%d/generatejitconfig", scaleSetEndpoint, scaleSetID)
	req, err := s.newActionsRequest(ctx, http.MethodPost, jitConfigPath, bytes.NewBuffer(body))
	if err != nil {
		return params.RunnerScaleSetJitRunnerConfig{}, fmt.Errorf("failed to create request: %w", err)
	}

	resp, err := s.Do(req)
	if err != nil {
		return params.RunnerScaleSetJitRunnerConfig{}, fmt.Errorf("request failed for %s: %w", req.URL.String(), err)
	}
	defer resp.Body.Close()

	var runnerJitConfig params.RunnerScaleSetJitRunnerConfig
	if err := json.NewDecoder(resp.Body).Decode(&runnerJitConfig); err != nil {
		return params.RunnerScaleSetJitRunnerConfig{}, fmt.Errorf("failed to decode response: %w", err)
	}
	return runnerJitConfig, nil
}

func (s *ScaleSetClient) GetRunner(ctx context.Context, runnerID int64) (_ params.RunnerReference, err error) {
	s.recordOperation("GetRunner")
	defer func() {
		if err != nil {
			s.recordFailedOperation("GetRunner")
		}
	}()

	path := fmt.Sprintf("%s/%d", runnerEndpoint, runnerID)

	req, err := s.newActionsRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return params.RunnerReference{}, fmt.Errorf("failed to construct request: %w", err)
	}

	resp, err := s.Do(req)
	if err != nil {
		return params.RunnerReference{}, fmt.Errorf("request failed for %s: %w", req.URL.String(), err)
	}
	defer resp.Body.Close()

	body, err := readRunnerResponse(resp.Body, maxRunnerLookupResponseBytes)
	if err != nil {
		return params.RunnerReference{}, fmt.Errorf("failed to read runner response: %w", err)
	}
	runnerReference, err := decodeRunnerReference(json.RawMessage(body))
	if err != nil {
		return params.RunnerReference{}, err
	}
	if runnerID <= 0 || runnerReference.ID != runnerID || runnerReference.Name == "" {
		return params.RunnerReference{}, fmt.Errorf("runner response does not match requested identity")
	}

	return runnerReference, nil
}

func (s *ScaleSetClient) ListAllRunners(ctx context.Context) (_ params.RunnerReferenceList, err error) {
	s.recordOperation("ListAllRunners")
	defer func() {
		if err != nil {
			s.recordFailedOperation("ListAllRunners")
		}
	}()

	req, err := s.newActionsRequest(ctx, http.MethodGet, runnerEndpoint, nil)
	if err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("failed to construct request: %w", err)
	}

	resp, err := s.Do(req)
	if err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("request failed for %s: %w", req.URL.String(), err)
	}
	defer resp.Body.Close()

	return decodeRunnerReferenceList(resp.Body, maxRunnerInventoryResponseBytes)
}

// validateUniqueJSONObject rejects duplicate keys, fold-equivalent aliases for
// fields used as evidence, and data after the single expected JSON document.
func validateUniqueJSONObject(raw json.RawMessage, evidenceFields ...string) error {
	dec := json.NewDecoder(bytes.NewReader(raw))
	token, err := dec.Token()
	if err != nil || token != json.Delim('{') {
		return fmt.Errorf("response is not an object")
	}

	seen := make(map[string]struct{})
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return fmt.Errorf("failed to decode response key: %w", err)
		}
		key, ok := token.(string)
		if !ok {
			return fmt.Errorf("invalid response key")
		}
		if _, ok := seen[key]; ok {
			return fmt.Errorf("response repeats a field")
		}
		seen[key] = struct{}{}
		for _, field := range evidenceFields {
			if key != field && strings.EqualFold(key, field) {
				return fmt.Errorf("response has ambiguous field spelling")
			}
		}
		var value json.RawMessage
		if err := dec.Decode(&value); err != nil {
			return fmt.Errorf("failed to decode response field: %w", err)
		}
	}

	closing, err := dec.Token()
	if err != nil || closing != json.Delim('}') {
		return fmt.Errorf("response object is incomplete")
	}
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != io.EOF {
		if err == nil {
			return fmt.Errorf("response contains a trailing JSON value")
		}
		return fmt.Errorf("response has invalid trailing data: %w", err)
	}
	return nil
}

// decodeRunnerReference refuses ambiguous top-level identity/status fields.
// A missing or null busy value is not evidence that an online runner is idle.
func decodeRunnerReference(raw json.RawMessage) (params.RunnerReference, error) {
	if err := validateUniqueJSONObject(raw, "id", "name", "status", "busy"); err != nil {
		return params.RunnerReference{}, fmt.Errorf("invalid runner response: %w", err)
	}
	var wire struct {
		params.RunnerReference
		Busy *bool `json:"busy"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return params.RunnerReference{}, fmt.Errorf("failed to decode response: %w", err)
	}
	status, _ := wire.Status.(string)
	if (status == string(params.RunnerOnline) || status == string(params.RunnerIdle)) && wire.Busy == nil {
		return params.RunnerReference{}, fmt.Errorf("runner response lacks explicit busy state")
	}
	if wire.Busy != nil {
		wire.RunnerReference.Busy = *wire.Busy
		if status == string(params.RunnerIdle) && *wire.Busy {
			return params.RunnerReference{}, fmt.Errorf("runner response has contradictory idle and busy state")
		}
	}
	return wire.RunnerReference, nil
}

// decodeRunnerReferenceList checks the declared response cardinality and identity
// before consumers index results or infer absence. It cannot establish freshness
// or completeness of a well-formed server response.
func decodeRunnerReferenceList(body io.Reader, limit int64) (params.RunnerReferenceList, error) {
	raw, err := readRunnerResponse(body, limit)
	if err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("failed to read response: %w", err)
	}
	if err := validateUniqueJSONObject(json.RawMessage(raw), "count", "value"); err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("invalid runner list response: %w", err)
	}
	var wire struct {
		Count *int              `json:"count"`
		Value []json.RawMessage `json:"value"`
	}
	if err := json.Unmarshal(raw, &wire); err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("failed to decode response: %w", err)
	}
	if wire.Count == nil || wire.Value == nil || *wire.Count != len(wire.Value) {
		return params.RunnerReferenceList{}, fmt.Errorf("runner response has invalid cardinality")
	}

	ids := make(map[int64]struct{}, len(wire.Value))
	names := make(map[string]struct{}, len(wire.Value))
	runners := make([]params.RunnerReference, 0, len(wire.Value))
	for _, raw := range wire.Value {
		runner, err := decodeRunnerReference(raw)
		if err != nil {
			return params.RunnerReferenceList{}, err
		}
		if runner.ID <= 0 || runner.Name == "" {
			return params.RunnerReferenceList{}, fmt.Errorf("runner response has invalid identity")
		}
		if _, ok := ids[runner.ID]; ok {
			return params.RunnerReferenceList{}, fmt.Errorf("runner response repeats an ID")
		}
		if _, ok := names[runner.Name]; ok {
			return params.RunnerReferenceList{}, fmt.Errorf("runner response repeats a name")
		}
		ids[runner.ID] = struct{}{}
		names[runner.Name] = struct{}{}
		runners = append(runners, runner)
	}

	return params.RunnerReferenceList{
		Count: *wire.Count, RunnerReferences: runners,
	}, nil
}

func (s *ScaleSetClient) GetRunnerByName(ctx context.Context, runnerName string) (_ params.RunnerReference, err error) {
	s.recordOperation("GetRunnerByName")
	defer func() {
		if err != nil {
			s.recordFailedOperation("GetRunnerByName")
		}
	}()

	path := fmt.Sprintf("%s?agentName=%s", runnerEndpoint, url.QueryEscape(runnerName))

	req, err := s.newActionsRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return params.RunnerReference{}, fmt.Errorf("failed to construct request: %w", err)
	}

	resp, err := s.Do(req)
	if err != nil {
		return params.RunnerReference{}, fmt.Errorf("request failed for %s: %w", req.URL.String(), err)
	}
	defer resp.Body.Close()

	runnerList, err := decodeRunnerReferenceList(resp.Body, maxRunnerLookupResponseBytes)
	if err != nil {
		return params.RunnerReference{}, err
	}

	if runnerList.Count == 0 {
		return params.RunnerReference{}, fmt.Errorf("could not find runner with name %q: %w", runnerName, runnerErrors.ErrNotFound)
	}

	if runnerList.Count != 1 || runnerList.RunnerReferences[0].Name != runnerName {
		return params.RunnerReference{}, fmt.Errorf("runner response does not match requested name")
	}

	return runnerList.RunnerReferences[0], nil
}

func (s *ScaleSetClient) RemoveRunner(ctx context.Context, runnerID int64) (err error) {
	s.recordOperation("RemoveRunner")
	defer func() {
		if err != nil {
			s.recordFailedOperation("RemoveRunner")
		}
	}()

	path := fmt.Sprintf("%s/%d", runnerEndpoint, runnerID)

	req, err := s.newActionsRequest(ctx, http.MethodDelete, path, nil)
	if err != nil {
		return fmt.Errorf("failed to construct request: %w", err)
	}

	resp, err := s.Do(req)
	if err != nil {
		return fmt.Errorf("request failed for %s: %w", req.URL.String(), err)
	}

	resp.Body.Close()
	return nil
}
