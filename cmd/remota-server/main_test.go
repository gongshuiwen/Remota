package main

import (
	"bytes"
	"errors"
	"io"
	"reflect"
	"strings"
	"testing"

	"remota.local/remota/internal/server/store"
)

type brokenWriter struct{}

func (brokenWriter) Write([]byte) (int, error) { return 0, errors.New("handoff unavailable") }

func TestInitializationHandoffCannotBeReplayed(t *testing.T) {
	dir := t.TempDir()
	var stderr bytes.Buffer
	if err := run([]string{"init", "--state-dir", dir}, brokenWriter{}, &stderr); err == nil {
		t.Fatal("handoff failure hidden")
	}
	s, data, err := store.Open(dir)
	if err != nil {
		t.Fatal(err)
	}
	s.Close()
	if len(data.Credentials) != 2 {
		t.Fatal("handoff failure rolled back initialized identity")
	}
	var out bytes.Buffer
	if err = run([]string{"init", "--state-dir", dir}, &out, &stderr); err == nil || out.Len() != 0 {
		t.Fatal("initial secrets replayed")
	}
	for _, name := range []string{"clean", "pending"} {
		t.Run(name, func(t *testing.T) {
			var want store.Guard
			if name == "pending" {
				want = store.Guard{Action: "recovery", TargetIDs: []string{data.Credentials[0].Credential.ID}, ResetAdmin: true}
				s, _, err := store.Open(dir)
				if err != nil {
					t.Fatal(err)
				}
				if err = errors.Join(s.WriteGuard(want), s.Close()); err != nil {
					t.Fatal(err)
				}
			}
			out.Reset()
			if err := run([]string{"recover", "--inspect", "--state-dir", dir}, &out, &stderr); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(out.String(), "digest") || strings.Contains(out.String(), "salt") || strings.Contains(out.String(), "admin_password") {
				t.Fatal("inspection leaked authentication material")
			}
			s, inspected, err := store.OpenRecovery(dir)
			if err != nil {
				t.Fatal(err)
			}
			guard, pending, err := s.Pending()
			if err = errors.Join(err, s.Close()); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(data, inspected) {
				t.Fatal("rejected initialization or inspection changed durable management state")
			}
			if pending != (name == "pending") || !reflect.DeepEqual(want, guard) {
				t.Fatal("inspection changed the recovery marker")
			}
		})
	}
	out.Reset()
	if err = run([]string{"recover", "--reset-admin", "--state-dir", dir}, &out, io.Discard); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "admin_password") {
		t.Fatal("local password recovery missing")
	}
}
