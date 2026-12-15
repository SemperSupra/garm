package v011

import (
	"context"
	"os"
	"path/filepath"
	"runtime"
	"testing"

	"github.com/cloudbase/garm/config"
	"github.com/cloudbase/garm/runner/common"
)

func TestInventoryResultContract(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("POSIX fixture")
	}
	const one = "{\"provider_id\":\"p1\",\"name\":\"runner-1\",\"status\":\"running\"}"
	for _, c := range []struct {
		name, wire string
		size       int
	}{
		{"empty_array", "[]", 0},
		{"valid", "[" + one + "]", 1},
		{"missing", "", -1},
		{"truncated", "[" + one, -1},
		{"wrong_shape", "{}", -1},
		{"second_value", "[] []", -1},
		{"bad_tail", "[" + one + ",{}]", -1},
		{"null", "null", -1},
		{"padded_null", " \t null\n", -1},
	} {
		t.Run(c.name, func(t *testing.T) {
			path := filepath.Join(t.TempDir(), "provider")
			if err := os.WriteFile(path, []byte("#!/bin/sh\nprintf '%s' '"+c.wire+"'\n"), 0700); err != nil {
				t.Fatal(err)
			}
			e := &external{cfg: &config.Provider{Name: "fixture"}, controllerID: "fixture", execPath: path}
			got, err := e.ListInstances(context.Background(), "pool", common.ListInstancesParams{})
			t.Logf("count=%d error=%t", len(got), err != nil)
			if c.size < 0 {
				if err == nil || len(got) != 0 {
					t.Fatal("expected rejection without partial output")
				}
				return
			}
			if err != nil || len(got) != c.size || (c.size == 1 && got[0].ProviderID != "p1") {
				t.Fatal("unexpected inventory")
			}
		})
	}
}
