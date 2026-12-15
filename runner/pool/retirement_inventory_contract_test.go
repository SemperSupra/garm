//go:build testing

package pool

import (
	"context"
	"errors"
	"testing"

	commonParams "github.com/cloudbase/garm-provider-common/params"
	"github.com/cloudbase/garm/database/common/mocks"
	"github.com/cloudbase/garm/locking"
	"github.com/cloudbase/garm/params"
	"github.com/cloudbase/garm/runner/common"
	runnerMocks "github.com/cloudbase/garm/runner/common/mocks"
	"github.com/google/uuid"
	"github.com/stretchr/testify/mock"
	"github.com/stretchr/testify/require"
)

// Synthetic consumer boundary only. An explicit successful inventory is not
// evidence of native host absence or safe retirement.
func TestOrphanCleanupInventoryResult(t *testing.T) {
	ctx := context.Background()
	locker, err := locking.NewLocalLocker(ctx, nil)
	require.NoError(t, err)
	if err := locking.RegisterLocker(locker); err != nil {
		require.EqualError(t, err, "locker already registered")
	}
	refusal := errors.New("inventory unavailable")
	for _, c := range []struct {
		name    string
		result  []commonParams.ProviderInstance
		err     error
		removal bool
	}{
		{name: "unknown", err: refusal},
		{name: "partial_with_error", result: []commonParams.ProviderInstance{{Name: "unrelated", Status: commonParams.InstanceRunning}}, err: refusal},
		{name: "present", result: []commonParams.ProviderInstance{{Name: "placeholder", Status: commonParams.InstanceRunning}}},
		{name: "empty", result: []commonParams.ProviderInstance{}, removal: true},
	} {
		t.Run(c.name, func(t *testing.T) {
			id := uuid.New()
			name := "fixture-" + id.String()
			poolID := "synthetic-pool"
			entity := params.ForgeEntity{}
			inst := params.Instance{Name: name, PoolID: poolID, ProviderName: "fixture", Status: commonParams.InstanceStopped}
			db := mocks.NewStore(t)
			provider := runnerMocks.NewProvider(t)
			forge := runnerMocks.NewGithubClient(t)
			db.On("GetInstance", mock.Anything, name).Return(inst, nil).Once()
			db.On("GetEntityPool", mock.Anything, entity, poolID).Return(params.Pool{ID: poolID}, nil).Once()
			if c.name == "present" {
				c.result[0].Name = name
			}
			provider.On("ListInstances", mock.Anything, poolID, mock.Anything).Return(c.result, c.err).Once()
			if c.removal {
				forge.On("RemoveEntityRunner", mock.Anything, int64(42)).Return(nil).Once()
				db.On("DeleteInstance", mock.Anything, poolID, name).Return(nil).Once()
			}
			m := &basePoolManager{
				ctx: ctx, consumerID: id.String(), entity: entity, store: db,
				controllerInfo: params.ControllerInfo{ControllerID: id},
				providers:      map[string]common.Provider{"fixture": provider}, ghcli: forge,
			}
			err := m.cleanupOrphanedGithubRunners([]forgeRunner{{
				ID: 42, Name: name, Status: "offline",
				Labels: []RunnerLabels{{Name: controllerLabelPrefix + "=" + id.String()}},
			}})
			if c.err != nil {
				require.ErrorIs(t, err, c.err)
			} else {
				require.NoError(t, err)
			}
			if !c.removal {
				forge.AssertNotCalled(t, "RemoveEntityRunner", mock.Anything, mock.Anything)
				db.AssertNotCalled(t, "DeleteInstance", mock.Anything, mock.Anything, mock.Anything)
			}
			provider.AssertNotCalled(t, "DeleteInstance", mock.Anything, mock.Anything, mock.Anything)
		})
	}
}
