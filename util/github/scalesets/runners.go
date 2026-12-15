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

	dec := json.NewDecoder(resp.Body)
	var raw json.RawMessage
	if err := dec.Decode(&raw); err != nil {
		return params.RunnerReference{}, fmt.Errorf("failed to decode response: %w", err)
	}
	if err := requireJSONEOF(dec); err != nil {
		return params.RunnerReference{}, fmt.Errorf("invalid runner response document: %w", err)
	}
	runnerReference, err := decodeRunnerReference(raw)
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

	return decodeRunnerReferenceList(resp.Body)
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
	return requireJSONEOF(dec)
}

func requireJSONEOF(dec *json.Decoder) error {
	var trailing json.RawMessage
	if err := dec.Decode(&trailing); err != io.EOF {
		if err == nil {
			return fmt.Errorf("response contains a trailing JSON value")
		}
		return fmt.Errorf("response has invalid trailing data: %w", err)
	}
	return nil
}

func skipJSONValue(dec *json.Decoder) error {
	token, err := dec.Token()
	if err != nil {
		return err
	}
	delim, ok := token.(json.Delim)
	if !ok {
		return nil
	}
	switch delim {
	case '{':
		for dec.More() {
			if _, err := dec.Token(); err != nil {
				return err
			}
			if err := skipJSONValue(dec); err != nil {
				return err
			}
		}
		closing, err := dec.Token()
		if err != nil || closing != json.Delim('}') {
			return fmt.Errorf("invalid object while skipping unknown field")
		}
	case '[':
		for dec.More() {
			if err := skipJSONValue(dec); err != nil {
				return err
			}
		}
		closing, err := dec.Token()
		if err != nil || closing != json.Delim(']') {
			return fmt.Errorf("invalid array while skipping unknown field")
		}
	default:
		return fmt.Errorf("unexpected closing delimiter while skipping unknown field")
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
func decodeRunnerReferenceList(body io.Reader) (params.RunnerReferenceList, error) {
	dec := json.NewDecoder(body)
	dec.UseNumber()
	token, err := dec.Token()
	if err != nil || token != json.Delim('{') {
		return params.RunnerReferenceList{}, fmt.Errorf("runner list response is not an object")
	}
	seen := make(map[string]struct{})
	ids := make(map[int64]struct{})
	names := make(map[string]struct{})
	runners := make([]params.RunnerReference, 0)
	valueSeen := false
	var count *int
	for dec.More() {
		token, err := dec.Token()
		if err != nil {
			return params.RunnerReferenceList{}, fmt.Errorf("failed to decode runner list key: %w", err)
		}
		key, ok := token.(string)
		if !ok {
			return params.RunnerReferenceList{}, fmt.Errorf("invalid runner list key")
		}
		if _, ok := seen[key]; ok {
			return params.RunnerReferenceList{}, fmt.Errorf("runner list response repeats a field")
		}
		seen[key] = struct{}{}
		for _, field := range []string{"count", "value"} {
			if key != field && strings.EqualFold(key, field) {
				return params.RunnerReferenceList{}, fmt.Errorf("runner list response has ambiguous field spelling")
			}
		}
		switch key {
		case "count":
			if err := dec.Decode(&count); err != nil {
				return params.RunnerReferenceList{}, fmt.Errorf("failed to decode runner list count: %w", err)
			}
		case "value":
			if err := decodeRunnerReferenceArray(dec, &runners, ids, names); err != nil {
				return params.RunnerReferenceList{}, err
			}
			valueSeen = true
		default:
			if err := skipJSONValue(dec); err != nil {
				return params.RunnerReferenceList{}, fmt.Errorf("failed to skip unknown runner list field: %w", err)
			}
		}
	}
	closing, err := dec.Token()
	if err != nil || closing != json.Delim('}') {
		return params.RunnerReferenceList{}, fmt.Errorf("runner list response object is incomplete")
	}
	if err := requireJSONEOF(dec); err != nil {
		return params.RunnerReferenceList{}, fmt.Errorf("invalid runner list response document: %w", err)
	}
	if count == nil || !valueSeen || *count != len(runners) {
		return params.RunnerReferenceList{}, fmt.Errorf("runner response has invalid cardinality")
	}

	return params.RunnerReferenceList{
		Count: *count, RunnerReferences: runners,
	}, nil
}

func decodeRunnerReferenceArray(dec *json.Decoder, runners *[]params.RunnerReference, ids map[int64]struct{}, names map[string]struct{}) error {
	token, err := dec.Token()
	if err != nil || token != json.Delim('[') {
		return fmt.Errorf("runner list value is not an array")
	}
	for dec.More() {
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return fmt.Errorf("failed to decode runner list entry: %w", err)
		}
		runner, err := decodeRunnerReference(raw)
		if err != nil {
			return err
		}
		if runner.ID <= 0 || runner.Name == "" {
			return fmt.Errorf("runner response has invalid identity")
		}
		if _, ok := ids[runner.ID]; ok {
			return fmt.Errorf("runner response repeats an ID")
		}
		if _, ok := names[runner.Name]; ok {
			return fmt.Errorf("runner response repeats a name")
		}
		ids[runner.ID] = struct{}{}
		names[runner.Name] = struct{}{}
		*runners = append(*runners, runner)
	}
	closing, err := dec.Token()
	if err != nil || closing != json.Delim(']') {
		return fmt.Errorf("runner list value array is incomplete")
	}
	return nil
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

	runnerList, err := decodeRunnerReferenceList(resp.Body)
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
